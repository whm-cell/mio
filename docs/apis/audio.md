# 语音 HTTP 契约

[API 导航](index.md)。OneLink 能力见[音频 PRD](../tasks/onelink-audio-generation/prd.md)，凭据、模型和迁移见[供应商规范](../providers.md)。标准配音与声音复刻需要 providers、Asset 和计算服务。自定义服务商只支持 MiniMax 通用 TTS 与音色列表/收藏/手动补充，不支持克隆。缺少执行依赖时 operation 模型列表为空、任务入口返回 AUDIO_UNAVAILABLE。

音频任务与作品记录使用 providers 数据库，样本读取与成品登记使用 Asset 数据库，两者可以分库。完整解码验证后先按固定 Asset ID 幂等登记成品，再在任务事务中发布作品记录和 ready 状态。暂时性检测、存储或发布失败保留供应商输出检查点，仅恢复检测与保存；确定性输出失败按[执行和恢复](#执行和恢复)结束任务并清除 PG 内输出。恢复不再次提交生成，也不在 providers 数据库创建或查询素材表。Asset 登记失败返回 AUDIO_STORAGE_UNAVAILABLE。检测失败保留具体检测错误码。

## 本域共同约定

完整启用认证与 providers 后注册。身份来自登录 Cookie 的 Authentication.identity，服务 Bearer 不替代用户。所有响应带 no-store、nosniff 和服务端请求 ID。错误为 `{error:{code,message,requestId}}`。鉴权后有可公开的校验或拒绝原因时，`message` 返回具体说明，否则等于 `code`。不透传供应商原始响应、异常、Key 或数据库信息。

写入要求精确允许 Origin。带正文的写入使用 application/json，读取正文前完成单次会话鉴权。删除音色使用无正文请求，单次鉴权即放行。GET 若提供 Origin 也须允许。OPTIONS 无需登录但须允许 Origin，返回 204 和实际支持的方法。JSON 上限 160 KiB、期限 10 秒，拒绝额外字段。未知路径 404 NOT_FOUND、错误方法 405 METHOD_NOT_ALLOWED、错误媒体类型 415 JSON_REQUIRED。未登录 401 UNAUTHORIZED，Origin 缺失/不允许分别 403 ORIGIN_REQUIRED/ORIGIN_DENIED，正文/查询错误 400 BODY_INVALID/QUERY_INVALID。正文读取错误沿[请求原语](index.md#运行时公共能力)。

每个 `voiceRef` 是本人配置下的稳定 UUID，按来源和上游 ID 区分。来源可为 system、voice_cloning、voice_generation。轮换 Key 保留引用、收藏和历史元数据。列表、详情及收藏返回相同的选声信息。只有当前可用、具备 TTS 资格且已装配配音任务时，`generationAvailable` 才为 true。仅启用 providers 时仍可查音色。

- [平台官方音色](admin.md#get-apiv1adminvoice-library)的 `modelRefs` 包含本人当前可用的所有已启用 MiniMax TTS 型号（`vendor=minimax`、`operation=audio.tts`），`registrationModelRef` 为 null。每个账号使用自己的模型引用。同一音色只占一张卡，选定型号须在数组内。空数组表示不可用于新配音。详情仍可回显下架引用。未接管的 OneLink 旧记录保留单值或空值 `registrationModelRef` 与原资格。
- `language`、`accent`、`gender`、`age`、官方音色的 `style` 可为空，`tags` 为标签数组。有官方试听时按 `previewUrl` 登录播放，`previewAssetId` 置空。其余音色仍可通过本人已验证的试听资产播放。缺试听不影响配音资格。
- 漫剧的 2–5 秒短样本由服务端按生成授权持有。独立样本为账号私有的内部衍生资产，不计个人存储配额，不返回给选声端。

自定义音色的列表项、详情、收藏和[手动补充](providers.md#post-apiv1providerscustomvoices)响应均含 `providerId`，值为本人卡片的 UUID。切换模型或恢复草稿时，可用它核对音色与自定义 TTS 模型是否属于同一张卡。服务端仍按登录身份、`modelRef` 和 `voiceRef` 校验归属。OneLink 音色不返回该字段。

## GET /api/v1/audio/models

身份：本人登录会话。

输入：无正文。省略查询参数时返回音色目录模型。也可仅传 operation=tts 或 operation=clone 获取对应执行模型及参数约束。operation 为其他值、重复键或与其他查询参数混用时返回 400 QUERY_INVALID。

成功：200 {items}。目录查询的 items 为 {modelRef,modelId,name,voice}，返回 OneLink 当前有效音色目录模型与有效的自定义 MiniMax TTS 模型。voice 包含适配来源、版本、验证状态和当前 generationAvailable。operation 查询的 items 为 {modelRef,modelId,name,parameters,verification}，只返回本人当前启用、已实现且已装配依赖的执行模型；tts 合并 OneLink 与自定义模型，clone 仅返回 OneLink。verification 表示实际验证状态，parameters 提供 speed、volume、pitch 的 min/max/default，formats/defaultFormat，textMaxCodePoints/textMaxBytes 和 sampleMaxBytes/sampleMinSeconds/sampleMaxSeconds。仅 clone 通过 `parameters.allowedSampleTypes` 下发接受的样本 MIME。无有效模型返回空数组。TTS 能力还声明 `voiceModify`、`emotions` 与 `textMarkers`。本轮实测的 OneLink 型号仅有 `speech-2.8-turbo`。整段 `parameters.emotion` 可选 `calm`、`fearful`、`happy`、`sad`、`fluent`、`angry`、`surprised`、`disgusted`。音色调节限 MP3，`pitch`、`intensity`、`timbre` 为 -100 至 100 的整数，`voiceModify.soundEffects` 可选 `spacious_echo`、`auditorium_echo`、`lofi_telephone`、`robotic`。文字支持停顿及以下括号标记 `(laughs)`、`(chuckle)`、`(coughs)`、`(clear-throat)`、`(groans)`、`(breath)`、`(pant)`、`(inhale)`、`(exhale)`、`(gasps)`、`(sniffs)`、`(sighs)`、`(snorts)`、`(burps)`、`(lip-smacking)`、`(hissing)`。以上枚举由网关接受并返回可解码的 MP3，实际听感须另外验收。此次未通过的 `(humming)`、`(emm)`、`(sneezes)` 不开放。停顿和滑块沿用原有单项能力，本轮两者组合请求被拒，未确认原因。其他路由的 `voiceModify` 为 null，情绪和语气词集合为空，停顿关闭。OneLink `speech-2.8-turbo` TTS 路由提供 MP3 格式时，才声明 `parameters.supportsSegmentedSynthesis: true`。其他路由省略该字段，关闭选区情绪。`textMarkers.segmentedEmotion` 仍为 false，正文不接受花括号标记。

`operation=tts` 的每项另含 `providerName`。OneLink 固定为 `OneLinkAI`，自定义模型使用所属卡片的显示名称。跨卡同名模型按 `modelRef` 区分。自定义模型项另含 `providerId`，值为模型所属的本人卡片 UUID。OneLink 模型项不返回该字段。

只有 `operation=tts` 的响应还包含 `defaultModelRef: string | null`。它按[统一服务商默认顺序](../providers.md#自定义服务商)解析当前有效语音默认与聚合 TTS 列表。默认项有效且对应引用出现在 `items` 时返回该引用，其余情况为 null。缺少任务执行依赖时返回 `{items:[],defaultModelRef:null}`。

错误：共同错误。配置/存储不可用 503。不因没有可用项制造模型成员，缺少任务执行依赖时 operation 查询返回空数组，任务入口返回 503 AUDIO_UNAVAILABLE。

副作用：只读本地，不联网，不解密 Key，不调用供应商，不设置验证成功。

## POST /api/v1/audio/voices/refresh

身份：本人登录会话及允许 Origin。

输入：仅可选 `{modelRef}`，也可传空对象。modelRef 必须是规范模型引用。自定义引用校验本人卡片、有效模板、启用状态及当前策略；OneLink 引用只选择 OneLink 本地目录。

成功：200 `{status:"connected"|"empty",source:"local"|"upstream",count:number}`。自定义引用仅刷新该卡；省略引用时每张当前允许且有有效语音模型的卡片发送一次 POST，不因卡内多个型号重复发送。没有这类卡片时保留 OneLink 原有本地计数行为。

错误：共同错误。上游明确 4xx 或非零业务码为 503 `VOICE_UPSTREAM_REJECTED`，畸形响应、读取失败或不可用为 503 `VOICE_UPSTREAM_UNAVAILABLE`。显式选择被封禁的自定义卡保留 403 `CUSTOM_PROVIDER_DISABLED` / `CUSTOM_PROVIDER_LOOPBACK_DISABLED`。不将上游失败当作空目录。

写入前再次检查卡片和策略。卡片已删除返回 404 `PROVIDER_NOT_CONFIGURED`，已停用返回 409 `PROVIDER_DISABLED`，缺少密钥返回 503 `PROVIDER_CREDENTIAL_UNAVAILABLE`。关闭总开关或撤销本卡所需的回环权限仍返回上述 403。当前 Base URL、认证方式或凭据版本与请求时不一致时返回 409 `PROVIDER_REVISION_CONFLICT`。仅改名不影响刷新。

副作用：自定义卡调用模板 `/get_voice`，请求仅 `{voice_type:"all"}`。上游响应和写入检查均通过后，事务同步本卡音色。UUID、收藏、创建时间与 manual=true 行保持。上游缺失的非手动行 present=false。失败或过期的响应不改动本卡目录，不重试。OneLink 仍只读本地数据库，不调用其 `/minimax/v1/get_voice`。前端随后重读筛选列表。

## GET /api/v1/audio/voices

身份：本人登录会话。

输入：可选 search（最多 100 Unicode 码点）、source（三种封闭来源）、favorite（true/false）、limit（1..100，默认 30）、cursor、modelRef，以及筛选 language、accent、gender、age（每项 1 至 100 个 Unicode 码点，拒绝全空白和控制字符）。language、accent、gender 按存储值精确匹配。age 按年龄档别名匹配：`幼年`／`儿童`／`孩童`／`child`／`kid`／`children` 为同一档，`青少年`／`少年`／`teen`／`teenager`／`adolescent`／`youth` 为同一档，`青年`／`young`／`young adult` 为同一档，`中年`／`adult`／`middle aged`／`middle-aged`／`middleage`／`midlife` 为同一档，`老年`／`old`／`elder`／`elderly`／`senior` 为同一档；英文别名大小写不敏感。未识别的 age 仍按原文精确过滤。年龄只比较官方或库内 `age` 字段，不根据描述、名称或标签推断。拒绝未知、重复查询键、非法引用和游标。搜索将百分号、下划线、反斜线视为字面字符。

成功：200 `{catalog,total,items,nextCursor,filterOptions?}`。含 OneLink 结果的首页可附 `filterOptions`，按来源和型号给出 `languages`、`accents`、`genders`、`ages` 去重数组。`ages` 将已知别名归一为 `幼年`、`青少年`、`青年`、`中年`、`老年`，未知年龄值保持原样。列表项的 `age` 仍返回目录存储值。先按型号和维度筛选，再计算完整匹配数和分页。下架的官方音色从列表移除。传自定义 modelRef 时只读对应卡，传 OneLink modelRef 时只读 OneLink；省略时聚合 OneLink 与当前允许且有有效语音模型的自定义卡。total 为当前筛选条件下的完整匹配数，不受分页和 cursor 影响。catalog 为 {status,errorCode,succeededAt,current,stale}，按未筛选的本地 present 音色计算：有记录则 connected/current=true，否则 empty/current=false。errorCode=null、stale=false，OneLink 的 succeededAt 为本地最新更新时间，自定义聚合不伪造刷新时间。items 提供共同音色字段及 favorite、available、createdAt，自定义行另含 manual。克隆音色还返回 `cloneStatus`（`pending`、`ready`、`failed`）、`tags`、可空的 `notes`、脱敏 `errorCode` 和 `errorMessage: string | null`。仅失败的本人克隆音色从对应失败任务读取公开说明，其他情况为 `null`，模型工具不返回该字段。处理中和失败音色保留在列表内，`generationAvailable=false`。墓碑在筛选、计数和分页前排除。按不可变 created_at DESC/id DESC 分页，游标保留微秒。改变过滤条件须丢弃游标。分页表达当前集合，不是并发收藏变化的历史快照。无配置/无音色为 empty 和空列表。

错误：共同错误。503 VOICE_UNAVAILABLE。显式 modelRef 的模型不存在、用途不支持、模型或卡片停用分别保留对应的 409 错误；策略封禁为 403 CUSTOM_PROVIDER_DISABLED / CUSTOM_PROVIDER_LOOPBACK_DISABLED。

副作用：在 OneLink 目录首页按需补齐该账号于发布和发现并发时遗漏的系统引用，保留原有收藏和身份。旧供应商查询错误或刷新租期不影响本地目录状态。系统音色 available 由 present、本人配置、音色对应型号和当前 MiniMax TTS 路由资格判断。凭据轮换后，重新发现有效 TTS 模型即可恢复系统音色使用资格。账户私有音色仍保留凭据版本及归属校验。

## GET /api/v1/audio/voices/{voiceRef}

身份：本人登录会话，owner 与音色关联配置一致。

输入：UUID voiceRef。不接受查询参数。

成功：200 本人音色对象，包含来源、显示信息、收藏、克隆状态和元数据、当前可用性及可空的试听资产 ID。详情排除墓碑。

错误：共同错误。非法、不存在与越权引用统一 404 VOICE_NOT_FOUND。503 VOICE_UNAVAILABLE。

副作用：只读本地，无供应商查询。

## GET /api/v1/audio/voices/{voiceRef}/preview

身份：本人登录会话。

输入：`previewUrl` 中的 UUID `voiceRef`，不接受查询参数。

成功：200 `audio/mpeg`，指定 `Cache-Control: private, no-store`。

错误：引用越权、未上架、当前无适配资格或无官方试听统一返回 404 `VOICE_NOT_FOUND`。

副作用：鉴权后由服务端从项目私有 COS 读取当前完整 MP3，校验长度和 SHA-256，不公开对象键或签名链接，不提交生成任务。

## PATCH /api/v1/audio/voices/{voiceRef}

身份：本人登录会话及允许 Origin，owner 与引用关联配置一致。

输入：UUID voiceRef，JSON 仅 {favorite:boolean}。不接受查询参数。

成功：200 更新后的音色对象。显式设置收藏状态，重复相同设置不翻转。

错误：共同错误。非法、不存在与越权引用统一 404 VOICE_NOT_FOUND。503 VOICE_UNAVAILABLE。

副作用：仅更新本人音色收藏及更新时间，不修改排序时间、Asset、任务或上游资源。

## DELETE /api/v1/audio/voices/{voiceRef}

身份：本人登录会话及允许 Origin，限本人可删除音色。

输入：路径 UUID v4 voiceRef。请求无正文，无需 Content-Type。OPTIONS 返回含 DELETE 的允许方法。

成功：204。

自定义服务商仅删除本人 manual=true 的行；同步音色、他人或不存在的自定义引用统一 404 VOICE_NOT_FOUND，不删除上游资源。OneLink 克隆音色的删除、引用和资产清理规则保持独立。

错误：共同错误。OneLink 系统音色、自定义非手动音色、他人音色、不存在或已删除的引用返回 404 VOICE_NOT_FOUND。意外正文返回 400 BODY_INVALID。

副作用：自定义删除仅移除本人手动行。OneLink 删除与克隆结算在同一音色行上排序，后续本地刷新继续排除该音色。音色的克隆原样本、试听和短音色样本持有由 outbox 释放，已经生成的配音、试听作品及其独立历史继续可见。

## POST /api/v1/audio/jobs

身份：本人登录会话及允许 Origin。

输入：整段为 `{requestId,modelRef,voiceRef,text,mode:"standard",parameters?}`。分段将 `text` 换为 `segments`，两者恰有一个，拒绝额外字段。requestId 为小写 UUIDv4，模型和音色为本人当前可用资源。parameters 接受 speed、volume、pitch、format，省略项采用路由声明默认。可显式提供已声明的 `emotion` 和 `voiceModify`。voiceModify 中只接受路由声明的字段和格式，数值 0 按原值保存。正文最多 10000 Unicode 码点和 80 KiB，取模型更严格限制，拒绝空白、非法代理项和控制字符。停顿 `<#秒数#>` 取 0.01 至 99.99 秒且最多两位小数，位于有声片段之间。任意 `{...}` 分段标记在模型检查和回执查询前返回 400 AUDIO_TEXT_MARKER_INVALID。模型未声明的语气词和非法停顿返回相同错误。允许的标记保留在原正文中。

分段输入为非空有序数组，例如 `[{"text":"你好","emotion":"happy"},{"text":"再见","emotion":"sad"}]`。每项只接受非空白 `text` 和可选的已声明 `emotion`。公共参数的生效格式必须为 `mp3`，禁止提供全局 `emotion`。正文长度按所有文字直接连接计算，保留空格、换行与重复。禁止切开停顿和语气词。相邻相同情绪合并，连续未标情绪的文字也合并，上游省略对应情绪。每笔文字分别满足标记规则。每个合并后的片段对应一笔付费请求，笔数没有固定上限。未声明分段能力或情绪不在白名单内时返回 400 AUDIO_PARAMETERS_INVALID，不发起合成。

成功：新任务返回 202，相同 owner/requestId 及相同输入语义复用并返回 200。仅整段允许省略参数与显式冻结默认值等价。分段按原始顺序、边界、情绪和公共参数区分。分段任务增加原始 `segments`，`text` 为派生全文。统一任务视图为 {jobId,kind,status,errorCode,errorMessage,recordId,voiceRef,text,parameters,recoverable,cancelRequested,assetIds,outputs}。克隆另含 upstreamConfirmed，表示已持久化确切的上游创建事实。kind 为 tts/clone，status 为 queued/submitted/materializing/unknown/ready/failed/cancelled。outputs 仅在 ready 时提供 {index,assetId,durationMs,format}，时长来自完整解码。三个 ID 各自独立，不返回凭据、对象键或永久下载地址。

本人音频任务视图增加 `errorMessage: string | null`。任务结算为 `failed` 时，可返回样本校验的公开原因或经过清洗的上游拒绝说明。无可用说明、提交结果未知、可恢复的物化失败、取消、恢复及成功均返回 `null`。DSH 对话工具和会话历史保持原有字段。

错误：共同错误。异输入 409 REQUEST_CONFLICT，超额 429 AUDIO_CONCURRENCY_LIMIT，模型、音色或参数资格不满足时沿具体错误。非 ready 的本人克隆音色返回 409 VOICE_UNAVAILABLE。原回执查询先于模型、Key 等可变化检查。两次同键请求均进入预检时，预检失败会重新查同键回执；存在相同语义的回执则复用，无回执保留原错误。

副作用：持久保存幂等身份和冻结正文、模型、音色、参数。预检完成后原子保存提交意图，随即执行供应商请求。每用户最多两个 queued/submitted/materializing 任务，全局执行并发为二。已受理任务关闭页面后继续运行。公开配音的已确认结果通过现有 outbox 登记工作台历史，`sourceSnapshot` 来自落库任务的 `modelRef`、`voiceRef`、`text`、`mode` 与规整 `parameters`。分段任务的历史快照还包含原始 `segments`。正文保留合法标记，参数包含默认生效值。会话工具和克隆试听沿原来源保存。

## POST /api/v1/audio/voices/clone

身份：本人登录会话及允许 Origin。

输入：仅 `{requestId, modelRef, sampleAssetId, name, sampleAuthorization:true, previewTextVersion, scriptId, scriptVersion, tags, notes?}`。requestId、sampleAssetId 为 UUID v4，`scriptId` 为 S01 至 S10，`scriptVersion` 为 `recording_zh_v1`，`previewTextVersion` 为 `voice_preview_zh_v1`。试听使用该版本服务端固定文案。额外的 `recordingText` 和 `auditionText` 返回 400。

样本使用既有 Asset 上传，必须本人 ready。准入验证完整 MP3、WAV 或 M4A，最多 20 MiB，实测 10–300 秒，取模型更严边界。后缀、MIME 与实际格式须一致。直接复刻和对话选样均按模型 `allowedSampleTypes` 核对原件，超出范围返回 400 `AUDIO_SAMPLE_FORMAT_INVALID`。name 最多 100 码点。tags 为去重后的非空标签字符串数组，每项最多 12 码点，最多 8 个自定义标签。预置标签为影视配音、电台播音、广告营销、沉稳独白、智能客服，合计最多 13 个标签。notes 可选，最多 200 码点。授权声明来自本轮用户。

脚本标识及试听版本随任务落库供审计。当前 OneLink 复刻网关的 ASR 文本校验尚无实证，复刻提交使用音频样本和服务端固定试听文案。

成功：返回统一任务，新建 202、相同输入复用 200。准入时分配稳定 voiceRef，音色立即以 pending 可查。供应商专用 multipart 只提交一次。供应商确认成功后保留确定音色 ID。试听验证、短音色样本和 Asset／音色／记录发布后进入 ready，稳定 voiceRef 可用于后续 TTS。供应商确认而试听缺失或实测短于 2 秒时，保留 upstreamConfirmed 和错误，任务及音色进入 failed。

错误：共同错误。未授权为 400 AUDIO_SAMPLE_AUTHORIZATION_REQUIRED。版本、标签、备注错误分别为 400 AUDIO_CLONE_SCRIPT_INVALID、AUDIO_CLONE_TAGS_INVALID、AUDIO_CLONE_NOTES_INVALID。样本体积、格式或时长无效返回 400，样本变化为 409 AUDIO_SAMPLE_CHANGED，供应商确认后缺少试听为 409 AUDIO_AUDITION_MISSING。上游被拒为 AUDIO_UPSTREAM_REJECTED，提交结果未知为 AUDIO_SUBMIT_UNKNOWN。样本持有准入确认时已不可访问（含对象键已被 GC 认领）返回 404 ASSET_NOT_FOUND，而非暂时性存储错误。

同进程、同一账号下并发提交相同 requestId 和输入时，共用一次准入及录音检测。同键异输入返回 409 REQUEST_CONFLICT。查不到原回执且该账号已有两个 queued、submitted 或 materializing 音频任务时，返回 429 AUDIO_CONCURRENCY_LIMIT，无需读取 COS 或检测样本。新增任务仍以事务内的配额检查为准。

样本持有准入事件与 queued 克隆任务先在 providers 库同事务保存，媒体确认 pin 后才可执行。同步准入或后台重试遇确定性 ASSET_NOT_FOUND 时，在 providers 短事务内将尚未提交供应商的 queued 任务转 failed、保存原错误与失败日志事件，并结算该准入事件；不阻塞同账号后续历史和持有投递。相同 requestId／相同输入回放这一已保存的失败任务（200），不同输入仍为 409 REQUEST_CONFLICT，不再次读取样本或提交供应商。暂时性故障保持 503 与原 queued 任务／事件，重试沿原身份继续；已提交、结果未知或后处理中的事件不按此准入拒绝终结。

副作用：准入冻结已验证的样本身份和 SHA-256。执行时条件读取同一原件并保持私有，再向 OneLink 提交一次复刻请求。上传、检测或落库的暂时性失败只恢复后续步骤，不重复复刻供应商调用。

## GET /api/v1/audio/jobs/{jobId}

身份：本人登录会话。

输入：路径 UUID jobId。不接受查询参数或正文。

成功：200 返回 [POST /api/v1/audio/jobs](#post-apiv1audiojobs) 定义的统一任务视图。结果未知时保留 unknown，不显示虚构百分比。

错误：不存在与越权均 404 AUDIO_JOB_NOT_FOUND。其余见本域共同约定。

副作用：只读本人持久任务，不重新提交供应商调用。

## POST /api/v1/audio/jobs/{jobId}/recover

身份：本人登录会话及允许 Origin。

输入：路径 UUID jobId，正文必须为 {}。

成功：200 返回恢复后的统一任务视图。只恢复已有音频或供应商 URL 的上传、检测和发布。确定性失败或取消后的任务保持原终态及错误，不因输出已清理而重新解释为克隆缺试听。

错误：unknown 为 409 AUDIO_SUBMIT_UNKNOWN，已知克隆缺试听为 409 AUDIO_AUDITION_MISSING。其余见本域共同约定。下载过期保留原身份和错误。

副作用：不重新生成音频，不重发供应商 POST。只继续未完成的媒体验证、COS 和资产/记录发布。

## POST /api/v1/audio/jobs/{jobId}/cancel

身份：本人登录会话及允许 Origin。

输入：路径 UUID jobId，正文必须为 {}。

成功：200 返回统一任务视图。queued 包括样本预检，取消可结束为 cancelled。materializing 已停滞且无处理租约（lease_id 为空）、有错误码时，取消结束为 cancelled 并清除 PG 内输出字节或临时地址；此前已标 cancelRequested 的同类任务也可完成取消。仍有租约的 materializing、submitted 和 unknown 仅标 cancelRequested，不把租约到期视为已释放。分段提交中，取消先于下一次意图登记生效时停止后续发送。已登记的请求按实际返回结算，费用不能撤回。其余已收到的结果仍可继续发布和恢复；ready、failed、cancelled 保持原终态。

错误：不存在与越权均 404 AUDIO_JOB_NOT_FOUND。其余见本域共同约定。

副作用：保存取消意图，或结束上述已停滞的本地后处理；不声称供应商已撤回，也不删除既有音色、COS 或 Asset。关闭页面不取消任务。停止回复另用会话 cancel。

## GET /api/v1/audio/records

身份：本人登录会话。

输入：可选 before（上页末 recordId）及 limit（默认 20，1–100）。拒绝未知或重复查询键。

成功：200 返回 {items,nextCursor}，按不可变 created_at/id 降序。nextCursor 为 null 表示本页末尾。

错误：参数无效为 400 QUERY_INVALID。其余见本域共同约定。

副作用：只读本人音频记录，不调用供应商。

## GET /api/v1/audio/records/{recordId}

身份：本人登录会话。

输入：路径 UUID recordId。不接受查询参数或正文。

成功：200 返回 {recordId,jobId,assetId,kind,text,parameters,voiceRef,voiceSnapshot,modelRef,durationMs,format,createdAt}，供正文与参数复用。

错误：不存在与越权均 404 AUDIO_RECORD_NOT_FOUND。其余见本域共同约定。

副作用：只读持久记录。本人通过 [Asset GET](assets.md#get-apiv1assetsid) 取得同一资产的五分钟 playbackUrl 及 downloadUrl。地址到期后按 assetId 重新获取。

### 执行和恢复

克隆短音色样本由媒体 Worker 复用已下载的试听派生。实测 2–5 秒且编解码器为 MP3 的试听可直接双用，其他合规试听转为目标约 4 秒的私有 MP3。恢复使用已物化检查点和固定资产身份。派生写入从下发起两分钟内开始，注销沿既有五分钟窗口等待后回收该固定键。取消或失败后有序释放已登记锚点的临时持有，并将确认仅作预约的孤立键交给精确键回收。

供应商截止 180 秒，处理租期 30 分钟。输出最多 100 MiB，实测最多 3600 秒。 上传样本随签发响应发送 private ACL 头。新成品和试听显式写入 private ACL。恢复时仅对任务生成的固定对象键，以及归属、内容、大小和 ETag 均匹配的同一文件补齐私有权限。成功发布后清除 PG 内的输出字节或临时地址。检查点短暂失败时可重试本地保存，提交意图始终对应一次供应商 POST。整段与克隆的 submitted 过期转 unknown，queued 和 materializing 可以收回过期租期并按原身份继续。关闭时等待准入、调度和执行收束，再关闭媒体与数据库连接。

分段工作台在同一任务内按顺序、同一冻结音色发送。每笔提交前在有效租约内持久登记独占意图，登记与确认各自在同一次数据库更新中将租约续至至少 30 分钟后。整个分段合成不设固定 30 分钟总超时，进入成品物化时重新计时 30 分钟。单笔请求、下载及私有写入分别限时 180、90 和 60 秒。提交中失租或丢响应且意图未决时转 unknown，禁止重发。已确认后的本地处理失败以失败或已取消结算。合并后只有一笔也须通过私有音频解码和 MP3 编解码器检查。多笔请求全部确认后，按原序写入最多 2 MiB 的私有 JSON 清单。清单超限、分段解码失败或总时长超限时终止处理，已提交的请求可能产生费用。命令与回执只携带清单的键、ETag、字节数、SHA-256 及任务和输出身份，消息上限仍为 8 KiB。Worker 核验清单及各段的身份和完整性，逐段下载并解码为 48 kHz 双声道浮点 PCM，按背压写入同一 MP3 编码器，每处理完一段即释放该段文件。单段至少 1 毫秒，累计及成品不得超过 60 分钟，成品不超过 100 MiB。合成写入窗口为 10 分钟，回执等待 11 分钟，检查仍等待 180 秒，克隆参考文件写入窗口仍为 120 秒。校验完整性后只对成品建立检查点。恢复仅重用成品，不重新生成片段。一个任务发布一条记录、一个资产、一条索引为 0 的历史。记录接口不含分段，详情经本人的原任务读取。

临时输入、清单和私有合成输出在写入前按精确键登记回收，保护 30 分钟，另留 5 分钟迟到写窗口。每笔付费请求登记前，若已存片段的保护期剩余不超过 15 分钟，则先续期。进入拼接前若剩余不足 10 分钟写入窗口加 5 分钟余量，也须先续期。续期每批最多 500 个键，仅延长本人尚待回收、未被 GC 尝试删除、未发布且未被销户接管的临时对象。任一键未更新即终止，不再发送后续请求。物理删除依赖既有媒体 GC 删除身份及开关。销户按每批最多 4000 个键登记任务输出、片段、清单与合成输出，全部登记后才删除任务记录。上线前先运行供应商库增量迁移，确认 `mio_audio_jobs.segment_progress` 为可空 JSONB，旧任务保持 NULL。新旧拼接消息互不兼容。升级或回滚前先关闭分段准入，保持同一版本的 Mio 和 Compute 处理完已受理任务，确认音频命令队列待投递与未确认数均为零。再切换全部 Compute 消费者和共享任务池的 Mio 执行器，确认版本配套后恢复入口。回滚须保留该列、清单键回收及分批销户逻辑，直到依赖它们的存量任务清理完毕。

materializing 中明确的 400 AUDIO_OUTPUT_INVALID、409 AUDIO_OUTPUT_MISMATCH 或 409 AUDIO_VOICE_CONFLICT 结束为 failed，保留原错误、上游确认事实及固定输出身份，清除 PG 内输出字节或临时地址。其他错误不按全部 400/409 一概终结；暂时性 503、提交结果未知及检查点丢确认仍沿原恢复边界。failed 不再占用任务并发名额，也不触发再次生成。清理 PG 输出不撤销供应商副作用，不删除已登记的音色或对象。

输入错误包括AUDIO_TEXT_INVALID、AUDIO_PARAMETERS_INVALID、AUDIO_FORMAT_INVALID、AUDIO_SAMPLE_INVALID、AUDIO_SAMPLE_FORMAT_INVALID、AUDIO_SAMPLE_DURATION_INVALID、AUDIO_SAMPLE_AUTHORIZATION_REQUIRED。样本变化为409 AUDIO_SAMPLE_CHANGED。供应商拒绝为AUDIO_UPSTREAM_REJECTED，提交不确定为AUDIO_SUBMIT_UNKNOWN。媒体/存储错误保持脱敏与recoverable事实，未验证不发布ready。隔离测试与真实供应商验收分别报告。

### 创作日志投递

音频任务 ready 且作品记录发布后，在 providers 库同一结果事务登记稳定 event_id、原 occurredAt 的创作日志 outbox；确认无可恢复输出／克隆检查点的 failed 才登记失败。unknown、保存中及可恢复检查点不产生失败消息。outbox 插入失败回滚结果／作品记录，本地恢复不再次生成。

插件在三类媒体及管理策略均可用时，将 outbox 注入媒体域 `receiveAudio(eventId,event)`；providers 与媒体使用独立池，跨域回调期间不持有 providers 事务或连接。每秒领取最多 20 条，以租约和 `SKIP LOCKED` 避免并发重复领取；失败至少间隔一分钟重试，保持原事件身份和时间。自原 occurredAt 满 7 天即停止投递并落 dead_lettered_at／脱敏告警；成功投递不重放。接收端在一个媒体库事务内登记回执和消息，超保留窗口或超硬性重试窗口仅记回执。回执固定保留 8 天，防止缩短后调长策略令已清理消息复活，无反向回收握手。

`pnpm providers:migrate --apply` 包含 outbox 的幂等增量迁移，保留原任务与作品。启动只读检查所需表和字段；部署先迁移再启动。关闭插件先等待 outbox 当前回调，再关闭媒体消费者、策略快照及 providers 连接池。列表与已读接口见[创作日志 HTTP](notifications.md#get-apiv1notifications)。

自定义配音受理冻结 `providerKind=custom`、endpoint、卡片加密凭据、模型和音色引用，`catalogVersion=null`。音色必须属于同一张本人卡片且 present=true。实际生成 POST 之前再次核对当前总开关和回环权限；受理后撤销权限时，原排队任务以 failed 保留 `CUSTOM_PROVIDER_DISABLED` 或 `CUSTOM_PROVIDER_LOOPBACK_DISABLED`，上游 POST 为零，不归类为 unknown。

自定义 TTS 生成响应的传输与协议解析共用 200 MiB + 64 KiB 的 JSON 正文上限，按实际读取的字节累计。每个音频字节用两个十六进制字符表示，解码后的音频仍限 100 MiB。若供应商返回公网 HTTPS 地址，下载的音频单独受 100 MiB 上限约束。

自定义输出沿相同的十六进制或公网 HTTPS 下载、私有 COS 上传、检测、资产发布、作品和历史链。结果下载不携带供应商 Key；未知回执或保存失败保留原 requestId/jobId 和检查点，恢复不重新生成。自定义克隆的 HTTP 与对话工具入口均返回 `MODEL_USAGE_UNSUPPORTED`，总开关关闭时先保留 `CUSTOM_PROVIDER_DISABLED`，不读取样本或创建克隆任务。OneLink 原 TTS、克隆与本地刷新保持原行为。
