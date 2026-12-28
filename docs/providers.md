# 用户服务商配置与动态模型目录

每个登录用户可保存一个逻辑 `onelink` 配置和多张自定义服务商卡片。身份沿[认证底座](auth.md)，接口正文见[供应商 HTTP](apis/providers.md)，出站见[万联集成](integrations/onelink.md)。[万联 PRD](tasks/onelink-integration/prd.md)与[万联原厂协议路由 PRD](tasks/onelink-vendor-routing/prd.md)维护需求与安排，实际接受范围和限制见各自成果入口（如[万联成果](tasks/onelink-integration/complete/report.md)）。目录、协议实现、真实观察和业务接受分别判定。

## 配置与迁移

仅完整设置以下三项才启用本域；不回退认证数据库、登录 secret 或他人 Key：

| 变量                          | 含义                                                        |
| ----------------------------- | ----------------------------------------------------------- |
| `MIO_PROVIDERS_DATABASE_URL`  | 本域 PostgreSQL URL；独立持池，可与认证或对话同库           |
| `MIO_PROVIDERS_MASTER_KEY`    | 部署注入、独立于认证 secret 的 32 字节随机密钥，标准 base64 |
| `MIO_PROVIDERS_MASTER_KEY_ID` | 1–64 个字母、数字、下划线或连字符                           |

`pnpm providers:migrate` 展示 SQL；`pnpm providers:migrate --apply` 在一个事务内升级并检查。停止旧实例并按库责任备份后执行，启动只读检查，不自动迁移或联网。不兼容结构、约束冲突及迁移失败须核对原数据；失败事务不留下半套可运行结构，不承诺自动降级。

OneLink 表使用 `mio_provider_` 前缀。`configs` 保存账号归属、凭据密文和刷新记录。`catalog_models` 按 `(provider_type, raw_model_id)` 持有平台模型及其全局唯一的 `model_key` UUID、展示数据、可见开关和来源。`model_routes` 按 `(provider_type, raw_model_id, operation)` 持有精确的原厂协议路由。`model_route_revisions` 记录路由新增、变更、启停、删除及回滚的版本和快照。`models` 保存本人的发现记录、展示覆盖、历史个人 UUID 对照及语音准入数据。

`model_preferences` 按 `(provider_id, raw_model_id, usage)` 保存偏好，部分唯一索引保证每个账号每种用途至多一个默认。`model_verifications` 按 `(provider_id, raw_model_id, operation)` 记录实测。两者直接外键关联 `configs(id)`，即使没有个人发现行也可保存。各表按 C collation 精确匹配 raw ID。

`mio_provider_platform_defaults` 由供应商显式迁移创建。主键 `(provider_type, usage)` 为 OneLink 的 chat、image、video、voice、music 分别保留一个位置。升级扩大用途 CHECK 并保留已有平台默认和个人偏好。精确的 `(provider_type, raw_model_id)` 外键指向平台目录并限制删除。记录包含可空的 `updated_by` 和必填的 `updated_at`。供应商启动只读核对列类型、用途 CHECK 和组合主外键。管理服务关闭时，供应商仍读取同一张表。

`mio_provider_scene_bindings` 与 `mio_provider_scene_binding_models` 由供应商显式迁移创建，启动时只读核对。图片、视频与视觉理解的可用场景及绑定要求见[动态模型注册表](apis/admin.md#get-apiv1admindynamic-models)。绑定保存启停、修订、主模型（`priority=0`）及至多 5 个按优先级排列的备选。明细以 `(scene_key, raw_model_id)` 防止重复绑定，并以 `ON DELETE RESTRICT` 外键指向平台模型。

升级幂等回填平台 UUID 和偏好、实测的 raw ID，删除旧补录开关及旧人工补行的合成元数据，保留这些行的历史 UUID 和用户覆盖。无启用路由的可见模型在迁移中下架。历史 `model_policies` 与匹配启用路由的 `model_adaptations` 继续先回填再退役。新写入模型默认下架；初次由路由导入登记的模型按该批是否有启用路由决定初始可见性。

模型表可空保存用户名称和描述覆盖，分别最多 100、500 个 Unicode 字符；显式迁移为已有四表结构增列及长度约束，启动只读核查列与约束。旧行保持空覆盖，原身份、元数据、偏好及未知发现时间不变。刷新、凭据轮换和重启保留覆盖；显示回退及修改规则见[模型 HTTP 契约](apis/providers.md#get-apiv1providersonelinkmodels)。

旧表升级只承接同凭据、connected、models-only 且完整合法的旧 discovery；成功空列表仍有目录版本。旧失败或其他凭据的观察不补成成功。旧偏好生成稳定映射或 historical 行，无发现来源的行不填发现时间/目录版本。原文不可解析的引用保留为 `legacy_ref` 与 `LEGACY_MODEL_REF_INVALID`。迁移使用合法 raw ID 空间之外的键保存这类记录。映射冲突回滚，要求核对备份中的原偏好。

迁移默认读取同库已有的对话及回执绑定，只为 owner/配置匹配的旧引用补 historical 行，不改原绑定、digest、回执或 JSONL。对话位于另一数据库时，显式提供 `MIO_CONVERSATIONS_DATABASE_URL` 并运行 `pnpm providers:migrate --apply --with-conversations`；该连接只读引用，供应商写入仍在本域事务，无跨库外键。升级前冻结这些源记录并备份；本地测试不构成生产迁移验收。

旧 92 项数据原样保存在[测试参考](../tests/providers/fixtures/onelink-legacy-snapshot.ts)，不为任何用户 seed 成员或适配。生产代码和构建不依赖该文件；构建先清理生成的 dist，防止已移出模块残留在包中。

供应商迁移同时创建或升级 `mio_provider_voices`、`mio_provider_voice_catalogs`、`mio_audio_jobs` 和 `mio_audio_records`，并扩展路由、验证和修订表的操作约束。同库启动检查对应类型与操作约束。按资产配置登记和读取试听、复刻样本、成品资产。启用管理后台时，使用它的显式迁移更新路由模板的操作约束。[音频 API](apis/audio.md) · [管理 API](apis/admin.md)

## 自定义服务商

部署时使用同一供应商数据库和主密钥，独立执行 `pnpm custom-providers:migrate --apply`。插件持有 `mio_custom_provider_policy`、`mio_custom_provider_configs`、`mio_custom_provider_models`、`mio_custom_provider_active_defaults` 和 `mio_custom_provider_voices` 五张独立表。新增音色表由同一显式迁移安装；启动只读检查其存在及账号关闭屏障。音色按卡片、来源和区分大小写的上游 ID 唯一，拥有稳定 UUID、收藏和手动标记。注销时每批最多删除 100 条音色，子行清完后才删除卡片，避免外键级联无界清理。自定义服务商总开关和回环子开关初始均关闭，由管理后台热更新。用户可同时启用多张卡，每个账号最多 20 张。凭据以 AES-256-GCM 和独立用途 `mio:custom-provider:credential:1` 加密，并绑定用户、卡片和凭据版本。账号注销时先停用卡片并清空密文，再分批清理账号的插件业务数据。

自定义卡的 Base URL 接受公网 HTTP/HTTPS，须包含所需版本前缀，保存时移除末尾斜杠。回环开关仅开放 Mio 插件进程所在网络环境的 `localhost`、`127.0.0.0/8`、`::1` 及映射到 `127.0.0.0/8` 的 IPv6 地址。私网、链路本地及云元数据地址始终禁止。文本、图片、视频、语音和模型测活请求使用筛选后的地址建立连接，并禁用重定向。公网域名只能连接公网地址。图片结果下载使用公网 HTTPS，独立于卡片的地址与认证方式。

创建和修改卡片均在事务内锁读策略，创建卡片、换密、提交 `baseUrl` 或提交 `enabled: true` 时校验最终地址。总开关关闭后，显式使用自定义卡的新测活、文本、图片、视频或语音请求返回 `403 CUSTOM_PROVIDER_DISABLED`。回环权限关闭后，显式使用回环卡的新请求返回 `403 CUSTOM_PROVIDER_LOOPBACK_DISABLED`。聚合目录、个人默认与平台默认匹配、场景选模均按当前策略排除不可用的对话、图片、视频和语音模型。已保存的偏好保留，恢复权限后重新参与选择。

普通编辑按规范化后的 `URL.origin` 比较协议、主机和有效端口。同源改路径可保留原 Key。跨源编辑返回 `400 PROVIDER_CREDENTIAL_REQUIRED`，须通过[换密接口](apis/providers.md#put-apiv1providerscustomidcredential)同时提交目标地址和新 Key。换密在锁定本人卡片后核对修订和目标地址，一次写入配置与密文，`revision` 和 `credentialVersion` 各加一并清空测活结果。测活和任务准入使用成对的地址与凭据，旧修订的测活结果不能覆盖新配置。

文本调用及图片、视频、语音 POST 发出前按当前开关与冻结地址再次检查。策略在派发前撤销时，对话、漫剧和画布文本以 `failed` 保留相应策略错误码，图片和视频任务以 `rejected` 保留相应错误码，语音任务在尚未发送时以 `failed` 保留该码，不计作未知提交。已通过发送门禁的在途请求可完成，已受理请求的重放沿用原回执。回环权限关闭后仍可查看、删除回环卡。总开关开启时还可停用、改名，或随新 Key 一起迁至公网地址。

对话路由由卡内模型声明选择 Chat Completions、Messages 或 Responses。通用对话、视觉对话、漫剧和画布文本沿同一模型引用选取通道。漫剧冻结该卡的密文和协议快照。新建对话模型时，默认上下文窗口为 128000 tokens，最大输出为 8192 tokens。

图片模型从五个服务端模板选取。OpenAI 支持生成、编辑和 PNG 蒙版。工作台、画布、漫剧主体和镜头的[普通生图](apis/compute.md#post-apiv1computeimages)使用 OpenAI 模板时，无参考图走 `/images/generations`，有参考图走 `/images/edits`。火山方舟、Vidu 和 Kling 生成模板通过各自的生成端点接收参考图，Vidu 和 Kling 支持异步提交和查询。Kling 另有专用原生扩图模板。创建和修改图片声明以 `driver` 和 `operation` 选模板，路径、能力、参数默认值和输出规格由模板决定。图片请求支持卡片的 `bearer`、`x-api-key` 和 `token`。卡片及凭据可用、模型启用且满足策略时，生成模板可进入聚合目录和普通图片选模，也可用作个人图片默认。纯扩图模型只参加扩图场景选模。[图片模板接口](apis/providers.md#get-apiv1providerscustomimage-templates)

视频模型从五个服务端模板选择：火山方舟、Kling 标准、Kling Omni、Vidu 和 Veo。新建视频模型明确传入 `driver`、`operation=video.generate` 和模板 `submitPath`，以完整三元组精确匹配；修改普通属性保留模板，修改选择键重新匹配。路径、查询、参数和输出规格由服务器模板决定，旧占位声明保持不可运行。Kling 标准与 Omni 由模板路径区分，不按 OneLink 模型名猜测。卡片 Base URL 包含版本前缀，Veo 不重复拼接 `/v1beta`；认证沿卡片 `bearer`、`token` 或 `x-api-key`，Vidu 可用 `Token`。[视频模板接口](apis/providers.md#get-apiv1providerscustomvideo-templates)

视频执行器未装配时，已保存的自定义视频模型不进入可运行目录或有效默认，[单型号能力](apis/compute.md#get-apiv1computevideo-capabilitiesmodelref)返回不可用。视频受理时冻结卡片 ID、endpoint 和加密凭据，提交前再次检查当前策略。已经派发的任务续查和原任务显式恢复中的过期结果 URL 刷新按冻结卡片 ID 单表读取当前凭据，不受总开关关闭中断；回环出站沿原任务已受理快照。卡片 Base URL 或认证方式改变后，新凭据不会发往旧 endpoint；旧任务保留原身份与错误，不重发生成 POST。存量无卡片 ID 的 OneLink 任务沿原账号回退。Veo 同源需鉴权结果返回 `VIDEO_AUTHENTICATED_RESULT_UNSUPPORTED`，公网 HTTPS 结果沿独立下载和私有 COS 落库。

自定义视频仅接收本人的普通资产引用，不提供火山 `materials` 认证素材能力；携带认证素材时在 OneLink 绑定或上游查验前以 `VIDEO_MATERIAL_MODE_UNSUPPORTED` 拒绝。OneLink 模型白名单、网关前缀和认证素材链保持独立。

语音仅提供唯一的 `MiniMax Voice` 只读协议模板：`driver=minimax-tts`、`operation=audio.tts`，向卡片 Base URL 追加 `/t2a_v2`。模板使用通用 speed、volume、pitch 和 MP3/WAV/FLAC 能力，不按型号名称启用 OneLink 专属特效。有效且启用的 TTS 模型可进入语音目录并设置个人语音默认；旧占位声明可以改名、停用，但不因此获得运行或默认资格。[语音模板与手动音色](apis/providers.md#get-apiv1providerscustomvoice-templates)

自定义音色存入插件音色表，不复用 OneLink 音色目录、克隆占位或资产 GC 表。列表与刷新可按所选 `modelRef` 隔离卡片。省略时聚合 OneLink 本地音色及当前策略允许、存在有效语音模型的卡片，统一按创建时间和 UUID 分页。自定义 TTS 执行模型与音色向本人返回所属卡片的 `providerId`，供客户端核对归属。手动补充只保存上游音色 ID 和名称，本人手动音色可以删除。三种来源描述上游资源来源，不表示支持自定义通道克隆。

显式刷新每张卡仅发送一次 `POST /get_voice`。请求期间不持有数据库锁。写入事务先锁定当前策略和本人卡片，复查总开关、回环权限、卡片启用状态和密钥。只有 Base URL、认证方式和凭据版本与请求快照一致时才同步，改名不影响同步。上游失败或写入检查失败均保留本卡现有目录。同步保留 UUID、收藏及手动音色，只有缺失的非手动音色下架。

自定义配音冻结 endpoint、卡片密文和模型能力，实际提交前保留总开关与回环策略错误。上游十六进制音频或公网 HTTPS 结果沿既有私有 COS、检测、资产发布、作品和历史链处理，恢复只复用检查点，不重发生成。自定义克隆入口和对话克隆工具均拒绝 `409 MODEL_USAGE_UNSUPPORTED`；总开关关闭时先保留 `403 CUSTOM_PROVIDER_DISABLED`。OneLink TTS、克隆、本地刷新和引用资产链独立保留。[语音 API](apis/audio.md)

每张卡分别保存各用途的个人默认。聚合目录优先取活动卡的有效个人默认，其次在可用的卡中选择有效个人默认，再尝试可执行且匹配平台默认的模型。同级先取 OneLink，其次按自定义卡的 `sort_order`、`created_at` 升序。同卡优先比较完整原始模型 ID，再比较最后一个斜杠后的名称，两者均忽略大小写。没有候选时返回 `MODEL_DEFAULT_NOT_SET`。音乐默认沿用 `ADAPTER_PENDING` 预设。[服务商目录](apis/providers.md#get-apiv1providersmodels)

## 图片场景选模

智能超清、局部涂抹重绘和扩图须先启用平台场景。管理员可绑定任何有已启用且合法的 `image.generate` 路由的模型，包括普通目录隐藏、被本人偏好禁用或仅支持扩图的模型。本人 OneLink 已配置、已启用、凭据未被拒绝且至少有一个这样的候选时，目录展示场景可用。候选按主模型和最多五个备选的顺序读取，优先级从 0 到 5。场景已启用但没有就绪图片路由时，OneLink 返回 `SCENE_MODEL_UNAVAILABLE`。

OneLink 的场景协议在图片准入时按请求逐个适配。跳过无法携带必要字段的候选，按适配后的路由重新派生图片能力，沿用路由和输入校验，冻结全部可执行候选。适配只影响本次任务，平台声明、普通图片选模和自定义模板保持原样。若所选来源没有可执行候选，返回 `409 IMAGE_OPERATION_UNSUPPORTED`，不提交上游或切换来源。

当 OneLink 在选模阶段不可用且自定义总开关开启时，使用下列自定义选模规则。

自定义扩图先按卡片顺位、卡片创建顺序和卡内模型创建顺序选取首个启用且能力合格的专用扩图模型（`operation=image.outpaint`）；没有合格专用模型时只检查当前生效的图片默认。局部涂抹重绘和智能超清只检查当前生效的图片默认。默认项复用常规图片默认解析，须生效且来自自定义卡，并满足当前场景能力。自定义选模不比较后台槽位中的模型名称，也不继续尝试其他非默认图片模型。每次仅冻结一个候选，`priority=0`、`isFallback=false`，失败不跨模型降级。

场景可用性、来源展示与受理快照共用同一选择结果。自定义智能超清仅返回该模型支持的档位。当自定义总开关开启且有启用卡时，未启用或未配置的场景统一返回 `SCENE_NOT_ENABLED`；场景已启用但未选出合格模型时，聚合目录与新建请求使用 `SCENE_CUSTOM_PROVIDER_UNSUPPORTED`。无启用自定义卡或总开关关闭时按 OneLink 场景资格及原优先顺序返回原因。[聚合场景契约](apis/providers.md#get-apiv1providersmodels)

## 智能超清

工作台、漫剧主体、镜头和画布以 `image.smart_upscale` 提交一张本人图片和一个目标档位。OneLink 可用时固定展示 `2K`、`3K`、`4K`。可灵纯扩图路由必须提供扩边几何，准入时跳过。其余路由补齐单图参考能力。OpenAI 使用编辑操作，沿用编辑路径，缺省为 `/v1/images/edits`。方舟、可灵和 Vidu 使用带参考图的生成操作。可灵和 Vidu 使用异步提交，须有对应的查询规格。可灵未声明参考图格式时，含 `omni` 的提交路径使用 `image_list`，其余使用 `image`。

OneLink 候选命中 `resolutionSizeMap[size][aspect_ratio]` 时保留档位和比例，驱动按原矩阵发送像素尺寸。未命中时移除本次冻结路由的矩阵，放行请求档位并保持默认尺寸与白名单一致。OpenAI multipart 编辑或比例不在白名单时省略 `aspect_ratio`。驱动按原协议发送目标档位，可灵的 `resolution` 仍为小写。自定义卡沿用模板的档位、比例和矩阵约束。降级保持同一档位，提示词与资产引用共用一份。

场景沿用下文的提交失败分类和冻结顺序。已有受理回执沿同一任务身份重放。聚合目录返回选中供应商的可用档位，工作台历史保留场景键与原始意图。[工作台提交](apis/compute.md#post-apiv1computeimages) · [供应商目录](apis/providers.md#get-apiv1providersmodels)

## 扩图

工作台、漫剧主体、镜头和画布使用 `image.outpaint`。OneLink 的 `kling-images` 候选统一冻结为可灵原生单图异步扩图，提交至 `/kling/v1/images/editing/expand`，按该路径追加 `/{task_id}` 查询。保留原查询次数与期限，缺省为 120 次、600 秒。同步 `openai-images` 补齐 `outpaint`、单图参考和像素几何能力，使用原编辑路径或 `/v1/images/edits`。跳过方舟、Vidu 和强制异步的 OpenAI。自定义卡沿用专用扩图模型及图片默认规则。

一次扩图冻结一张本人原图、非空提示词和四边像素量。图片服务按场景修订冻结选中候选，仅为声明必需异步的候选启用异步。同步 OpenAI 使用 multipart 编辑请求并发送 `geometry` 四边像素量。可灵驱动在提交前从已校验的原图字节读取宽高，将左右像素除以宽、上下像素除以高得到扩边比例。每边比例须在 `[0,2]`，请求的扩图面积最多为原图的三倍。资产按实际返回的宽高登记。提交降级、续查与重放沿用下文的场景安全边界与冻结顺序。账号及场景不可用时直接返回对应资格错误。[工作台提交](apis/compute.md#post-apiv1computeimages) · [可灵原厂协议](integrations/onelink.md#必须遵守的约束)

## 视觉理解与消除笔

`chat.vision_understand` 复用现有场景绑定，仅支持 OneLink。主备模型可以隐藏，按[动态模型的能力要求](apis/admin.md#put-apiv1admindynamic-modelsscenekey)校验。消除笔在新建图片任务前检查视觉理解场景。未配置 OneLink 返回 404 `PROVIDER_NOT_CONFIGURED`，仅启用自定义服务商返回 409 `SCENE_CUSTOM_PROVIDER_UNSUPPORTED`。场景未启用、无可用模型或能力不符返回对应的 409 和中文提示。上述情况均不写入图片任务，不调用模型。

创作、画布和漫剧的消除笔使用 `image.inpaint`，内部冻结 `maskMode=erase`。蒙版外扩半径按短边的 0.6% 四舍五入，限制在 2 至 12 像素。视觉理解只接收两张保持原比例、最长边不超过 896 像素的 JPEG，依次为转正后的原图和叠加半透明红底及橙黄轮廓的标记图。执行时按绑定顺序读取本人 OneLink 快照，复用无会话结构化调用。仅明确的限流、上游服务错误或模型不存在可切换候选。超时、鉴权失败、取消、结果未知和输出异常均不重发。

- 视觉结果须为 JSON 对象，含布尔值 `ambiguous`。为真时任务以 `rejected`、`IMAGE_INPUT_INVALID` 结束，提示“未能识别要消除的目标，请完整涂抹要消除的物体后重试”。视觉调用失败时任务以 `failed` 和相应的错误码结束。两种情况都不请求生图。
- 为假时，`edit_instruction` 去除首尾空白后须为 1 至 1000 个字符。提交生图前将指令保存在 `command.sceneRouting.resolvedErasePrompt`，图片模型降级和恢复时复用。准入时排除不支持显式指定张数的图片路由，并为指令预留命令字节预算。生图发送原图、外扩后的硬边蒙版、该指令与 `n=1`，省略 `input_fidelity` 和重绘后缀。业务历史不展示内部指令。
- [局部涂抹重绘](#局部涂抹重绘)的回图处理同样适用于消除笔。消除笔以外扩后的区域计算合成权重，外扩区外的像素保持原样。

## 局部涂抹重绘

创作、漫剧主体、镜头候选编辑及画布带 PNG 蒙版的编辑使用 `image.inpaint`。OneLink 仅接受无需强制异步的 `openai-images`，冻结时补齐 `edit`、至少一张参考图和 `allowMaskPng:true`。使用原编辑路径或 `/v1/images/edits`，通过 multipart 发送原图和 PNG 蒙版。方舟、可灵和 Vidu 无蒙版字段，直接跳过。自定义候选为当前生效且能力合格的图片默认模型。

`maskMode=inpaint` 或缺少该字段的历史任务沿用局部重绘。蒙版重绘每次最多请求 8 张，仍受模型自身张数上限约束。超过 8 张时图片准入返回 400 `IMAGE_INPUT_INVALID`，不请求生图。仅当 `image.inpaint` 任务有一张源图和一张蒙版时，执行以下处理。直选模型和多参考图沿用原有传递方式。

- 按 EXIF 转正后的源图尺寸处理蒙版。创作入口要求转正后尺寸相同，其他入口以最近邻方式缩放蒙版。Alpha 小于 128 的像素可编辑，其余保留。选区为空、源图或蒙版解码失败、任一图片超过 6400 万像素时，任务以 `rejected` 和 `IMAGE_INPUT_INVALID` 结束，不发起上游 POST。
- 出站和合成均使用原选区，不向外扩。出站时把可编辑区编码为透明白色、保留区编码为不透明黑色，使用 RGBA PNG 和 [`input_fidelity=high`](integrations/onelink.md#必须遵守的约束)。每个候选从原提示词追加一次仅修改透明区的约束。原始资产、持久化命令和历史回显保持不变。
- 同步回包逐张转正，用 Lanczos3 对齐到源图尺寸。消除笔或源图无透明通道的局部重绘会跳过透明洞与蒙版高度重合的回显图。带透明通道的普通重绘仅跳过 alpha 精确复现硬边蒙版的回显图。超出请求数量的回图按原顺序取前 `n` 张有效成图，`n` 缺省为 1。没有有效成图时任务以 `failed`、`IMAGE_OUTPUT_INVALID` 结束。
- 选区外逐像素保留源图，选区内从边缘向内羽化，半径为短边的 0.6% 四舍五入后限制在 2 至 12 像素。腐蚀所得核心和独立细笔画完全采用成图，其余选区按高斯模糊权重混合。源图带透明通道时同时处理 Alpha。
- 合成后的无损 PNG 写入本地回执，恢复时直接复用。正常数量的批次中，损坏成图按原索引登记无效，不用原图或未经合成的成图替代。单张成图读取上限为 128 MiB。首张下载失败沿用 `IMAGE_DOWNLOAD_FAILED`，后续下载中断则保留前序结果和未收齐的回执。

图片任务冻结选中卡片的加密凭据、默认水印、场景绑定修订和有序候选，并按本次输入筛选可执行候选。源图和蒙版引用本人已就绪的资产。蒙版须为 PNG，同一资产兼作两者时只核验一次。显式参数及蒙版原样参与路由校验。选中供应商的候选全部不兼容时返回 `409 IMAGE_OPERATION_UNSUPPORTED`。显式异步提交还须有可执行的异步适配。整份落库命令上限为 160,000 UTF-8 字节，共用一份提示词和资产引用。凭据密文只写入执行表的共享快照，发送时解密。任务重放沿用原场景身份和已冻结候选。

OneLink 只允许在明确失败的 `429`、`5xx` 或确认型号不存在的 `404` 时按冻结顺序切换下一候选。自定义场景仅有一个候选，沿原任务返回本次错误。原生协议下裸 `503`、裸 `404`、超时、断网和无法确认的成功回执按原次提交结果处理，未知结果只提交一次。上游 `400`、`422` 以 `IMAGE_REJECTED` 结束任务。`401`、`403`、已返回图像、已取得异步任务 ID 和后续轮询失败也不会切换型号。切换完成后记录脱敏 `IMAGE_SCENE_FALLBACK`。符合普通生图资格的 OneLink 路由按实际产出结果的型号记录目录实测。

删除已绑定的平台模型，或停用、删除已启用场景引用的 `image.generate` 路由，返回 `409 SCENE_BINDING_IN_USE` 并回滚事务。路由保持合法且启用时，场景引用允许直接修改尺寸、参考图、驱动、路径和蒙版等参数。管理员可独立调整普通目录可见性。场景的公开就绪状态见[供应商目录接口](apis/providers.md#get-apiv1providersmodels)。

## 凭据与资源

Key 仅由凭据写入口接收。AES-256-GCM 使用随机 12 字节 nonce、16 字节 tag，AAD 绑定格式、owner、配置、credentialVersion 和主密钥 ID。元数据查询只返回 hasKey 和固定 mask，不解密。明文、密文、源异常均不得进入 HTTP、日志、Session 或工具参数。

轮换原位替换密文并递增 credentialVersion，保留启停、水印、模型身份和偏好。旧成员转为 historical，已实测状态失效。chat、image 和 video 可立即按新 Key、平台上架、路由就绪和本人偏好取得资格。voice 须等待新 Key 的成功发现。当前只保存当前密文，不提供历史 Key 平台。重启须注入同一主密钥和 ID；缺失在配置阶段拒绝，错误密钥/篡改在解密时拒绝，不回退。

[存储](../src/providers/store.ts)自持最多 5 个连接、连接/查询等待各 5 秒。所有用户配置变更在配置行锁下串行；初建 owner 唯一约束及客户端 expectedRevision 防并发覆盖。刷新开始和完成、配置/展示覆盖及偏好更新递增 revision；平台路由实质更新独立递增 `mio_provider_model_routes.declaration_version`。关闭取消并等待发现，先停止提示词 runtime 准入并排空其模型调用、观测与验证，再收敛对话运行并关闭本域池；即使对话清理失败也释放本域并保留错误。共同资源约束沿[PostgreSQL](integrations/postgres.md)。

## 无模型账号资源凭据

[供应商服务](../src/providers/service.ts)的 `snapshotAccount(ownerId)` 只核验本人 onelink 配置存在、enabled 且 credential_auth_state 不是 rejected，返回配置身份、credentialVersion 与受控密文快照；不读取模型、默认项、路由或目录资格。`openAccountSnapshot(ownerId,snapshot)` 复用 AES-256-GCM/AAD 解密，仅供一次受控出站请求内存使用；错误 owner 或密钥篡改拒绝。快照与明文不进入 HTTP、日志或持久素材记录。

[素材域](apis/materials.md)是当前消费者。本地列表与详情不依赖当前 Key、不解密或联网；新出站使用当前账号快照，轮换不重绑资源 owner 或改写历史。对已有资源仅通过单资源 Get 核验访问，素材 403 只阻塞该资源出站，不把整个 provider 标 rejected，不删除本地映射；精确 404/ResourceNotFound 与 403 分开处理。素材操作成功不赋予模型 verified，模型目录发现也不授予素材资源权限。关闭先收敛素材消费者，即使消费者清理失败仍关闭供应商池并聚合错误。

## 素材认证会话密文

素材认证复用同一部署 32 字节主密钥与 AES-256-GCM 五元组；`sealMaterialAuth/openMaterialAuth` 仅给材料会话保存必要 H5Link/BytedToken，AAD 使用独立固定 `mio:materials:auth-session:1`、ownerId、sessionId 与 masterKeyId，不能与凭据用途互解，旧凭据 AAD 和字节格式保持原样。普通会话元数据读取不解密；只在公开 launch 的受控重定向或有 digest 证明的服务端结果复核时打开。会话完成/到期清密文与授权保留策略见[认证会话接口](apis/materials.md#post-apiv1materialsauth-sessions)。Key 轮换保留会话归属，验证使用当前 owner 账号资格，不给模型赋予 verified，不把资源 403 扩大为整个账号 rejected。

## 目录、刷新与资格

个人隐藏按本人配置、原始模型 ID 和用途记录于 `mio_provider_model_preferences.hidden_credential_version`（可空 integer）。显式迁移幂等增列并验证 CHECK：隐藏版本为空，或大于零且 `enabled=false AND is_default=false`；历史行保持 NULL，启动只读核验列类型和约束，不自动迁移。

隐藏前必须先停用；启用或无偏好行返回 `MODEL_MUST_BE_DISABLED`，已隐藏重复修改返回 `MODEL_HIDDEN`。隐藏事务保存当前 `credential_version`、清除该用途个人默认并递增配置修订。桥接仅在同用途无其它 OneLink 个人默认时清活动指向。个人目录按用途剔除隐藏项；五类用途的默认解析在平台默认被本人隐藏时返回 `unavailableReason=MODEL_USER_HIDDEN`，区别于普通停用的 `MODEL_DISABLED` 和平台下架的 `MODEL_HIDDEN`。多服务商没有有效个人默认或其它卡平台匹配接管时，聚合默认返回 `modelRef=null, source=null, effective=false, unavailableReason=MODEL_USER_HIDDEN`；有其它有效默认覆盖时沿用该默认，无默认且非个人隐藏时仍为 `MODEL_DEFAULT_NOT_SET`。运行准入继续返回 `MODEL_DISABLED`，不把目录原因用作新增准入判断。多用途型号隐藏一个用途不影响其它用途，全部目录继续匹配未隐藏路由。发现原始快照不变，DTO 不暴露隐藏版本。对话、图片、视频、语音和音色准入仍由停用偏好阻断为 `MODEL_DISABLED`；平台托管 smart_upscale/inpaint/outpaint 和漫剧已受理任务复核不受个人隐藏影响。

换 Key 后只有成功发现事务恢复 `hidden_credential_version < credential_version` 的偏好，清标记并启用；同版本重测（包括未测活先隐藏后的首次成功）、换 Key 测试失败均不恢复。未隐藏条目的停用、个人默认及自定义名称/描述保留；不解密比较新旧 Key。HTTP 仅接受 `hidden:true`，不提供反向开关或独立恢复接口，详见[模型 PATCH](apis/providers.md#patch-apiv1providersonelinkmodels)。

chat、image 和 video 以平台模型表和对应启用路由驱动显示与准入。平台模型须已上架，路由还须就绪，用户须保存启用且未被拒绝的 Key，并且该用途未被禁用。未配置 Key 的登录用户仍能浏览平台目录。所有账号使用同一 `onelink:model:<catalog.model_key>`。准入可解析本人历史个人 UUID、`legacy_ref` 或旧 `onelink:<category>:<rawId>`，原绑定和回执保留原文。

`discovered` 反映当前 Key 最近一次成功 GET `/v1/models` 的成员状态，raw ID 的大小写、标点及线路后缀原样比较。仅显式 POST `/test` 查询发现信息。刷新先递增序号，完整合法响应在同一事务发布新版本及成员状态。非最新序号或轮换前的响应被拒绝。

| 情况                           | 发现及后续准入                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| 保存 Key 后尚未发现            | 已上架就绪 chat、image 和 video 可提交；voice 等待本人成功发现                                   |
| 成功空目录                     | 发布成功版本和时间，个人旧成员标记 removed；已上架就绪 chat、image 和 video 仍可提交             |
| 超时、限流、临时失败、非法响应 | 保留同凭据最近成功快照和资格，更新最近尝试                                                       |
| 401/403                        | 当前凭据 rejected，新请求被阻止；同 Key 明确成功或轮换可解除                                     |
| Key 轮换                       | 旧发现记录转为历史，voice 重新发现，旧实测失效；平台模型继续由启用、认证状态、路由和偏好决定资格 |

供应商禁用阻止新调用，仍可显式发现。chat、image、video、voice、music 分别解析个人和平台默认。未配置、已禁用或凭据被拒时，默认项失效并返回账号原因。账号就绪时优先采用可选的个人默认。个人默认因禁用、下架、删除或路由失效等原因不可选时，若平台默认符合当前账号的用途资格，则在读取时采用平台默认，并通过 `personalFallback` 保留个人引用及原因。平台默认也失效或未配置时，保留失效的个人默认及原因。读取和回退不修改偏好或 revision。模型目录与未显式选模且尚未绑定的聊天使用同一条 MVCC 查询读取目录、个人偏好和最多五条平台默认。管理变更提交后，下次请求即读取新值。已有聊天绑定继续使用其绑定模型。

chat、image、video、voice 的平台默认须使用已上架且用途路由就绪的型号。chat 路由须显式声明正安全整数 `contextWindow` 和 `maxOutputTokens`，image 路由须达到 `asyncReady`，video 路由须启用且受当前代码运行支持，voice 须通过 `audio.tts` 运行时路由校验。语音默认还须经本人当前 Key 成功发现且该用途未被本人禁用。[配音模型目录](apis/audio.md#get-apiv1audiomodels)从同一快照计算执行模型和语音默认，仅在生效的默认引用出现在执行列表时返回 `defaultModelRef`，其余情况返回 null。普通用户仍可通过音频目录显式选择支持合成的模型和音色。平台音乐默认须使用目录分类为 `music` 的型号，允许隐藏且无路由。账号就绪且该型号未被本人在音乐用途中停用时，可见音乐可保存为个人默认或作为回退目标，仍显示 `effective=false` 和 `ADAPTER_PENDING`。

目录、路由与平台默认写入在事务内按目录键、操作路由、默认项顺序取得所需锁。删除所引用的模型、下架需要上架的平台默认型号、改变已设为音乐默认的型号的 `music` 分类，以及停用、删除或改坏所引用的用途路由（含清空默认 chat 的上下文或输出预算），均返回 `PLATFORM_DEFAULT_IN_USE` 并回滚整笔写入。路由启用后，已存在模型的可见性由管理员控制。停用或删除最后一条启用路由会在同一事务下架。[管理 API](apis/admin.md#put-apiv1adminmodelsdefaults)

已知上游任务 ID 的异步图片按任务 owner 和原服务商卡片，使用该卡当前保存的 Key 继续查询。自定义卡停用、总开关或回环开关关闭后，已受理的异步任务仍可在原期限和次数内续查。续查使用冻结的 Base URL 与认证方式，当前卡片的地址或认证方式变化、卡片删除或 Key 无法解密时，任务返回 `IMAGE_CREDENTIAL_UNAVAILABLE` 并保留原任务身份。历史任务缺少卡片 ID 时沿用该 owner 的 OneLink 凭据。没有上游任务 ID 的未知提交保留原状态，避免重发 POST。供应商是否允许使用轮换后的 Key 查询，以上游针对原任务的结果为准。

已经受理的漫剧结构化任务逐次出站复核冻结型号的上架状态及 chat 路由的存在、启用和适配状态。路由预算调整后的已受理任务仍按其冻结参数执行。失效时尚未开始的调用直接失败，已经出站的调用继续收敛。[漫剧 API](apis/drama.md)

用户为可见平台模型首次保存名称或描述覆盖时，按配置和 raw ID 写入个人历史行。之后刷新会复用该行，发现状态以真实成功快照为准。只改偏好时直接写入偏好表。组合修改共用配置行锁和 revision。

## 受控适配声明与实际验证

平台路由只接受[媒体格式注册表](../src/assets/media-formats.ts)中的规范 MIME，列表无重复项。视觉聊天的 `capabilityMetadata.allowedInputImageTypes` 和生图的 `paramSpec.allowedInputImageTypes` 限 JPEG、PNG、WebP。视觉聊天和支持参考图、编辑或扩图的生图声明须非空。纯文本聊天省略此字段，纯文生图填空数组。原生编辑的蒙版独立限定 PNG。视频的 `paramSpec.parameters.allowedInputMedia` 包含 `image`、`video`、`audio` 三个数组，分别与对应类型和数量上限匹配。上限为零时数组为空，否则须非空。声音复刻的 `paramSpec.allowedSampleTypes` 限 MP3、WAV、M4A 且须非空，配音和音色列表不带此字段。

首次切换前完成供应商和管理端迁移，管理端迁移只为缺少格式的模板补值。使用供应商迁移环境执行 `node scripts/service/migrate-input-formats.ts` 预览缺项数，加 `--apply` 按声明版本在同一事务中回填平台路由并记录修订。启停状态、已填的格式及其他配置保持不变。历史可用的图片三种格式、MP4/MOV 和 MP3/WAV 随对应能力保留。缺少整个参数规格的旧版视频展示声明保持不可执行。重跑不产生重复版本。历史审计快照保持原样。缺少必填格式的旧修订无法直接回滚，需补齐格式后重新发布。

发现状态、供应商展示数据、平台路由、用户偏好和实测分别返回。名称、`owned_by` 及描述用于呈现。已上架且启用的路由可在没有个人供应商元数据时显示，路由未就绪时显示 `ADAPTER_PENDING`。协议和参数由核实过的部署声明提供。

元数据不足的模型立即显示 ADAPTER_PENDING。适配解析对同一部署通过受控入口维护平台级原厂路由。未实现或未就绪时返回 `ADAPTER_PENDING`。路由导入登记平台模型，个人发现与实测来自各自的运行链路。

```sh
pnpm providers:route <--stdin | routes.json>
```

普通文件路径或 `--stdin` 导入单条路由对象、`{ routes: [...] }` 或 `1..500` 条路由数组 JSON（读取前校验普通文件或标准输入上限 `65536` 字节），写入前复用[逻辑路由器](../src/providers/onelink/router.ts)纯结构校验器核对已注册驱动（文本 `openai-chat`/`anthropic-messages`；图片 `openai-images`/`volcengine-ark-images`/`vidu-images`/`kling-images`）、驱动前缀路径不变量与 `paramSpec`；幂等重放相同路由不递增 `declaration_version`。路由条目形如：

```json
{
  "rawModelId": "<exact-discovered-model-id>",
  "operation": "chat",
  "vendor": "openai",
  "driver": "openai-chat",
  "classification": "chat",
  "submitPath": "/v1/chat/completions",
  "sourceKind": "protocol-reference",
  "source": "已核对的协议文档或实际观察依据",
  "sourceVersion": "依据版本"
}
```

`sourceKind` 必填且只能是 `protocol-reference`（协议/文档依据）或 `runtime-observation`（对应模型和操作的实际运行观察）。它只说明适配依据，不建立模型成员；`catalog-membership`、目录快照或旧模型清单不是适配来源，`onelink-v1-models` 等目录事实不能填入 `source`。来源类型按显式字段判断，不从 URL、名称或描述猜测。刷新继续由 `metadata_source='onelink-v1-models'` 表达目录成员事实，不能写入路由表。

图片路由统一使用纯原厂协议驱动（`openai-images`、`volcengine-ark-images`、`vidu-images`、`kling-images`、`gemini-images`），所有操作、尺寸、输出张数、参考图与异步边界均由路由 `paramSpec`、`requestDefaults` 与 `outputSpec` 显式声明，不按名称或前缀自动推断，也不保留按型号写死的旧图片 profile 表。`openai-images` 与 `volcengine-ark-images` 可选声明 `paramSpec.resolutionSizeMap`（`{ [tier]: { [ratio]: "WxH" } }`，宽和高均为 `64..16384` 的正整数像素），将统一的「分辨率档位 × 画幅比例」映射为上游像素 `size`；声明该映射表时，`allowedSizes` 必须与档位键（及可选 `'auto'`）一致，`allowedAspectRatios` 必须与所有比例并集一致，且已声明的 `requestDefaults.defaultSize` 须属于 `allowedSizes`。新版图片模板与管理后台可视化矩阵从行列直接推导尺寸和比例。`vidu-images` 与 `kling-images` 采用直传模式。目录返回的图片 `metadata.image` 由生效路由 `paramSpec` 派生。`modes` 来自 `supportedOperations`。普通生图选模及个人和平台的普通图片默认均要求路由支持 `generate`。可灵纯扩图路由的 `modes` 为 `["outpaint"]`，通过 `image.outpaint` 场景受理。参考图能力可声明 `references.maxImages`（整数 `1..16`，支持单参考与多参考），`edit` 须声明合法 `editPath`（或驱动同端点承载）与正数参考图上限，PNG 遮罩须显式开启 `allowMaskPng:true`，`outpaint` 必须在 `supportedOperations` 中列出并同时开启 `allowOutpaintGeometry:true`（派生像素 `geometry` 边界）；异步能力必须显式声明 `async:{operations,maxQueries,maxAgeSeconds}` 与恰好包含一个 `{task_id}` 的 `queryPathTemplate`，且 operations 必须是支持操作的子集。不得从模型名称、旧 92 项或目录数量推断 edit、mask、outpaint、async 或其他媒体协议。`references.maxImages` 只约束供应商明确声明的参考图能力，不是固定模型或图片容量策略；async 边界只约束有界查询（`maxQueries` 合法范围为 `1..200`，`maxAgeSeconds` 最长 86400 秒）。OneLink 图片目录使用已上架的平台模型和相应路由。当前 Key 的成功刷新只更新发现状态。启用图片前执行供应商迁移，启动只读检查路由与验证表约束；声明和目录发现均不证明真实生成可用。运行与未接受边界见[计算 HTTP](apis/compute.md#post-apiv1computeimages)。

工作台从模型目录取得比例、尺寸、默认尺寸、出图张数上限和参考图张数上限。协议适配详情继续由 `image.adaptation` 表达，像素映射保存在路由 `paramSpec`。对话工具的模型清单从生效路由独立派生其协议参数。详见[目录 HTTP 契约](apis/providers.md#get-apiv1providersonelinkmodels)。

标准 Kling、Kling Omni 与 Vidu 的异步图片模板默认查询 120 次，有效期 600 秒。显式执行 `pnpm admin:migrate --apply` 时，增量迁移将这些模板和匹配的 Kling/Vidu 图片路由中原值为 8 的查询预算升级为 120，并同步已存在的能力元数据副本。迁移保留自定义预算、声明版本、用户实测及已冻结任务的查询上限。

基础视频路由 operation 为 `video.generate`，仅接受六个固定 driver（`volcengine-ark-videos`、`kling-videos`、`vidu-videos`、`veo-videos`、`happyhorse-videos`、`wanxiang-videos`）、各 driver 固定 submit/query 路径和九个基础模式；路径、默认项与输出声明均不可配置任意字段。受控路由必须另有完整参数边界，只有平台已上架且路由启用、用户配置可用、驱动已装配时可提交。显式 `MIO_VIDEO_GENERATIONS_ENABLED=true` 且 A/B、生成域、COS 与供应商配置就绪时，方舟、Kling（含数字人）、Vidu、HappyHorse 和万相可执行；Veo 的鉴权下载和内联产物尚未接入，保持 `ADAPTER_PENDING`。路由导入不创建用户成员或验证记录；仅在成功物化并登记资产后按本人凭据和声明版本写真实验证。`node scripts/service/import-legacy-video-routes.ts` 默认只预览当前成员中的精确旧型号，`--apply` 只新增缺失路线并保留来源摘要，不覆盖已有路线。取消和手动恢复入口尚未开放；单次提交、后台恢复和资产消费见[计算 HTTP](apis/compute.md#post-apiv1computevideos)。

万相两个视频型号、可灵数字人和三个 Gemini 图片型号按[原厂协议](integrations/onelink.md#万相可灵数字人与-gemini)精确绑定操作、驱动和提交路径。模板只提供配置起点，运行时读取已发布的版本。协议支持与当前账号是否能调用分开判定。原有私有网关模板不变。

平台路由提供 chat、image、video 的实际操作分类。可选的聊天路由字段 `capabilityMetadata.contextWindow` 与 `capabilityMetadata.maxOutputTokens` 都是正安全整数。两项均声明时，最大输出不得超过上下文窗口。管理员写入不合法声明时收到 `400 ROUTE_INVALID`。目录逐条解析路由，损坏的声明对应不可运行的条目。普通 chat 运行时解析缺省的 `maxOutputTokens` 时使用 1024 tokens。平台默认 chat 和漫剧结构化任务准入使用显式的路由输出上限，缺失返回 `MODEL_MAX_OUTPUT_TOKENS_REQUIRED`。平台默认先核对 `contextWindow`。两个内置聊天路由模板在首次播种时省略最大输出字段，管理员可按型号填写。`pnpm admin:migrate --apply` 一次性清除旧版系统种子中 `openai-chat`、`anthropic-messages` 模板遗留的 4096 输出值，仅作用于操作为 `chat` 且最后写入者为 `system-seed` 的匹配模板。未知上下文/价格/工具/媒体能力不补值。来源明确是部署路由声明，不冒充供应商元数据。路由入口不创造成员、不接收任意外部主机 URL/Key/verified，不开放普通用户管理 API（平台管理员通过独立鉴权的[管理后台 HTTP](apis/admin.md)维护路由、修订回滚与模型策略）。每次实质路由更新递增 `declaration_version`、追加 `mio_provider_model_route_revisions` 快照并使旧版本验证回到 `unverified`，分类变化保留身份/偏好。

文本路由可声明 `capabilityMetadata.cacheRetention`，值限于 `none`、`short`、`long`。该字段随 fresh 请求的路由快照冻结。`anthropic-messages` 缺省为 `short`，发送 `cache_control` 的 `ephemeral` 标记。`long` 在该标记上添加 `ttl: '1h'`，须确认目标支持并显式配置。`none` 省略标记。`openai-chat` 由上游自动处理前缀缓存，Mio 保持原请求形状，省略显式缓存字段与会话关联头。实际缓存读写以对应调用的供应商用量为准。[OneLink 集成](integrations/onelink.md#使用经验与适用条件)

聊天路由通过 `capabilityMetadata.reasoning` 声明推理支持。`{supported: true, efforts: ['low', 'high']}` 开放已核对的档位，列表如有提供须非空、互异，值限 `low`、`medium`、`high`。`{supported: true}` 允许投影上游默认产生的实时思考。未声明或声明 `{supported: false}` 时，平台目录显示 `supported: false`。只有 `supported: true` 的路由可设 `capabilityMetadata.streamIdleTimeoutMs`，范围为 `1..120000` 的整数。省略时为 30 秒。创建会话时校验显式档位，接纳新消息时按当前路由重新校验并冻结能力和期限。推理能力以管理员路由声明为准，和目录成员、当前凭据、实际单次模型观测各自独立。最大输出能力随路由版本冻结，Mio 向 SDK 提交冻结能力与业务预算的较小值。[OneLink 集成](integrations/onelink.md#使用经验与适用条件)

管理员隐藏或删除平台模型后，用户目录即时移除该型号，新提交拒绝并返回 `409 MODEL_HIDDEN`。已经受理的任务沿既有快照和任务身份处理。

chat 路由可显式声明 `capabilityMetadata.inputModalities`；必须包含 `text`，仅接受互异的 `text`、`image`，缺省按纯文本处理。只有声明二者的路由可使用对话图片，并可声明四项正整数预算：`maxRequestImages` 默认 4、上限 16；`maxRequestImageBytes` 默认 10 MiB、上限 20 MiB，是每次请求全部图片的 Base64 硬上限；`requestImagePixelBudget` 默认 4,194,304、上限 16,777,216；`requestImageMaxBytes` 默认 5 MiB、上限 10 MiB，是单张预览的软目标。纯文本或未声明视觉的路由不能携带视觉预算。能力声明和预算不证明真实视觉调用成功。

OneLink 目录验证来自当前用户本人的成功运行观察。chat 采用成功正文调用，符合普通生图资格的 image 路由和符合运行资格的 video 路由采用成功物化的产物。纯扩图以原任务的结果和已登记资产确认。OneLink 观察按本人配置、raw ID 和操作写入 `mio_provider_model_verifications`。chat、image 和 video 根据 `credentialVersion`、`adaptationVersion`、`operation`、`profile` 判定。快照 `catalogVersion` 可为 null，同 Key 的发现刷新保留这些实测。凭据轮换或平台路由声明版本变化使旧观察变为 `unverified`，旧运行晚完成仍可在原请求中观察。语音实测还要求当前成功发现版本，刷新后重新验证。chat 验证合并文本和视觉观察，视觉使用情况以相应请求证据为准。自定义图片的运行结果以原任务记录为准，聚合目录展示该模型的声明能力与 `unverified` 状态。

### 音频操作和音色登记

语音路由使用 `classification='voice'`、`vendor='minimax'`，各操作按本人 Key 最近成功发现的精确模型 ID 准入，并遵循模型可见性、供应商启停及 `voice` 用途偏好。语音沿用 `MIO_ADMIN_ENABLED` 或 `MIO_PROVIDERS_CATALOG_WHITELIST` 对目录可见性的设置。每个操作单独读取验证状态，成功的配音观察仅更新该凭据、目录、模型和声明版本的 TTS 验证。

| 操作                | 驱动             | 路径                              |
| ------------------- | ---------------- | --------------------------------- |
| `audio.voices.list` | `minimax-voices` | `/minimax/v1/get_voice`           |
| `audio.tts`         | `minimax-tts`    | `/minimax/v1/t2a_v2`              |
| `audio.clone`       | `minimax-clone`  | `/minimax/v1/t2a_pro/voice_clone` |

语音目录路由接受空参数规格。配音与复刻规格必须声明 `speed`、`volume`、`pitch` 的 `{min,max,default}`、`formats`、`defaultFormat`、`textMaxCodePoints`、`textMaxBytes`、`sampleMaxBytes`、`sampleMinSeconds`、`sampleMaxSeconds`。路由只能收紧服务端预算。固定协议仅接受上述路径，`editPath` 与 `queryPathTemplate` 留空，`requestDefaults`、`outputSpec` 和 `capabilityMetadata` 保持空对象。[OneLink 语音协议](integrations/onelink.md#使用经验与适用条件)

通过[后台音色库](apis/admin.md#get-apiv1adminvoice-library)管理 MiniMax 官方系统音色。上游 ID 在平台唯一，上架后适用于账号当前可用的所有已启用 MiniMax TTS 路由。删除、重建或新增型号仅影响可用型号集合。发布、型号发现和必要的首页补齐按本人 OneLink 配置原地关联同 ID 的活跃系统音色，保留 `voiceRef`、收藏和历史绑定。已停用、复刻与自定义卡不接管。下架阻止新选用，既有绑定按[漫剧约定](apis/drama.md)保留。

官方试听、短样本只保存在[项目私有 COS](integrations/cos.md)。供应商库保存当前版本、对象键和校验元数据。上传时复用计算服务解码和裁切。漫剧仅按选中的本人引用和版本建立任务所需的私有资产，通过音频 outbox 交接持有。已受理任务保留原持有。

以下运维登记仅用于平台目录外的旧音色，不得通过旧登记或跨账号补录绕开下架。已关联的音色由后台管理试听。

在测试账号下确认一个上游系统音色 ID 对应精确 TTS 模型可用后，使用下面的入口预览登记，增加 `--apply` 写入。可选 `--evidence` 记录脱敏的来源，省略时保留旧值。前端展示清单可用于寻找待核实的音色。

```sh
pnpm audio:voices:import --owner-id <id> --model-ref <ref> --voice-id <id> --name <label> [--evidence <reference>]
```

登记限定为本人配置、一个上游音色和已发现的 TTS 模型。同身份重放保留 `voiceRef`、收藏和试听。换 Key 后保留目录条目和收藏，重新发现且路由仍启用时恢复相应系统音色的使用资格。复刻音色需属于本人有效凭据或已有的当前目录快照。用户刷新只读取本地音色。

有授权试听文件时，用 `pnpm audio:previews:import --stage --source-manifest <file> --source-directory <dir>` 按实测解码时长准备 MP3 和版本 2 清单。导入仅读取版本 2 清单。实测 2–5 秒的 MP3 可兼作短音色样本，较长试听保留完整文件并额外裁出约 4 秒的 MP3。用 `--owner-id <id> --model-id <exact-id>` 预览单账号计划，或用 `--all-owners --model-id <exact-id>` 匹配已配置相同模型的账号，沿已验证的登记补齐系统音色身份，核对后加 `--apply`。既有试听按原身份验证并补齐短样本。独立短样本在每个账号下登记为私有内部衍生资产。绑定中断可按同一对象重跑，有序 outbox 完成持有交接。既有就绪克隆可用 `--backfill-clones` 预览，加 `--apply` 后沿同一规则就地补齐。 [音频 API](apis/audio.md)

### 模型扩展边界

已确认的新精确 ID 可声明实际兼容的 profile，通过受控路由导入登记平台模型。声明仅接受字符串形式的已实现 profile；未知或非字符串值拒绝。运行适配层显式选择路由、codec、端点及兼容项，未知值不落入 OpenAI 默认路径。参数差异或新协议须有实际依据，在适配边界补实现、必要准入/存储约束及回归；配置不创造能力，也不重建稳定身份、账号或会话。

各协议分别保留确定性回归与真实观察，某个模型或协议通过不推导其他目标已验证；实际核验目标、未验条件与接受范围见[万联 PRD](tasks/onelink-integration/prd.md#对话验收衔接)及其成果。

## 文本消费与验证入口

selectChat 一致读取本人配置、平台目录、适配、偏好，不解密。fresh resolveChat 核对同一逻辑身份并冻结稳定模型键、raw ID、凭据/目录/声明版本及 operation/profile，再解密到请求内存。已有 requestId 先返回原回执，当前资格变化不重发；在途运行不换版本。详情见[对话规范](conversations.md)。

无会话结构化或纯文本业务通过内部 `mioPromptRuntime` 执行。业务方负责核对本人凭据和路由准入。普通对话模型通过 `selectChat` / `resolveChat` 核对上架资格并取得快照，视觉理解通过 `snapshotSceneChat` 取得按优先级排列的冻结快照。内联图片仅保存在单次调用的内存中，派发前按模型声明校验图片格式、数量、总 Base64 字节、单张像素和单张编码字节，超限时整次拒绝。底座沿用传入的快照和 owner，不重查凭据。观察回调由业务方持久化，验证证据身份由业务请求显式提供（如 `taskId:requestId`），复用现有 `recordVerification({userId}, snapshot, evidence)` 与版本元组。目录发现、声明、静态协议替身通过都不构成真实模型验证。[DSH 无会话接入](integrations/dsh.md#无会话提示词执行)

[HTTP/加密测试](../tests/providers/providers.test.ts)、[刷新测试](../tests/providers/providers-refresh.test.ts)、[迁移测试](../tests/providers/providers-migration.test.ts)、[打包 Profile](../tests/providers/providers-profile.test.ts)与[目录参考测试](../tests/providers/providers-catalog.test.ts)各自提供实际观察。普通检查使用隔离 PG 和协议替身，不读取私有 Key 或自动调用供应商；宿主 provider 配置由[测试 setup](../tests/providers-setup.ts)隔离。

显式 live 入口 `node tests/providers/providers-live.ts <authorized-private-key-file>` 经隔离账号、公开 HTTP、正式 Profile 保存本人 Key、发现目录、部署声明测试默认，并重启再发现；只输出受控元数据。真实目录成功不等于聊天、全部模型、媒体或生产验收。源异常、代理配置、原响应和 Key 不打印。

无会话结构化验证另用 `MIO_RUN_LIVE_PROMPT=yes node tests/prompts/prompts-live.ts <existing-owner-id> <new-evidence-file>`（例如将原件写入 `.runtime/prompt-live.jsonl`）。只有开关精确为 `yes` 才读取开发配置和本人已加密凭据；普通 `pnpm test` / `pnpm check` 保持离线。入口从常驻 `mio_dev` 通过 `selectChat` / `resolveChat` 读取该 owner 现有的启用 chat 默认，不创建或登录账号、不发现目录、不改写凭据或路由、不迁移。开发库未就绪，或缺配置、可用凭据、默认路由时，输出脱敏前置原因及 0 次上游 POST。

该探针复用正式 runner/caller，省略 `reasoningEffort`，将请求输出预算限制为路由上限内的 128 tokens（支持推理的路由为 1024），首轮 `stop` 后由 Spec 故意触发唯一一次修复。Node `fetch` 和 SDK `undici` 共用的 dispatcher 在实际 dispatch 前计数，本次运行最多放行 2 次上游 POST；未知传输结果、截断或观测写入失败均不重发。`ready.route.maxOutputTokens` 记录冻结的路由能力，`ready.probeOutputBudget` 记录交给 SDK 的单次探针上限。新证据文件排他创建并逐条持久化，只保留受控路由元数据、探针上限、终态、token/`reasoningTokens` 和 POST 计数，不保存 Key、签名、原始提示词或响应。成功观测沿现有供应商验证记录保留；入口不启动 Agent、Session、DSH 会话 JSONL 持久化或工具。已尝试出站后沿原件核对，不能为补证盲目另开探针；脚本成功也不代表独立审查、人类接受或生产就绪。

## 注销关闭栅栏

T0 后主服务立即关闭旧 userId 并清空可复用凭据；音频 admission／输出快照、记录、用户模型偏好、成员与音色配置按批补清。provider 域在本库事务内复核持久关闭栅栏，旧异步执行不能恢复配置或发布音频／创作消息。音频精确输出键须先交媒体域共享 GC 再删除本库定位；跨库没有共享事务或 FK。公网托管音色／素材不因此自动远端删除，遵循原独立授权。新 userId 不继承旧凭据。总完成口径见[永久注销](auth.md#永久注销与清理)。
