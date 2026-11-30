# 用户资产 HTTP 契约

[API 导航](index.md)；存储与清理约束见 [COS 集成](../integrations/cos.md)。只在认证和完整资产配置启用后注册。

资产服务启动前须依次执行 `pnpm assets:migrate --apply` 和 `pnpm asset-library:migrate --apply`；启动只读检查扩展表，不自动迁移。

统一资产库的历史、个人库、下载与引用登记只将 `ready` 且原件对象键非空的记录视为可用；旧数据为空键时不签发地址、不新建引用或输出，回填报告记为无效原件。既有逻辑记录和持有不会因该检查被删除，需单独对账修复。

通用资产完成接口保留原有 1 GiB 准入。`mio_asset_upload_policies` 持久标记个人库专用上传，调用通用 `POST /api/v1/assets/{id}/complete` 返回 409 `ASSET_UPLOAD_SCOPE_REQUIRED`，必须走个人库确认校验及文件登记；即使关闭个人库 HTTP 开关也不放行绕过。个人库已完成原件仍可按既有读取/解析授权使用。

新受理的视频生成任务在同一事务按输入位置持有原资产；结果未知、查询超限和可恢复的物化失败继续持有，确认成功、拒绝或确定失败后释放。既有在途视频任务及其他消费方仍须回填对账，在完成全量引用保护之前不开放资产删除或物理清理。

新受理的图片生成与编辑任务同事务核验并按参考图和蒙版位置持有输入；未知结果、可恢复的查询或物化状态继续持有，确认完成或不可恢复的拒绝、失败后释放。相同资产同时用作参考图和蒙版时分别持有。旧在途任务仍须回填与对账。

存量图片与视频生成任务可运行 `pnpm generation-references:backfill` 预览，显式添加 `--apply` 后逐任务持锁回填有效引用。报告包含无效快照、缺失、冲突和陈旧引用数量；冲突和陈旧引用不自动修改，执行后应再次预览并处理异常。报告是扫描期间的观察值，不是全库一致性快照，也不代表其他消费方已完成对账。

图片、视频及音频工具的提交、查询、音频克隆及视频恢复会将可展示输出保存为会话结果卡片。返回成功工具结果前，服务按本人会话、轮次、工具调用 ID 及输出声明顺序在同一资产事务持有全部非空原件 ID；重复原件保留独立位置，视频未物化的空 ID 与音频尚无输出的排队卡片不建立持有。任一原件越权、非 ready 或绑定失败时不返回成功卡片，工具沿既有脱敏错误路径返回；已经完成的生成任务不因此重提。持有先于会话原生持久化，后续日志提交失败、取消、投递失败或结果未知均保留已确认的保守引用，不自动释放。此处复用旧 `conversation-image` 消费类型和 `input:i` 位置，调用摘要区分 `tool:result:<callId>` 与 `tool:inspect:<callId>`；名称不限制受保护原件的媒体类型，也不新增通用 resolve 授权、历史或个人库条目。音频沿现有严格公开卡片解析器先验证再建立会话独立持有，使用服务端本轮可信身份；持有失败不发布成功卡片，也不把工具重试当作新的音频生成请求。音频任务的既有输出引用与每处会话卡片引用各自独立。

启用资产服务的对话图片消息在写入会话库前，先在资产库为每个输入位置登记持有；资产库登记失败时不受理消息。`inspect_image_asset` 工具在返回图片前按工具调用位置登记持有，登记失败则不返回图片。分叉对话在写入子会话前，按已确认历史前缀中的图片消息块和图片/视频/音频结果卡片为子会话登记持有；登记失败时保留可重试的分叉。会话库和资产库不是同一事务，接收失败或进程中断可能留下保守持有，不能仅凭请求失败就解除；存量会话及这些未确认持有仍需对账，完成全部保护前不开放删除或物理清理。

存量对话可在显式配置 `MIO_ASSETS_DATABASE_URL`、`MIO_CONVERSATIONS_DATABASE_URL` 和 `DSH_HOME` 后运行 `pnpm conversation-references:backfill` 预览，添加 `--apply` 回填。工具复用在线白名单卡片解析器，提取成功工具结果中的图片/视频/音频原件；同事件先按图片消息块顺序、再按卡片输出声明顺序分配位置，保留重复和部分成功输出，不从文本、URL 或未知元数据猜测资产。已识别的媒体卡片无法完整解析时记为 `MEDIA_IDENTITY_UNREADABLE`，不能静默当作零资产；报告既有 `image_events`/`inputs` 计数也包括这些媒体卡片。工具只用官方 `read` 接口读取普通和压缩会话，不取得写所有权、不迁移或伪造日志。SQL 每批100条，诊断最多100个稳定对话 UUID/事件位置并给出省略数量；日志仍按单会话完整读取，内存随最大会话增长，不作常数内存承诺。报告不包含正文、附件标识、会话文件路径、对象键或异常原文。

缺失、格式不受支持、损坏或无法识别图片身份分别给出稳定原因；出现不可读会话、非法原件或引用冲突时，输出 `status=incomplete` 并退出2，不能把零图片计数或已补完可读部分当作完整覆盖。数据库、初始化或清理失败退出1，报告失败 `phase` 和脱敏 `errorCode`；SIGINT/SIGTERM 停止后续位置，并传递给会话读取，记录 `signal`。预览资产事务强制只读；apply 以单事件的全部已识别位置为事务；非法或冲突位置不改写，同事件其他已验证位置可补齐，但报告仍为 incomplete。执行或 SQL 失败时回滚该事件的全部新增引用，只有收到成功提交回执才增加 `bound`，之后失败不清除已确认的过去提交，未知部分可幂等重扫。没有这些缺口时退出0与 `status=observed` 仍只是扫描观察；报告缺失或进程被强制终止时为未知。工具不删除旧持有，也不判断跨库中断产生的孤儿引用，源日志异常须核对原始存储，不能通过跳过或新建空会话消除。

音频克隆在任务受理前，按账号、请求及输入摘要为冻结样本登记持有；同一请求重试复用持有，独立克隆请求分别持有。音频成品（包括不进入生成历史的克隆试听）在原件登记的同一资产库事务中建立按任务位置的持久输出引用，再提交音频库作品记录和音色绑定。受控试听迁移按真实 `voiceRef` 建立独立预览引用，共享同一原件的多个音色各自持有；重跑会核验并补齐既有绑定的引用。持有提交失败不受理任务或发布半件。两库中断及受理竞争可能留下保守持有，不因请求失败、取消或终态自动解除；存量音频与孤立持有仍须对账。音频任务/试听引用只保护原件，不直接授予通用选材权限。

音频存量可运行 `pnpm audio-references:backfill` 只读预览，必须显式配置 `MIO_ASSETS_DATABASE_URL` 与 `MIO_PROVIDERS_DATABASE_URL`，不读取供应商 Key 或主密钥、不访问 COS。`--apply` 逐来源持锁，仅补齐本人 ready 原件的缺失引用；样本还须匹配冻结快照，输出须匹配任务原件与 ETag，音色按真实预览绑定及配置 owner 核对。未发布的预留输出不当作丢失原件；已失败/取消的样本与隐藏音色预览仍保守核对。冲突、非法快照、缺失/越权原件及未匹配的旧持有只报告，不改写、不释放。分页批量为 100，报告保留至多 100 条诊断位置 ID，并给出省略数量；不输出 COS key、正文或凭据。`status=observed` 是扫描期间的观察，跨库逐行扫描不是全库一致性快照，成功退出不等于完成引用覆盖；已处理的数据库失败或 SIGINT/SIGTERM 返回非零和 `status=incomplete`，附失败 `phase`、脱敏 SQLSTATE `errorCode` 及可空 `signal`；信号到达后停止后续位置，等待有界在途查询结束并回滚当前未提交位置。已提交的位置保留，可幂等重跑。强制杀进程或未取得报告时结论为未知，不能按零计数或成功处理。

资料头像在认证更新前，由资产库事务校验本人 ready 图片原件并提交 `profile-avatar` 引用，`resource_id` 为用户 ID、`position_key` 为资产 ID。重复设置幂等，不同头像分别保守持有；更换、清空、禁用和认证提交失败或未知均不自动释放。头像持有不创建历史或个人库条目，也不授予通用 resolve 选材权限；现行 HTTP 状态见[认证资料契约](auth.md#patch-apiv1meprofile)。

存量头像可显式配置 `MIO_AUTH_DATABASE_URL` 与 `MIO_ASSETS_DATABASE_URL` 后执行 `pnpm avatar-references:backfill`。默认预览在两库强制使用只读事务；`--apply` 仅向资产库补本人 ready、存在原件键的 JPEG/PNG/WebP 持有，逐用户短事务 `FOR SHARE` 重读当前头像并保持源行锁直到资产持有提交，不修改认证资料、迁移结构或访问 COS。禁用账号的头像同样纳入；按文本用户 ID 和引用 UUID 各分页100条，诊断至多100条且位置标识截至128字符，非法头像原文、对象键、SQL异常正文与凭据不输出。

报告 `scanned` 为遍历的用户数，`current` 为实际核对的非空头像数；`missing` 为观察时缺少精确持有的合法 UUID 位置（可能仍有非法原件），`bound` 为本轮原缺失且取得持有成功提交回执的位置数，并非 INSERT 数；`covered` 为核验有效且已有精确持有或本轮持有成功的位置数。`invalid`、`conflict` 和 `invalid_reference` 分别表示无效原件/标识、位置冲突和畸形持有身份；均只报告，不改写旧值。`retained_noncurrent` 为源账号已不存在、已清空或更换后的保守持有，保留且不将它单独视为覆盖失败。扫描不是全库一致性快照；`status=observed` 只表示本轮未观察到当前头像缺口，不能证明其他消费者已覆盖。存在未覆盖当前头像、畸形持有、数据库故障或中断时输出 `status=incomplete` 并退出2，附失败 `phase`、脱敏 SQLSTATE `errorCode` 和 `signal`；SIGINT/SIGTERM 后不开始下一个位置，等待有界在途查询结束。已成功提交的持有保留，可幂等重扫；未取得报告或被强制终止的部分为未知。

自动 `ordinary` 派生意图在通用视频原件或个人库 MP4 上传确认的同一事务中建立 `asset-derivative-intent` 持有（`resource_id=assetId,position_key=ordinary`），配额等待或受理结果未知时保留。关联任务时锁定并核对真实 owner、请求 ID、操作、配置和完整输入原件快照；活动任务接管 `media-task/input:0` 持有与释放该意图持有同事务完成，已终结任务关联时也只释放精确意图位置。明确拒绝且没有匹配任务时，拒绝状态与该位置释放同事务提交；失败回滚、身份不符或不确定时保持已提交持有，其他消费者不受影响。

成功的 `video.derivatives` 将全部已登记附属文件（预览、封面、HLS 清单与分片）及 `mio_library_media_dependencies` 的原件→产物依赖同事务提交。依赖按 owner、任务和文件名定位，核验双方原件身份与产物元数据，重复相同绑定幂等，冲突不覆盖。它表示原件有效存活时须保留这些附属对象，不构成让来源元数据永久存活的根持有，不新增历史、个人文件或通用 resolve 授权。后续 GC 还须独立核对派生资产自身的业务持有，不能仅凭父原件归零级联删除；当前不执行原件或派生物物理清理。普通显式编辑结果仍由真实上层保存链路接入历史及业务引用，尚未接入的项目实体不由任务溯源代替。

存量可运行 `pnpm media-dependencies:backfill`，须显式配置 `MIO_ASSETS_DATABASE_URL` 并先完成资产、计算和资产扩展迁移。默认所有查询使用 `READ ONLY`；`--apply` 按真实意图或成功 `video.derivatives` 任务逐位置加锁重读，仅补待受理意图持有和附属依赖，不迁移、不改任务/原件、不访问 COS。遍历每页100条，单任务最多4096个文件；复用命令/manifest 契约验证原件快照、同 attempt 对象身份、必需文件及分片连续性，再核对双方 owner、ready 状态和全部元数据。完整已覆盖任务重跑不更新依赖行；已有相同依赖只读核对，冲突不覆盖。

报告分别列出 `pending_intents`、`derivative_jobs`、`files`、`missing_reference`、`missing_dependency`、`bound_refs`、`bound_deps`、`covered_refs`、`covered_deps`。缺失数为观测值，bound 仅在取得事务成功提交回执后累计，不等同 INSERT 数。非法原件、文件或冲突，以及反向扫描发现的未知、陈旧或不匹配持有/依赖均保留并报告；有任一缺口、异常或 SIGINT/SIGTERM 时返回 `status=incomplete`、退出2，并附失败 `phase`、脱敏 SQLSTATE `errorCode` 和 `signal`。诊断最多100个数据库 UUID/固定原因码，不输出对象键或异常正文。中断后不开始下一位置，已确认提交保留，可显式幂等重扫；未取得报告或提交回执未知的部分不当作已完成。成功 `status=observed` 仅为扫描期间观察，不是全库一致快照、对象内容验证或其他消费者完整覆盖证明。

### 原件引用只读审计

显式配置 `MIO_ASSETS_DATABASE_URL` 后运行 `pnpm asset-references:audit`，扫描该库全部 ready 原件；可重复传 `--asset-id <小写UUIDv4>` 限定至多100个原件，重复ID去重，不存在或未ready的请求ID列入 `missingRequestedIds`。不接受 `--apply`，不迁移、不修复或释放引用、不访问 COS，不改写认证、供应商和媒体数据。此工具只为 U1 引用对账及后续 U3 干跑提供观察，不是物理删除入口。

工具在同一个 `REPEATABLE READ READ ONLY` 快照内读取真实活动历史、未删除个人文件、活动节点的全部保留画布结果（包含归档作品）、未删除认证素材、未到期开放历史回收批次，以及图片/视频/计算/通用媒体/未受理画布图片/自动派生意图的冻结输入位置。按真实 consumer/resource/position 与持有表核对；图片参考与蒙版分别计数，重复输入保留原序号，未知、部分成功、可恢复物化失败以及未确认上游失败的视频查询错误保守纳入；旧任务若此前释放了引用，审计会报告缺失。只观察身份与位置，不代替相应域对完整冻结原件元数据、任务交接、跨库提交及原始日志的核验。

个人回收表存在时，还保守观察未到期开放批次中冻结文件原件及其当前文件原件，并观察文件根当前原件；不一致时两者均纳入。该来源不证明冻结成员完整性、归属或持有有效，个人目录回收权威核对仍未完成；缺表时明确报告未观察。

`sourceIssues` 同时计数所有开放或清空中的个人批次（包括已过期但尚未终结的开放批次）根成员缺失、文件或目录快照与实际行不一致、跨批次重复成员，以及冻结文件缺少精确 `personal-library-item` 持有的位置。最后一项只是当前持有观察，不单独裁定未来回收持有协议；这些诊断不能证明不存在遗漏的子树成员，也不能授权恢复或删除。个人回收表结构部分存在但无法完成这些查询时扫描失败。

历史回收诊断覆盖全部 `open` 与 `emptying` 批次（含等待到期终结的逾期批次）：`history-recycle-member-mismatch` 计数根或冻结成员的归属、删除时间不一致；`history-recycle-output-mismatch` 计数成员输出的归属或原件身份不一致；`history-recycle-overlapping-members` 计数同时属于多个未终结批次的历史条目。根与同批显式成员去重，兼容只有根记录的历史批次；已恢复及已终结批次不参与。这些计数也由 `--dependencies` 返回，仅作恢复及终结故障定位，保留原记录、不授予删除资格；恢复遇到与其他开放或清空中批次重叠的成员时，整笔事务返回 `RECYCLE_CONFLICT`。

个人冻结树形态检查还会报告根位置不匹配、文件批次包含额外成员、目录成员的父目录或深度不连贯，以及文件不在批次冻结目录内；空文件夹允许。对开放或清空中的文件夹批次，额外从当前已删除根目录沿父子关系重建与批次删除时间完全一致的目录树；对未到期开放或清空中批次保守观察树内同时间删除的文件原件，对所有开放或清空中批次（含已过期开放批次）通过 `personal-recycle-missing-tree-members` 计数未写入快照的目录与文件，`personal-recycle-active-descendants` 计数重建树下异常仍活动的直接子项。先前单独删除且时间不同的子项不属于重建树；时间碰撞或历史行丢失等情况仍可能造成误报或遗漏，不能据此证明成员完整或放行 GC。

stdout 为 JSONL：每个 `type=assets` 批次最多100项，按assetId排序；结尾 `type=summary`。数据库游标保持同一快照，不因下批读取重新扫描来源JSON。每项给出七类 `holds` 十进制字符串、逐来源观察数与缺失/冲突/owner不符数、全部已存引用数、未知消费类型数、未匹配真实来源的引用数、持有owner错误数和附属依赖边数。直接业务位置与已存引用可重叠，数字是保守观察次数，不能相加当作独立对象数量。个人文件按未删除叶条目保守保留，不以隐藏祖先推断可清理；依赖边不是根持有，不在此推断级联清理资格。报告不输出对象键、名称、正文、凭据或异常原文。

`observedSources` 与 `unobservedSources` 明确记录实际可读表和未核对范围；来源表缺失不会伪装成完整覆盖，结构不兼容或查询失败返回失败。无法归到原件的畸形任务JSON通过全局 `sourceIssues` 计数保留，不静默当作零输入。认证头像、供应商音频、原生对话日志、未启用或缺表的漫剧域及个人文件/目录回收批次仍须独立对账；漫剧表齐备时观察真实项目业务位置与精确持有；已有跨库、陈旧和未知引用保持原样。`status=complete`/退出0只表示本次指定原件扫描完成，绝不代表引用覆盖或GC干跑验收完成；缺口仍保留在报告中。所有条目和摘要固定 `deletionEligible=false`，摘要固定 `gcEnabled=false`，观察到零持有也不改变门禁。

连接5秒、语句10秒、查询12秒、事务空闲10秒；输出按stdout背压顺序推进，内存以100项结果页和固定来源计数为界，数据库聚合/排序随来源行数增长。SIGINT/SIGTERM 停止下一批并等待有界在途SQL结束，回滚读事务并关闭本工具连接池；失败/中断退出非零，`status=failed/interrupted`、固定脱敏 `errorCode` 和 `poolClosed` 记录结论。已输出但没有成功摘要的部分是未完成观察，不能据此清理媒体。它不持有写锁、不阻止并发业务提交；快照之后的引用变化仍须由未来正式GC认领协议重新核验。

### 跨库引用只读审计

`pnpm asset-references:audit --external` 显式启用跨库模式，仍必须配置 `MIO_ASSETS_DATABASE_URL`，并至少显式配置 `MIO_AUTH_DATABASE_URL`、`MIO_PROVIDERS_DATABASE_URL` 之一。只读取这些数据库 URL，不读取或解密供应商 Key、主密钥、登录密码，不访问 COS 或供应商。此模式不能与 `--asset-id` 或 `--apply` 混用；原默认模式保持资产库扫描，不自动读取外部域。

认证域检查所有非空头像，包括禁用用户；按真实用户、原件 ID 和精确头像位置核对本人 ready 图片。供应商域检查全部音频任务的授权克隆样本、已发布原件和全部非空音色试听（不按 present、enabled 或目录可见性过滤）。克隆样本复用音频回填的严格解析器，核对原件键、长度、文件名、MIME 与冻结 ETag，保留允许资产 ETag 为空的既有克隆语义。音频输出核对登记原件与任务键/非空 ETag，以及关联作品记录的 owner/asset 一致；非 ready 且无作品记录的预留输出若尚无资产，标记 reserved，不冒充丢失文件。已物化但尚未提交作品记录的输出仍检查精确持有。

按四种真实 consumer/resource/position 双向检查，反向保留已更换或清空的头像、缺少来源、畸形身份和跨库中断留下的保守持有。克隆引用必须使用精确规范化的原请求 ID/摘要组合；反向匹配只证明来源位置身份，不证明完整媒体内容。有效位置标识以 kind/owner/resource/position 的 SHA-256 输出，非法来源及反向引用使用各自独立域的稳定行身份摘要；不输出账号、名称、正文、原件键、URL 或异常原文。

JSONL 页为 `type=external-positions`，每页至多100项，含各库独立 `snapshots`、source/sourceKey、assetId（非法身份为null）、固定 issues、reserved 和始终为真的 retained、始终为假的 deletionEligible。结尾 summary 给出完成状态、位置/反向引用/问题/预留输出计数、未核对域、poolsClosed；四项计数均只累计输出回调成功返回的页，失败回调的部分输出不构成完整观察。摘要固定 `crossDatabaseAtomic=false`、`gcEnabled=false`、`deletionEligible=false`。每库各自强制 READ ONLY/REPEATABLE READ，不存在跨库共同采样时刻；并发跨库提交可使观测不一致，完整扫描也不能授权释放、修复或物理删除。未配置的外部域明确列为 unobserved；原生对话日志、漫剧及个人目录回收仍不在此模式内。

来源按100行游标读取、原件与持有以批次集合比较；反向引用每个位置按原权威主键查询，数据库往返随反向引用数线性增长，没有全量内存缓存。单库最多1连接，连接5秒、语句10秒、查询12秒；跨库扫描期间其他只读事务会保持快照，故不使用事务空闲10秒自动终止，以显式中断和有界在途查询收敛。失败、中断或输出回调失败清理全部池，退出非零；独立 CLI 只有在审计清理返回后才结束阻塞的输出，缺失成功摘要或强制中断时按未完成观察处理，不以部分行判断覆盖。

### 派生依赖闭包只读观察

`pnpm asset-references:audit --dependencies` 仅要求显式资产库 URL；不能与 `--external`、`--asset-id` 或 `--apply` 混用。工具只观察已存依赖的结构和可达性，不访问外部库、COS 或供应商，不迁移、补边、释放引用或作出 GC 资格判断。

根持有复用上述真实来源查询：活动历史、个人条目、保留画布结果、认证素材、未到期现有历史回收批次及任务冻结输入；另外将全部已存持有保守纳入，包括陈旧或未知 kind。来源 owner 错误仍保守留作根并单独诊断，不以异常引用自动释放原件。溯源输出、摘要记录及依赖边本身不成为根。沿 `source_asset_id -> asset_id` 的有效存储边递归传播观察到的保护；共享子项只输出一次，未被根触达的环不会制造根，环也不会使递归无限展开。子项单独被持有不会沿反方向保护父项。

结构有效的边要求两个端点同属边 owner、均 ready 且有非空原件键，子项为 derived，且不自指；异常边计入两端的 incident 诊断与全局异常边数，不参与有效路径传播。此检查不证明边与原媒体任务冻结清单一致，摘要固定 `dependencyAuthorityVerified=false` 并将媒体来源权威列为未核对；精确来源另沿媒体依赖回填的只读对账核验。缺少的外部 auth/audio、原生对话、漫剧、个人目录回收及可选来源明确列入 unobserved。畸形任务 JSON/状态沿现有 sourceIssues 规则报告，缺少任一核心资产/持有/依赖表或结构不兼容返回失败。

JSONL 页为 `type=dependency-assets`，每页最多100个按 assetId 排序的 ready 资产，包含同一 snapshotAt、directPositions、storedReferences、invalidRootOwners、incomingDependencies、outgoingDependencies、invalidDependencies 的十进制字符串、protectedByObservedRoots 及始终为假的 deletionEligible。protectedByObservedRoots 只表示当前观察根经结构有效存储边可达，false 不授权删除。无账号、键、名称、正文或凭据输出。摘要包含成功输出的资产/页/保护资产计数、整快照依赖边/异常边/未确认根位置数（缺资产、非 ready 或缺原件键）、sourceIssues、覆盖缺口、poolClosed 和固定的 gcEnabled=false/deletionEligible=false；输出页失败不累计该页。空 ready 集仍报告整图异常统计。

全程单连接、同一 READ ONLY/REPEATABLE READ 快照，数据库递归 UNION 按唯一资产 ID 收敛，应用只保留100行页。数据库工作表、来源投影、递归轮次和排序随图规模与深度增长，不宣称固定数据库成本或生产吞吐；没有静默截断节点/边或额外容量上限。连接5秒、语句10秒、查询12秒、事务空闲10秒；查询超时、信号和输出回调失败均保持未完成结论并释放连接。此工具是未来 U3 对账前置观察，不替代全量消费方核对、真实媒体来源验证、GC 认领协议、COS 最小权限或首次干跑人工放行。

### 原媒体任务与派生文件元数据只读核对

`pnpm asset-references:audit --media-dependencies` 是独立只读模式，仅要求显式资产库 URL，禁止混用 `--apply`、`--external`、`--dependencies` 或 `--asset-id`。它在单个 READ ONLY/REPEATABLE READ 快照内核对自动派生意图、成功的 video.derivatives 任务完整文件清单，以及已存意图引用与派生边；要求资产、持有、依赖、意图、媒体任务与文件六张表存在，缺表或查询失败不得当作空库。没有迁移、补持有/边、释放、COS、供应商或原生日志访问。

样本与文件校验复用媒体依赖回填的原解析函数：原命令身份与参数必须可按现行媒体契约解析；完整清单必须通过 preview/poster/master、相应 profile 的 sub 清单及连续分片规则，ordinary/canvas 和可选480层沿既有规则处理，仍受媒体契约既有4096文件上限约束。取4097条用于识别超限并报告，绝不截断后冒充成功。源原件沿既有 ready/owner/video/键/大小与 ETag 兼容规则核对（`mio/raw` 源原件不强制资产 ETag 等于旧冻结 ETag）；子文件逐项匹配登记 assetId 的 ready/owner/derived/对象键/大小/ETag/文件名/MIME。SHA 字段只经过契约格式校验，不代表实测摘要或播放清单内容核验；摘要固定 `metadataOnly=true`。

前向待交接意图必须有本人合法视频与精确 ordinary 意图持有；成功派生任务每项文件必须在 owner/job/name 位置有匹配 source/asset 的依赖。每个任务输出一条 job 头，标明源快照或清单问题；源与完整清单合法时，另逐文件输出缺失、冲突或登记元数据异常。反向遍历所有意图持有和派生边，保留并报告畸形、未知、owner 不符、非当前来源、文件身份及冻结源不匹配；反向单位置匹配不证明整个包完整，前向包问题单独保留。任何观察均不修改关系，也不把溯源转换成新根持有。

JSONL 页 `type=media-dependency-positions` 最多100项，含同一 snapshotAt；每项 source 为 intent/job/file/reference/dependency，sourceKey 为稳定身份 SHA-256，sourceAssetId/assetId 为已知 ID 或 null，issues 为固定诊断代码，retained=true、deletionEligible=false。不输出账号、文件名、对象键、正文、凭据或原异常。结尾 summary 记录阶段与状态、成功输出的位置总数、五类 sourceCounts、问题数与 poolClosed，固定 gcEnabled=false/deletionEligible=false；所有计数均在输出回调成功返回后累计。缺少成功摘要、失败/中断或回调部分输出均是未完成观察；complete 仅表示本次遍历结束，不代表零问题或全消费方覆盖。

来源游标每批100行；每个完整包按既有上限最多读取4097文件及其原件登记映射，反向边通过窄字段联查按100行读取，无全程来源缓存。内存字节仍随最大存储快照、包清单与投影增长；无生产吞吐或固定字节内存保证。连接5秒、语句10秒、查询12秒、事务空闲10秒；信号、回调失败和数据库错误回滚并关闭连接；CLI 的信号中断保留 MEDIA_DEPENDENCY_AUDIT_INTERRUPTED，共享输出管道故障仍使用 REFERENCE_AUDIT_OUTPUT_FAILED。回填的显式 apply 行为保持原样，普通测试不读取业务配置。此模式不读取 COS 字节或播放清单正文，外部 auth/audio、原生会话、漫剧及个人目录回收仍须各自核对；本模式与结构闭包模式是独立快照，不能拼成同一采样时刻或用于绕过未来 GC 事务认领与人工干跑门槛。

### 历史回收批次列表与恢复

资产服务接入已有历史回收批次及已迁移的个人文件/目录冻结批次的统一读取和恢复，使用原认证与资产库，不新增开关。历史与个人批次的逻辑删除写入现已实现，默认保持关闭，受下述能力接口和独立删除开关控制；恢复本身无需开启删除。彻底删除、清空、到期后台收敛和物理 GC 仍未实现，不表示完整 U3 就绪。

升级前先保留可读的数据库备份，再显式执行 `pnpm asset-library:migrate --apply`。迁移保留已有 open 批次和成员，增加 restored 状态及 restored_at、独立恢复幂等回执和本人分页索引；重复迁移不把 restored 改回 open，不重置30天。启动仅检查，不自动迁移；旧部署缺扩展结构时拒绝启动资产库链路。

`GET /api/v1/recycle-bin`：本人登录会话，GET 可不带 Origin，若提供必须精确允许；查询仅单个 limit（默认20、1–100）和 cursor。按 deleted_at/id 倒序统一返回本人 open 历史、个人文件和顶层目录批次，字段 `{items,nextCursor,asOf}`；每项 `{batchId,kind:'history',historyId,name,mediaType,sourceSnapshot,deletedAt,expiresAt,remainingDays,memberCount}`。sourceSnapshot 仅允许公开来源展示名称及 sourceDeleted，不输出对象键、地址、提示词或账号。memberCount 为批次根头与已冻结成员的并集数；没有明细的旧历史批次仍含根历史。个人项为 `{batchId,kind:'file'|'folder',libraryItemId|folderId,name,originalParentId,deletedAt,expiresAt,remainingDays,memberCount}`，名称来自冻结根，memberCount 为该批冻结目录和文件总数，不展开子项，不返回原件键；缺冻结根时整页失败。30天使用原数据库时间，remainingDays 以同一次数据库时钟采样的完整精度计算，向上取整并最低0；asOf 以毫秒精度展示该采样，边界处不能用展示值重新计算剩余天数。尚未后台收敛的到期 open 项可显示0，不能因此恢复。游标签名绑定本人及回收列表域，通过持久批次锚在 PostgreSQL 完整时间精度分页，恢复后的锚仍可续页；不使用 JS 毫秒截断作排序键。

历史恢复发现待恢复成员同时属于多个开放历史批次时返回 `RECYCLE_CONFLICT`，整次请求回滚；即使另一批次未在请求中也不恢复该成员。批次显式列出自身根历史不视为跨批次重叠。

`POST /api/v1/recycle-bin/restores`：本人会话、明确允许的 Origin、application/json，禁止查询参数；正文严格 `{requestId,batchIds}`，requestId 及非空不重复 batchIds 均为小写 UUIDv4。共享严格 UTF-8 JSON 读取最多32768字节/10秒，历史不增加额外批次数容量上限；单次个人冻结目录和文件合计最多1000，超限409 RECYCLE_MEMBER_LIMIT_EXCEEDED，客户端可拆分为独立原子请求。正文读取前后复核同一用户及会话，撤销或切换则401且不写入。OPTIONS 仅允许精确 Origin，返回相应 GET/POST 与 Content-Type 许可。

恢复按请求整体事务提交。先设置5秒锁等待和10秒语句上限，再取得与个人库一致的 owner 锁；对本次历史和个人的原件合并去重排序持锁，再锁输出、历史及其批次；个人随后按稳定 ID 锁当前目录、文件、批次/冻结成员和精确个人持有，复核冻结成员及归属。所有个人树写入须共用 owner 锁；不能绕过该协议直接修改冻结身份。只有本人 open、未到期、历史 deleted_at 与批次相符、原输出/原件身份一致、原件 ready 且有非空键、无永久历史墓碑时恢复；到期在锁等待结束后以数据库 clock_timestamp 再判，不能用早先事务时间绕过30天。批次根头和冻结成员全部恢复，异常项不静默跳过，任一失败全部回滚；不能从恢复删除墓碑、复活其他批次成员或覆盖当前作品选择。

成功200 `{items:[{batchId,kind:'history',historyIds,restoredAt}]}`，按请求批次顺序，historyIds 批内排序。仅将原历史 deleted_at 清空并 revision+1、原批次改 restored 并保存独立回执；原 historyId/outputId/completedAt（含null）/sequence/sourceSnapshot、原删除/到期时刻、冻结明细、所有资产及业务/会话/任务引用保持。恢复的历史按原时间重新进入全局与相应上下文，不置顶、不改业务。相同本人 requestId 和同序 batchIds 重试返回冻结回执，即使后来过期；异输入409 REQUEST_CONFLICT，不同请求再次恢复已恢复批次409 RECYCLE_CONFLICT。

不存在与他人批次统一404 RECYCLE_NOT_FOUND；到期409 RECYCLE_EXPIRED；冻结成员、删除时间、输出或墓碑冲突409 RECYCLE_CONFLICT；登记原件缺失/越权/非ready/缺键409 RECYCLE_SOURCE_UNAVAILABLE；输入/查询/游标400 BODY_INVALID/QUERY_INVALID/CURSOR_INVALID；未知数据库或锁超时503 RECYCLE_UNAVAILABLE。全部错误脱敏，不发起 COS 请求。恢复不创建输出、历史副本或新个人文件，不改引用关系；将来 purge/expiry/GC 仍须遵守同一锁序及独立认领协议，当前本片不实现这些写入。

个人恢复要求批次根、冻结父子深度和名称、当前行的原父/名称/原件/删除时刻完全一致，所有冻结文件仍有本人 `personal-library-item / resourceId=libraryItemId / source` 精确持有。空目录允许；文件批次仅能有根文件；目录批次必须连接至唯一根。锁后逐层身份约束加当前直接子项反查，拒绝相同删除时刻却完全遗漏于冻结表的成员及意外活动子项；更早独立删除的子项不恢复。跨任意 open 个人批次重叠（包括未选择批次及已到期未收敛批次）整次409 RECYCLE_CONFLICT。冻结身份、结构、名称或持有异常同码拒绝，原件缺失/越权/非ready/空键仍为 RECYCLE_SOURCE_UNAVAILABLE，不凭残缺快照猜测或重建持有。

个人恢复按请求顺序计算落点，优先原父完整活动路径，失效则回我的资产根；不自动恢复原父。目录按已有副本命名规则追加“ 副本”/“ 副本 2”，UTF-8 最多255字节，不覆盖合并；文件允许同名。调整整棵冻结目录深度，任一目录超过10层则整次409 RECYCLE_DEPTH_EXCEEDED。逐项个人回执为 `{batchId,kind,libraryItemId|folderId,actualParentId,actualPath,actualName,renamed,fallbackToRoot,restoredAt}`；actualPath 是落点目录名称数组，目录项含自身，文件项为父路径，根文件为 `[]`。同次请求若先恢复父批次，后项可回该父；反序则先项回根。个人当前行清除 deleted_at，revision+1 并更新 updated_at，批次改restored；原逻辑ID、冻结明细、删除/到期时刻和个人持有保留。历史及个人同请求共用原幂等回执表，旧纯历史回执仍优先原样重放。

个人恢复的打包 Profile 回归使用真实 Cookie 会话，覆盖完整服务进程正常停止/重启、退出后重新登录、已提交回执经 SIGKILL 后重放，以及最终回执 INSERT 前进程终止后整次回滚并沿原 requestId 重试。该测试仅在专用回归库的随机 schema 中构造冻结批次，使用合成原件元数据，不读写 COS；不能据此认定生产冻结写入、开发库迁移、真实原件下载或前端联合验收完成。

个人结构全缺时保持旧历史能力；仅存在部分个人表则读取/新恢复失败，不静默隐藏个人批次。启用前显式执行 `pnpm personal-library:migrate --apply`，保留可读备份；包含成员反查和全部删除状态的父目录索引。当前实现和隔离测试不证明开发库存在真实个人回收数据。

列表应用内存受页规模约束，数据库对各批冻结并集计数随成员量增长；恢复应用内存 O(所选冻结成员)，排序约 O(M log M)，owner 串行可能等待其他个人库操作，超限失败后可按原 requestId 重试。没有大规模吞吐或全量消费者覆盖结论。

### 已核验原件内容摘要

资产扩展迁移新增mio_library_asset_integrity，绑定已ready原件的assetId、owner、完整对象键、MIME、登记字节数与实测SHA-256，并保留首次verifiedAt。它是原件身份的附属元数据，不是历史/个人条目或新增持有；复制、保存和改名共享同一原件摘要。

存量资产可显式运行 `pnpm asset-integrity:verify --asset-id UUID`，默认只读预览；加 `--apply` 才登记。命令只使用显式 `MIO_ASSETS_DATABASE_URL` 与私有 COS 配置，不自动加载 .env，也不接受 owner、对象键或 URL。先读取已登记 ready 原件的受控键与身份，在事务外 HEAD、按当前 ETag 条件流式 GET 计算实测 SHA-256，再 HEAD 核对对象未变；忽略上传者或 HEAD 自报摘要。完整读取须为 200、长度精确且 SDK 完成回执成功，不拼接整文件缓冲；单原件 1–1 GiB。

预览的数据库连接与事务都强制只读；apply 在媒体读取后重新锁定、核对 owner/key/MIME/size/state/source ETag，再复用不可覆盖的摘要登记事务。原始上传 source ETag 可能属于 staging，不把它冒充当前 raw ETag；派生成品存在冻结 ETag 时须匹配。冲突保留既有摘要，不修改媒体、历史、逻辑文件或持有。报告只包含稳定资产 ID、字节数、实测摘要、阶段与脱敏错误；write 为 not-applied、applied 或 unknown，分别表示未尝试提交、取得成功提交回执、提交回执丢失。后续取消或清理失败不能抹掉已确认写入，unknown 应重新只读核对再幂等重跑。

对象等待及继续操作的截止时间为 180 秒，PG 连接/锁/语句/查询分别有界；已启动查询最多等待其自身 15 秒限制，随后清理最多再等 5 秒，强制断开本命令连接后最多再等 1 秒确认实际 socket 关闭。取消后不再启动对象或写入操作。HEAD 的 SDK 请求不支持取消，报告 pendingObjectCalls 明确保留仍在途数量，本地停止等待不表示云端请求取消；条件 GET 使用流取消。status=verified 且 databaseClosed=true 才返回退出码 0，失败保留精确 phase，不能将失败报告当作下载清单已可用的证据。

图片、视频生成、单路转码、通用媒体产物和音频发布复用既有产出字节测量及对象核验结果，在原资产/业务事务提交前登记。个人库专用上传使用已读取并通过校验的原字节缓冲计算摘要，再与条件复制采用的确切原件键同事务发布；不增加COS读取，不降低1GiB通用或20MiB本地上传限制。普通通用上传确认不因此读取最多1GiB原件或采纳客户端摘要。

批量摘要登记先按资产ID排序加SHARE锁核验本人ready原件快照，批量插入缺失记录并重读全部身份/摘要。相同重放保留首次记录，不执行同值UPDATE；任何冲突随调用方事务整体回滚，不覆盖原摘要，也不重发供应商请求。最多4096文件的媒体产物使用批量SQL，避免逐文件登记查询。

升级须备份后显式重跑pnpm asset-library:migrate --apply；启动只核验扩展结构，不自动迁移、猜测或回填旧资产摘要。缺少摘要与校验不一致分别保留为未知和冲突；本能力不代表完整目录manifest、前端ZIP内容校验或全体旧文件已完成核验。

### 漫剧作品的保存与下载

`POST /api/v1/personal-library/saves` 的 `sources` 与单件 `POST /api/v1/downloads/resolve` 的 `source` 支持严格 `{kind:"drama_result",projectId,assetId}`。仅本人真实漫剧项目内保留的封面、主体候选/定稿/参考图、镜头候选或图片/视频定稿，且真实业务位置与精确持有一致时可用。归档项目保持可重开；来源历史或个人库条目删除不取消项目授权。无绑定项目、陈旧引用和跨账号统一不可用。保存创建独立个人副本，不新增生成历史；同请求重放返回原回执。该来源不进入目录 ZIP manifest。

### 物理 GC 运维入口

`pnpm assets:gc:dry-run [--asset-id UUID]` 默认只读，按七类持有分页生成 `gc-observations` 与汇总：`retained` 表示观察到持有，`blocked` 表示身份/引用/依赖异常，`review` 仅表示当前观察零持有，三者均 `deletionEligible:false`。报告列出未覆盖来源、缺失对象及诊断问题，完整覆盖未接受前 `clearance:blocked`；拒绝 `--apply`。

`pnpm assets:gc:migrate` 仅预览；显式 `--apply` 增加独立认领表和引用/历史写入保护。认领与新绑定按资产行锁互斥，已认领原件退出 ready，阻止新引用；租约到期不重新放行。认领保留冻结的 owner、asset、键、版本、ETag、长度和类型，审计、墓碑及原逻辑身份继续保留。

`pnpm assets:gc:fixture --claim-fixture <0600审批文件>` / `--resume-fixture <claimId>` 仅用于已复核的可丢弃测试对象，需 `MIO_RUN_GC_FIXTURE=yes` 和独立 `MIO_GC_COS_SECRET_ID/SECRET_KEY`，不回退应用凭据。审批限 100 个精确 raw 对象，含审批 UUID、规范实验对象清单 SHA-256、24 小时内到期、`scope:disposable-fixture` 与 owner/asset/key/versionId/etag/size/contentType。清单摘要须与规范对象身份逐字段一致，且每个目标必须具有独立实验登记表的精确标记；实验登记仅能原子新建资产与标记，不能给已有历史原件补标签。恢复仍复核标记。每个成功认领立即输出 claimId；后续对象失败的错误回执同时保留全部已认领 ID，按原 ID 恢复。它不开放历史或生产清理。

执行器认领五分钟租约，复核全部可观察业务位置和已存持有；有依赖边的原件保留待完整包对账，不猜测派生清理级联。COS 只删除具体非 null 不可变版本；不支持版本身份的对象保持待验。权限失败、身份变化、未知 DELETE 回执均不标完成，显式恢复沿同键同版本核对，不重复创建认领。只有精确版本与当前对象均确认不存在后才记录 completed；403 或旧签名过期不能作为删除证据。全部历史消费者、依赖包清理与正式权限验收仍为后续放行门槛。

## GET /api/v1/asset-history

身份：当前登录用户，取自 Cookie。

输入：可选查询参数为 `mediaType`（`image`、`video`、`audio`）、`limit`（1–100，默认 30）和 `cursor`；不支持其他筛选。

成功：200 `{items,nextCursor}`；条目包括 `historyId`、`assetId`、`displayName`、`mediaType`、可空 `completedAt`、只读 `source`、`revision`、`original={contentType,sizeBytes,downloadUrl}` 和 `thumbnail`。`downloadUrl` 为短期私有原件下载地址，签名失败时为 null；当前未接入缩略图生成，`thumbnail` 为 null，客户端使用类型占位。按完成时间倒序，未知完成时间排在末尾，同时间以稳定序列倒序。

来源：新登记输出由服务端依据实际业务操作写入 `source.sourceName`：图片生成、图片编辑、扩图、视频生成、视频转码、语音合成。重放保留首次登记的来源快照、名称与完成时间，不覆盖删除状态；没有来源快照的旧记录继续返回空 `source`，不猜测项目或画布。来源仅为只读展示，不授予选材权限。真实画布图片执行由服务端已冻结的执行意图登记项目/画布来源，并提供[画布同源历史](canvas.md#get-apiv1canvasesidgeneration-history)；手工选材和导入不会变成生成来源。未接入的项目/角色/分镜生产入口仍不推断上下文。音色克隆试听仍不进入生成历史。

错误：重复或未知参数返回 400 `QUERY_INVALID`；游标绑定用户和媒体类型，非法、过期锚点或跨账号使用返回 400 `CURSOR_INVALID`；其余见共同约定。

副作用：只读查询活动历史，不修改引用；删除及恢复能力仍由对应单元实现。

开发生图探针可显式执行 `MIO_RUN_LIBRARY_IMAGE_LIVE=yes node tests/assets/library-image-live.ts <existing-dev-owner> [--scenario <seedream-sync|vidu-async>]`。仅使用 `.env` 的本地 `mio_dev` 供应商库与显式资产库，先检查资产/生成扩展结构、既有路由和该账号模型资格；存在在途图片执行时退出。另用现有加密凭据执行一次只读 `/v1/models` GET，所选型号不在当前目录时于生成 POST 前返回 `LIVE_CURRENT_MODEL_UNAVAILABLE`，不把旧落库目录当作当前供应商资格、不自动换型号，也不更新落库目录或路由。

默认保留同步 `doubao-seedream-4.0`、1024×1024 单图场景；显式 `--scenario vidu-async` 选择已有 `image-vidu-q2` 路由与1080p单图，路由须限定最多8次查询和600秒。两者复用生产生成服务及持久化单次 POST 审计锁，不迁移数据库、不导入路由或保存凭据。异步查询只有在 PG 持久了同一上游 task ID 和 deadline 后，才经原子发布的审计文件放行；查询不能换任务或延长期限。所有任务、原件、失败和私有报告保留于 dev；报告位于 `.runtime/dev/library-image-probes/<runId>/report.json`，文件权限 0600、目录 0700。

成功路径核对图片来源、统一历史和私有 COS 签名原件、匿名读取拒绝、服务关闭后重新创建及同请求重放、稳定历史身份/版本/完成时间、另一 owner 的任务/历史/resolve 拒绝和原件 SHA-256 一致；网络读取最多 32 MiB。同步观察4分钟，异步从本地受理后共用最多11分钟预算等待持久 task ID 及后续结果，不用短于实际180秒提交超时的独立窗口提前中断；查询仍受原次数和截止时间约束。只在四类活动状态轮询，拒绝或未知终态立即停止，不自动重新生成或恢复 unknown 任务。此入口直接调用现行服务，重建的是服务与数据库池，不代表 HTTP 登录、整个进程重启或签名自然过期；脏工作区结果仅为实施反馈，不能绕过正式候选/验收门禁。

## POST /api/v1/assets/resolve

身份：当前登录用户。

输入：`{assetIds}`，1–100 个 UUID，重复项按首次出现的位置去重；不接受客户端指定画布或项目上下文。

成功：200 `{items}`，按去重后的输入顺序返回。可用项包含 `assetId`、`available:true`、`filename`、`contentType`、`size` 和短期 `downloadUrl`；不存在、无权或不可选的项仅返回 `{assetId,available:false}`。当前可选来源为本人活动生成历史、具有对应持久引用的活动个人库文件，或认证素材的本地原件持久引用，且底层资产必须 ready。历史同时核对其输出的 owner 与 assetId；历史/输出原件不一致时不列入历史或授予选材权限。个人库授权同时匹配活动 `libraryItemId`、精确 `personal-library-item`/`source` 引用和完整活动目录祖先；根文件无需目录。祖先属于同账号、深度逐层衔接且在最多9个实体目录内到达产品第2层的根目录，隐藏、断链、跨账号、循环或错误深度都不能授予选材权限。目录路径与逻辑条目在同条 SQL 快照内核验，与个人文件搜索的路径规则共用实现；不因一个无效位置否定另一有效历史或独立副本的授权。孤立条目、已删除条目及不匹配的持有不能授予选材权限。计算任务的在途引用不授予选材权限。画布已有独立的真实结果解析与下载授权；通用选材接口不因任意业务持有行扩大权限。

错误：请求格式或数量不合法返回 400 `BODY_INVALID`；其余见共同约定。

副作用：只读查询并签名，不创建持久引用。

## POST /api/v1/downloads/resolve

身份：当前登录 Cookie；要求允许的精确 Origin 和 application/json，读取正文后再次核验身份；响应 no-store。不接受服务 Bearer 指定 owner。

输入：严格 `{source}`，source 接受下列形式，ID 为 UUID v4，返回时规范化为小写：

- `{kind:"generation_history",historyId}`。
- `{kind:"personal_library",libraryItemId}`。
- `{kind:"business_reference",module:"canvas",canvasId,resultId}`。
- `{kind:"project_upload",module:"canvas",canvasId,assetId}`。

无 query，不接受裸资产 ID、任意 referenceId、已有 URL、对象键、客户端文件名、所有者或额外上下文。不传 requestId；续签按同一稳定逻辑身份重新读取当前事实。正文上限 8192 字节、10 秒，使用严格 UTF-8 JSON 解码。业务位置来源仅用于本单文件接口，不扩展 manifest 或画布导入的来源范围。

成功：200 `{source,assetId,filename,contentType,sizeBytes,sha256,downloadUrl,expiresAt}`。历史与个人副本共享原件仍按各自逻辑身份和当前名称返回；改名后重签使用新名，历史不改名。sizeBytes 为登记原件大小，沿通用 1 GiB 资产上限，绝不套用个人本地上传20MiB限制。

历史须本人活动记录，且对应输出、原件和owner一致；个人文件须启用个人库、本人活动逻辑条目、精确personal-library-item/source持有和完整活动祖先链，根文件无需目录；双方原件必须本人ready且有已登记原件键。对账在同一READ ONLY/REPEATABLE READ快照中完成，目录环、错误层级、隐藏祖先、孤立持有或不匹配来源均拒绝。活动个人副本可在来源历史隐藏后独立下载。画布业务位置要求真实本人项目/画布、当前活动节点实例、类型匹配的当前或保留媒体结果、该结果的精确 canvas-result 持有和本人 ready/raw 原件同时存在。project_upload 还要求正向通用直传登记且无个人库专用上传策略，并确实在指定画布有有效结果/持有；仅有直传来源、资产或任意持有行均不足以授权。归档项目/画布仍可下载，原导入历史或个人条目隐藏不影响已保存的真实画布位置；移除节点或变更节点类型后不得借旧结果续签，复用显示节点 ID 的新实例不继承旧权限。该校验不要求个人库启用或其表存在；未部署画布表时返回来源不可用，不自动建表。

sha256为已核验原件内容的64位小写十六进制摘要；未知时明确为null。服务端在同一只读授权快照中核对摘要登记的assetId、owner、完整对象键、MIME和字节数与当前原件一致；已有摘要快照不匹配时拒绝签名，不降级为猜测值。客户端不能提交或覆盖摘要，签名接口不补做媒体读取，也不把ETag、对象键、URL或上传者自报元数据当成内容摘要。现有普通通用上传和未补核的旧资产可以没有摘要，这不改变单文件下载授权或大小上限。

filename由逻辑名称生成；画布业务位置采用登记原件文件名，节点展示名称或客户端字段不改变附件名。替换控制字符、路径及常见文件系统危险字符，移除两端点/空白、双向文本控制符；空名使用“文件”，保留完整UTF-8字符至255字节，并按已登记图片/视频/音频MIME调整后缀，JPEG可保留jpg/jpeg。名称转换只影响本次下载，不改逻辑条目或资产原名；它依据登记MIME，不代表额外内容探测。未支持或损坏的MIME不猜测后缀。

downloadUrl为私有COS原件的300秒GET签名，绑定attachment、已规范化名称及响应MIME；Content-Disposition含ASCII通用回退名称和UTF-8 filename*。expiresAt来自实际SDK签名结束秒，临时STS凭据可能使链接提前失效。旧链接为短期bearer凭证，在签名窗口内不会因改名、隐藏或身份变化即时撤销；新续签重新鉴权，过期由客户端显式调用本接口，不持久保存签名、不建立媒体租约。

错误：400 BODY_INVALID/QUERY_INVALID；409 DOWNLOAD_SOURCE_UNAVAILABLE统一涵盖不存在、跨账号、隐藏/无效逻辑来源、断裂祖先或非可用原件；503 DOWNLOAD_UNAVAILABLE为数据库/签名失败，不返回内部键、SQL或凭据。沿用 Origin/JSON/会话共同错误约定，非法 UTF-8 返回 400 BODY_INVALID。OPTIONS只允许POST, OPTIONS；其他方法405。

副作用：仅数据库只读查询与本地SDK签名，无COS HEAD/GET、内容传输、对象复制、历史/个人条目或持有写入。浏览器直连COS下载，实际前端Origin须被桶GET CORS精确允许。新画布导入契约见[画布 API](canvas.md#post-apiv1canvas-project-imports)。

## POST /api/v1/downloads/manifest

身份：与单文件 resolve 相同的登录 Cookie、精确 Origin、application/json、正文读取后二次身份核验与 no-store。无 query；正文最多 32768 字节，读取超时 10 秒。

输入：严格 `{sources:[source,...]}`，1–100 个明确选择；source 为 `{kind:"generation_history",historyId}`、`{kind:"personal_library",libraryItemId}` 或 `{kind:"personal_folder",folderId}`，ID 为 UUID v4。个人来源要求启用个人库。不接受虚拟根、owner、assetId、对象键、URL、客户端路径或任意业务引用。

在一次 READ ONLY / REPEATABLE READ 快照中验证每个明确来源及其活动祖先，展开完整活动目录树，保留所选根与空目录。重复逻辑 ID 和父子重叠位置只输出一次；同一原件的不同个人副本、历史与个人位置各自保留。单次展开最多 5000 个有效目录与文件节点，由产品确认；第 5001 个节点使整次请求失败，不截断。此限制不改变目录复制/移动的 1000 节点保护，不限制 ZIP 总字节数，单原件沿用 1 GiB 上限。

成功：200 `{manifestVersion:1,directories:[{path,source}],files:[{source,assetId,path,filename,contentType,sizeBytes,sha256,downloadUrl,expiresAt}],fileCount,directoryCount,totalBytes}`。path 为确定排序、相对 Unicode 路径，目录以 `/` 结尾；规范化危险字符、设备名及两端点空白，按 NFC 与大小写冲突空间分配同级名称，目录和文件共享冲突空间。重名编号 `(2)`、`(3)` 放在文件 MIME 后缀前，每段含编号/后缀最多 255 UTF-8 字节，不输出绝对路径、空段或点遍历。已存在的同级编号名称优先保留。filename 是本次签名采用的规范化逻辑文件名；前端 ZIP 始终采用 path。

每个文件必须有非空的已核验原件 SHA-256，且摘要登记与当前 owner、对象键、MIME、字节数完全一致。任何活动后代缺原件、持有或有效摘要均拒绝整次请求，不静默遗漏。预检全部完成后才本地签名；不 HEAD/GET 或临时读取旧原件计算摘要。未知摘要的旧资产须经单独完整性核验后再生成清单，单文件 resolve 仍可明确返回 null。

错误：400 BODY_INVALID/QUERY_INVALID；409 DOWNLOAD_SOURCE_UNAVAILABLE 为不存在、跨账号、已删除、坏祖先/层级或不可用原件，DOWNLOAD_INTEGRITY_UNAVAILABLE 为摘要未知或登记不匹配，DOWNLOAD_EXPANSION_LIMIT 为超过 5000 节点；503 DOWNLOAD_UNAVAILABLE 为数据库或签名失败。任何错误均不返回部分清单或部分成功票据。

files.source 可直接用于 resolve 续签。前端冻结首次 path，校验续签的 assetId、sizeBytes、sha256 与清单一致，再直连 COS 流式写 ZIP；任一条目变更、失效或有限重试后仍失败则中止，不交付残包。票据的 300 秒期限、STS 提前失效及 GET CORS 规则沿用 resolve。本端仅提供清单和签名，实际浏览器流式 ZIP、逐项解压摘要及失败中止仍需前后端联合验收。

副作用：仅只读数据库快照与本地 SDK 签名，不传输媒体、不创建 ZIP、队列、媒体租约或持久引用，不写历史、个人目录及文件元数据。

## POST /api/v1/personal-library/folders

身份：当前登录用户，取自 Cookie。

配置 `MIO_PERSONAL_LIBRARY_ENABLED=true` 并完成个人库迁移后注册以下接口。身份仅来自当前登录 Cookie；接口不接受客户端指定 owner。文件夹 ID、个人文件条目 ID 与底层资产 ID 各自独立。

文件夹视图为 `{folderId,parentId,name,displayDepth,revision,createdAt,updatedAt}`；时间为 ISO 字符串，`revision` 为十进制字符串。虚拟“我的资产”根计产品第 1 层，没有 UUID 或持久行；根下直接文件夹的 `displayDepth` 为 2，最深为 10。

输入：`{requestId,parentId?,name}`，`requestId` 为 UUID v4，`parentId` 省略或 null 表示根，非空时必须为本人活动文件夹 UUID v4。不接受查询参数。

成功：200 文件夹视图。同账号重复相同 `requestId` 与相同规范化输入返回原响应；同请求 ID 改变输入返回 409 `REQUEST_CONFLICT`。名称去首尾空白后须非空、UTF-8 不超过 255 字节，禁止控制字符及 `/`、`\`；同父目录活动文件夹去空白并忽略大小写后唯一。

错误：400 `BODY_INVALID`/`QUERY_INVALID`/`FOLDER_NAME_INVALID`；404 `FOLDER_NOT_FOUND`；409 `FOLDER_NAME_CONFLICT`/`FOLDER_DEPTH_EXCEEDED`/`REQUEST_CONFLICT`。

副作用：按 owner 事务锁串行创建目录及幂等回执。

## GET /api/v1/personal-library/folders/{id}

身份：当前登录用户。

输入：文件夹 UUID v4，无查询参数。

成功：200 `{folder,breadcrumbs}`。`breadcrumbs` 从根下第一个实际文件夹开始，到当前文件夹结束，包含当前文件夹，不包含虚拟根，因此长度为 `displayDepth - 1`。可用于深链打开及目标目录选择。

错误：不存在、跨账号、已删除的文件夹及无法完整到达根的目录链统一返回 404 `FOLDER_NOT_FOUND`；查询参数返回 400 `QUERY_INVALID`。

副作用：只读，无写入。

## PATCH /api/v1/personal-library/folders/{id}

身份：当前登录用户。

输入：`{baseRevision,name}`，`baseRevision` 为非负十进制整数字符串，无前导零，最长 19 位。不接受查询参数；名称规则同创建。

成功：200 更新后的文件夹视图；递增 `revision`。

错误：400 `BODY_INVALID`/`QUERY_INVALID`/`FOLDER_NAME_INVALID`，404 `FOLDER_NOT_FOUND`，409 `REVISION_CONFLICT`/`FOLDER_NAME_CONFLICT`。

副作用：按 owner 事务锁串行校验版本并改名。

## GET /api/v1/personal-library/nodes

身份：当前登录用户。

输入：仅允许 `folderId`、`limit`、`cursor`，每个参数最多出现一次。`folderId` 省略或空字符串表示根，非空必须为 UUID v4；`limit` 默认为 50，接受 1–100 的十进制整数，拒绝空值及前导零；`cursor` 必须为非空的服务端返回值。

成功：200 `{folder,breadcrumbs,items,nextCursor}`。根目录返回 `folder:null,breadcrumbs:[]`；指定目录返回当前文件夹及上述实际目录路径。空目录返回 `items:[],nextCursor:null`。条目字段如下：

- 文件夹：`{kind:"folder",...文件夹视图}`。
- 文件：`{kind:"file",libraryItemId,folderId,assetId,name,contentType,size,revision,createdAt,updatedAt}`，`size` 为字节数值，`revision` 为字符串。

仅列出本人当前目录内活动条目；文件还要求底层资产属于本人、状态为 ready 且存在 raw 对象键。文件允许同名、共享 `assetId`。不返回对象键或下载签名。数据库 `UNION ALL` 后按文件夹在前、文件在后，再按规范化名称、逻辑 ID 升序统一分页；非最后一页返回 `nextCursor`，最后一页返回 null。

游标为不透明的 HMAC 签名值，绑定版本、账号、目录及排序锚点，最长 1024 字符，兼容 255 字节名称的 JSON 转义。非法、篡改、跨账号、跨目录或锚点已改名/移动/删除/不可见返回 400 `CURSOR_INVALID`，客户端重新从第一页查询。分页不是跨请求快照；并发增删改名后可能需要重新加载。

错误：未知、重复或非法查询参数返回 400 `QUERY_INVALID`；不存在、跨账号或已删除目录返回 404 `FOLDER_NOT_FOUND`。GET 可不携带 Origin，携带时须精确匹配允许列表；OPTIONS 无需登录，须携带允许 Origin。

副作用：只读，无写入。

当前个人库已实现目录创建/改名/详情、文件改名、节点读取、全库活动文件名搜索、生成历史及真实画布来源主动保存、原子移动/复制及专用上传。漫剧来源保存仍待实现。历史、个人文件和目录逻辑删除已实现并默认关闭，受下述独立门槛控制；物理 GC 仍未实现。个人库数据库或未知异常返回 503 `PERSONAL_LIBRARY_UNAVAILABLE`。

## GET /api/v1/personal-library/items/{libraryItemId}/location

身份：当前登录用户，取自 Cookie。GET 可省略 Origin，携带时须精确匹配允许列表。OPTIONS 无需登录，须携带允许 Origin。

输入：路径为稳定 UUID v4 `libraryItemId`，仅接受可选且不重复的 `limit`（默认 50，十进制 1–100，禁止空值、前导零及其他查询参数）。客户端无需提供搜索时的旧目录或旧名称。

成功：200 `{folder,breadcrumbs,items,nextCursor,locatedItemId}`，字段同 nodes；在一个只读 repeatable-read 事务内按本人活动文件 ID 读取当前名称与完整有效目录链，返回从该精确文件开始的分页窗口，第一项就是 `locatedItemId`。支持同名文件、同原件独立副本和搜索后改名/移动。根目录为 `folder:null,breadcrumbs:[]`。`nextCursor` 沿 nodes 接口并携带返回的当前目录续页；需要查看目录起始位置时重新查询 nodes，不把定位窗口当成目录第一页。

错误：不存在、跨账号、已回收或底层媒体未 ready / 无原件的文件统一返回 404 `ITEM_NOT_FOUND`；完整目录链失效返回 404 `FOLDER_NOT_FOUND`。非法参数返回 400 `QUERY_INVALID`。其余鉴权、Origin、方法与服务不可用错误同 nodes。

副作用：返回 `no-store`，不披露对象键或签名 URL，不新增任何持久引用。

## GET /api/v1/personal-library/search

身份：当前登录用户，取自 Cookie；GET 可省略 Origin，携带时须精确匹配允许列表。OPTIONS 无需登录，须携带允许 Origin。

输入：仅允许 `q`、`limit`、`cursor`，每个参数最多出现一次。必填 `q` 去首尾空白后须非空、UTF-8 不超过 255 字节，禁止控制字符；使用与文件名称键相同的 Unicode 小写规则，做字面子串匹配，`%`、`_` 等不作为通配符。`limit` 默认 50，接受 1–100 的十进制整数，拒绝空值及前导零。`cursor` 为非空的服务端返回值。拒绝 `folderId`、媒体类型、来源、账号等筛选；搜索覆盖整个当前个人空间。

成功：200 `{items,nextCursor}`。每个结果为节点列表的文件视图，另带 `breadcrumbs:[{folderId,name}]`，按根到直属目录排列，排除产品虚拟根；根目录文件为 `folderId:null,breadcrumbs:[]`。返回稳定 `libraryItemId`、`folderId`、`assetId` 及文件元数据，支持按 ID 改名/移动/复制或打开所在目录定位。同名文件及共享原件的不同逻辑条目分别返回。结果按规范化文件名、逻辑 ID 升序分页；无匹配返回 `items:[],nextCursor:null`。

只匹配本人活动个人文件名称，要求底层资产属于本人、ready 且有 raw 键，完整目录链活动、归属和层级有效；无效目录链中的文件在分页前排除。不搜索目录名、内容、提示词、历史、认证素材、未主动保存的项目媒体或其他账号数据。中文单字和多字均支持，GIN token 候选再以精确子串复核。每条 SQL 查询在同一快照内读取文件和完整路径，不返回对象键或签名 URL。

游标最长 1024 字符，HMAC 绑定接口版本、账号、规范化搜索词和排序锚点；同词大小写/首尾空白变化可续页，改变搜索词、跨账号、与 nodes 游标互换或篡改均拒绝。锚点改名、删除或变得不可见时返回 `CURSOR_INVALID`；纯移动后若仍匹配且完整路径有效，可按原锚点续页并返回当前路径。分页不是跨请求快照，并发变化后可能需要重新加载。

错误：400 `QUERY_INVALID`/`CURSOR_INVALID`；401 `UNAUTHORIZED`；403 `ORIGIN_DENIED`/`ORIGIN_REQUIRED`；405 `METHOD_NOT_ALLOWED`；503 `PERSONAL_LIBRARY_UNAVAILABLE`。未知、重复、缺失或非法参数返回 `QUERY_INVALID`，无匹配及本人空间无文件均正常返回空页，不披露其他账号的存在性。

副作用：只读；不建立引用、不保存文件、不访问 COS。搜索生成列及 GIN 仅由显式个人库迁移创建并回填既有条目，服务启动只读核验。

## PATCH /api/v1/personal-library/items/{id}

身份：当前登录用户；写请求要求允许的精确 Origin 和 `application/json`。

输入：路径为个人文件 `libraryItemId` UUID v4，正文为 `{baseRevision,name}`，不接受查询参数或额外字段。版本为最长 19 位的非负十进制字符串，无前导零；名称去首尾空白后非空、UTF-8 不超过 255 字节，禁止控制字符及路径分隔符。

成功：200 节点列表的文件视图；仅改变逻辑文件名称并递增 `revision`，同目录文件允许同名，不修改底层原件名称或来源历史。

错误：400 `BODY_INVALID`/`QUERY_INVALID`/`ITEM_NAME_INVALID`；404 `ITEM_NOT_FOUND`/`FOLDER_NOT_FOUND`/`SOURCE_NOT_FOUND`；409 `REVISION_CONFLICT`。不存在、跨账号或已删除文件统一为 `ITEM_NOT_FOUND`；祖先目录失效返回 `FOLDER_NOT_FOUND`，底层原件非本人 ready/raw 资产返回 `SOURCE_NOT_FOUND`。

副作用：按 owner 事务锁串行核对活动文件、版本、完整目标路径及原件可用性后改名；不增加或释放持有引用。

## POST /api/v1/personal-library/moves

身份：当前登录用户；写请求要求允许的精确 Origin 和 `application/json`。

输入：`{requestId,targetFolderId?,items}`。`requestId` 为 UUID v4，目标省略或 null 表示根，非空须为本人活动目录 UUID v4；不接受空字符串。`items` 为 1–100 项，每项严格为 `{kind:"folder",folderId,revision}` 或 `{kind:"file",libraryItemId,revision}`，ID 为 UUID v4，版本为非负十进制字符串，无前导零且最长 19 位。拒绝查询参数及额外字段；JSON 上限 32768 字节、10 秒。

成功：200 `{items}`，仅返回规范化后的顶层节点视图，按首次输入的相对顺序返回。相同种类/ID 的重复输入只处理一次，重复项版本不同返回 `BODY_INVALID`。所有显式选择先校验当前版本，包括随后被选中父目录覆盖的子项；再去掉已选祖先覆盖的目录和文件，整棵子树只移动一次。规范化后整批活动文件夹和文件总数最多 1000；超过明确失败。

禁止移动到自身或任意后代；完整活动目标路径、源路径、整棵活动子树及其原件均须有效，任意目录超过产品第 10 层即拒绝。目标活动文件夹名冲突拒绝，绝不覆盖或合并。移动保持所有逻辑 ID 和已有持有引用，重新计算整棵子树目录深度；实际迁移的根目录及其活动后代目录均递增版本，单独移动的文件递增版本。目录内文件保持其父目录 ID 和版本；移动到原父目录为无改动回放，不递增版本。

按 owner/requestId 持久幂等；摘要包含操作类型、目标和去重后的有序输入种类/ID/版本。成功重试返回原响应，不重新检查后来变化的版本或复活节点。相同请求 ID 改变类型（move/copy）、目标、顺序、选项或版本返回 `REQUEST_CONFLICT`；失败不留下成功回执。

错误：400 `BODY_INVALID`/`QUERY_INVALID`；404 `ITEM_NOT_FOUND`/`FOLDER_NOT_FOUND`/`SOURCE_NOT_FOUND`；409 `REVISION_CONFLICT`/`REQUEST_CONFLICT`/`FOLDER_CYCLE`/`FOLDER_DEPTH_EXCEEDED`/`FOLDER_NAME_CONFLICT`/`SUBTREE_LIMIT_EXCEEDED`；503 `PERSONAL_LIBRARY_UNAVAILABLE`。批内任何一项失败，整批不变。

副作用：按 owner 事务锁串行，执行有界活动子树展开、整批校验、目录/文件元数据更新与成功回执写入；同事务提交，其他请求不可见半棵树。移动不调用 COS，不新增历史或原件。

## POST /api/v1/personal-library/copies

身份：当前登录用户；写请求要求允许的精确 Origin 和 `application/json`。

输入：与 moves 相同的 `{requestId,targetFolderId?,items}`；种类/ID/版本、去重及父子规范化、100 项输入、1000 个活动节点、完整活动路径、防环和产品 10 层约束相同。JSON 上限 32768 字节、10 秒，无查询参数。

成功：200 `{items}`，返回每个规范化顶层输入对应的新节点视图，保留输入相对顺序。复制整棵活动子树，全部目录/文件重新分配逻辑 ID，版本从 `"0"` 开始，文件共享原 `assetId` 并保留来源追溯，允许同名。目标未重名时保留根目录名；重名时依次尝试“名称 副本”“名称 副本 2”等，按 owner 事务锁及活动目录唯一索引分配，不覆盖或合并。为容纳后缀时只按完整 UTF-8 字符缩短原名，最终不超过 255 字节。已删成员及位于已删目录下的成员不复制。

与 moves 共用 owner/requestId 幂等命名空间；相同请求重放原复制结果，不重新生成 ID/名称或重复建立持有。不同请求 ID 的明确复制创建新的独立副本。源目录、文件和引用保持不变。

错误：400 `BODY_INVALID`/`QUERY_INVALID`；404 `ITEM_NOT_FOUND`/`FOLDER_NOT_FOUND`/`SOURCE_NOT_FOUND`；409 `REVISION_CONFLICT`/`REQUEST_CONFLICT`/`FOLDER_CYCLE`/`FOLDER_DEPTH_EXCEEDED`/`SUBTREE_LIMIT_EXCEEDED`；503 `PERSONAL_LIBRARY_UNAVAILABLE`。每个文件原件均须属于本人、ready 且存在 raw 键；无效成员拒绝整批，不静默漏项。

副作用：同一事务内建立新目录树、文件及每条 `personal-library-item`/`source` 持久引用，最后写回执；任一步失败整批回滚。新增逻辑副本不受专用本地上传的 20 MiB 限制，不复制 COS 原件、不增加生成历史、不产生物理删除。

## POST /api/v1/personal-library/saves

身份：当前登录用户，取自Cookie；要求允许的精确Origin与JSON，读取正文后复核会话。

输入：严格 `{requestId,folderId?,sources}`，requestId为UUIDv4，folderId省略或null表示根，非空须为本人活动目录UUIDv4（空字符串无效）。sources原始数组1..100项，逐精确逻辑来源去重并保留首次顺序，UUID按小写规范化。每项只能为以下一种：

- `{kind:"generation_history",historyId}`：活动历史，关联的输出、owner与asset身份须完全一致，媒体类型与原件匹配。
- `{kind:"business_reference",module:"canvas",canvasId,resultId}`：本人真实画布中当前活动节点内部身份的一个真实媒体结果；当前或保留版本均可，且结果与精确canvas-result持有、原件和类型须一致。活动或归档作品都能明确保存；不要求原来源历史/个人条目继续存活。
- `{kind:"project_upload",module:"canvas",canvasId,assetId}`：本人通用直传的服务端来源身份、ready原件以及指定本人真实画布内至少一个有效媒体结果/精确持有须同时存在。仅凭裸asset、上传来源或任意引用行均不授权保存。

所有ID为UUIDv4；除上述字段外不接受owner、任意businessReferenceId、consumerKind、对象键、旧URL或客户端自报结果。当前只有真实画布业务域接入；尚未建立真实实体核验的其他module拒绝，不以漫剧ID冒充。完整原始JSON32768字节、严格UTF-8、10秒；不接受查询参数。

成功：200 `{items}`，文件视图沿节点列表，按去重后来源顺序返回。不同来源结果或不同逻辑位置即使共享assetId，也分别创建独立libraryItemId与持有；每次不同requestId的明确保存创建新的独立副本，允许同目录同名。来源历史名或画布原件filename经既有名称规则移除控制符/路径分隔符、首尾trim并按完整UTF-8字符截到255字节，空名用“文件”。不套用本地上传20MiB限制，不复制或重传原件，不产生生成历史。

按owner/requestId幂等；摘要绑定目标与去重后有序来源，纯历史请求继续使用原摘要格式，可回放旧成功回执。来源有效顺序、目标或来源种类/上下文变化409；UUID大小写与精确重复不改变规范输入。成功回执先于当前来源/目标校验，来源后来移除或目标隐藏仍回放原结果，不新增条目、恢复文件或重建旧引用。

错误：400 `BODY_INVALID/QUERY_INVALID`；413 `BODY_TOO_LARGE`；404 `FOLDER_NOT_FOUND/SOURCE_NOT_FOUND`；409 `REQUEST_CONFLICT`；503 `PERSONAL_LIBRARY_UNAVAILABLE`。来源缺失/他人/失效、画布节点已删除/重建、来源结果或持有不匹配、原件不ready/缺失均统一SOURCE_NOT_FOUND；任一项失败整体拒绝。没有画布表时，画布来源不可用；既有纯历史保存继续工作。

副作用：同一既有个人库池、owner事务锁内先回放成功回执并核对目标完整活动路径；批量读取精确来源后，按ID排序SHARE锁真实项目和画布，再按ID排序UPDATE锁物理资产，最后同一SQL语句快照复核精确来源与持有并锁逻辑行。这个顺序与画布写入一致，不在资产锁之后倒取画布锁。然后逐项写独立条目、personal-library-item/source引用与成功回执，任何失败全部回滚。追溯字段为非外键、非唯一：历史是generation_history/historyId，画布结果是canvas_result/resultId，画布上传是canvas_upload/canvasId（文件assetId标识具体上传）。作品后续释放自身结果持有，不影响已经保存的个人副本。保存不调用COS、计算或供应商，不写摘要元数据。

## POST /api/v1/personal-library/uploads

身份：当前登录 Cookie；要求允许的精确 Origin 和 `application/json`，读取正文后复核会话。启用个人库接口前依次执行资产、资产扩展及个人库显式迁移。

输入：`{requestId,folderId?,files}`。`requestId` 为 UUID v4，目录省略/null 为根，其他值须为本人活动目录 UUID v4。`files` 为 1–50 项，每项字段仅为 `{filename,contentType?,size}`；拒绝未知字段、查询参数、客户端 owner/assetId/对象键/URL。JSON 上限 32768 字节、10 秒。批次/目录错误整批拒绝；文件准入错误按输入索引逐项返回，不为错误项分配资产。

成功：200 `{items}`，按输入顺序返回。成功项为 `{index,uploadId,assetId,uploadUrl,uploadHeaders:{"x-cos-acl":"private"},uploadExpiresAt}`，其中会话 `uploadId` 与底层 `assetId` 相同；错误项为 `{index,error:{code}}`。客户端带返回的私有 ACL 头直接 PUT 原字节到 COS；应用不代理上传字节。文件名去首尾空白，非空且 UTF-8 最多 255 字节，禁止控制字符和路径分隔符；只允许不区分大小写的 `.jpg/.jpeg/.png/.mp4/.mp3`，大小为 `1..20,971,520` 字节的安全整数。省略/空 MIME 或 `application/octet-stream` 允许按后缀预检并在确认时核对内容；显式 MIME 须匹配类型，JPEG 兼容 `image/jpg`，MP3 兼容 `audio/mp3`，落库为规范 MIME。

每个有效文件建立独立 24 小时 pending 资产及会话。按 owner/requestId 幂等回放整批原始票据；摘要绑定目标和有序文件输入，包括可选字段的存在性，改目标/顺序/名称/MIME/大小冲突。同名输入各分配独立 ID，不去重；所有有效项、用途记录、会话和初始化回执同事务提交。票据 PUT 签名有效约 5 分钟，绝对到期时间见 `uploadExpiresAt`；回放不刷新签名或延长会话，过期需使用新请求 ID 初始化，原票据不能表示当前会话终态。

错误：400 `BODY_INVALID`/`QUERY_INVALID`；404 `FOLDER_NOT_FOUND`；409 `REQUEST_CONFLICT`；413 `BODY_TOO_LARGE`；503 `PERSONAL_UPLOAD_UNAVAILABLE`/`PERSONAL_LIBRARY_UNAVAILABLE`。逐文件预检错误为 `UPLOAD_INPUT_INVALID`/`UPLOAD_NAME_INVALID`/`UPLOAD_TYPE_INVALID`/`UPLOAD_SIZE_INVALID`；即使全部文件预检失败，仍正常返回相应错误项。

副作用：仅创建 pending 资产、用途标记、上传会话及初始化回执并签发私有 staging PUT；不创建个人文件或持有、不新增生成历史，不产生 ready 原件。通用资产完成路径不能确认这些会话。

## POST /api/v1/personal-library/uploads/{id}/complete

身份：当前登录 Cookie；要求允许 Origin、`application/json`，读取后复核会话。

输入：路径 `id` 为初始化返回的会话 UUID v4，正文严格为 `{}`，JSON 上限 8192 字节；拒绝 query、额外字段、客户端目录或资产覆盖。只确认初始化绑定的本人目标。

成功：200 `{uploadId,state:"completed",item}`，`item` 为个人文件视图。会话行锁裁决完成/取消；成功同时发布 ready 原件、新逻辑文件及独立 `personal-library-item`/`source` 持有，重复确认回放冻结事实，不重复写入。文件来源为 `local_upload`，来源会话仅作追溯；后续复制创建新逻辑 ID 和持有，共享原件，不受首次上传唯一性阻断。结果文件的后续改名/移动以节点接口当前视图为准。

确认使用同一 staging ETag 执行 HEAD、有界条件读取及条件复制；实际长度须与初始化一致且在 `1..20,971,520` 字节内，目标 raw 为每次尝试独立键并强制 private。JPEG/PNG 校验魔数并复用纯 sharp 原图解码检查，不重编码原件；MP4 检查首个 `ftyp` box 的基本尺寸，MP3 检查合法 ID3 跳转及 MPEG Layer III 头；不进行音视频轨、编解码器、时长或完整可播放性探测。复制前检查目标活动完整路径，最终发布时按 owner 锁再次检查；目录失效明确拒绝，不改存根。启用计算能力时同事务登记视频 ordinary 派生意图，后续缩略图/播放派生失败不会回滚文件或误判上传失败。

错误：404 `UPLOAD_NOT_FOUND`/`FOLDER_NOT_FOUND`；409 `UPLOAD_CANCELLED`/`UPLOAD_EXPIRED`/`UPLOAD_NOT_UPLOADED`/`UPLOAD_SOURCE_CHANGED`；400 `UPLOAD_SIZE_MISMATCH`/`UPLOAD_FILE_INVALID`；503 `PERSONAL_UPLOAD_UNAVAILABLE`/`PERSONAL_LIBRARY_UNAVAILABLE`。未知/跨账号会话统一 `UPLOAD_NOT_FOUND`。长度/内容校验失败记录 failed 终态并重放同一错误；缺对象、ETag 竞争及存储临时故障保留可重试状态。整批初始化中其他文件不受单文件确认失败影响。

副作用：会话锁覆盖本次外部确认，外部等待共用 60 秒截止；最终短事务持有 owner 锁。ready 资产、文件、引用、可用的视频派生意图和 completed 回执同事务提交，错误不暴露半成品。SDK 复制无法取消，超时/关闭/最终事务失败可能留下未登记的私有尝试对象；不会被发布，也不会自动物理 GC，后续需受控对账。服务关闭中止等待并排空，晚到复制不能登记文件。

个人库图片解码保留 sharp 标准像素上限（268402689 像素），超限返回 `UPLOAD_FILE_INVALID`；既有生成结果解码默认行为保持原样。压缩字节限制不等于解码后像素或内存限制，确认截止后不发布任何晚完成的校验结果。

真实开发闭环可显式执行 `MIO_RUN_PERSONAL_LIBRARY_LIVE=yes node tests/assets/personal-library-live.ts`，可选追加含 email/password 的私有账号 JSON；未提供时创建并保留测试账号。入口只接受常驻 dev 的认证库和显式资产库（支持独立 `mio_assets_dev`），先核对容器映射及 PostgreSQL 工具版本，以权限 0600 分别备份并完整解码验证，再做增量迁移。使用独立 profile，只启用认证/资产/个人库，不启动生成或其他业务执行器；验证精确 Origin 的 COS 预检、两个小 PNG 的私有直传/确认/读取、独立复制、搜索、持有、取消及进程重启后重新登录读回。客户端 Origin 从 `MIO_AUTH_ALLOWED_ORIGINS` 选取；有多个时用 `MIO_PERSONAL_LIBRARY_LIVE_ORIGIN` 明确选择其中一个，不使用认证公开 base URL 猜测浏览器来源，也不自动改桶 CORS。数据、账号、备份及私有启动日志保留在 `.runtime/dev/personal-library-probes/<runId>/`，不会自动删除原件。普通回归不会启动此入口；失败阶段与未验证项须按报告保留，开发工作区的报告不替代正式候选证据。

五后缀和精确上限可用 `MIO_RUN_PERSONAL_FORMATS_LIVE=yes node tests/assets/personal-formats-live.ts <private-login-json>` 单独核验，登录账号须已有一条实际生成历史。该入口只读检查迁移，不自动迁移或备份；复用独立 Profile 与认证/资产/个人库配置，计算及供应商执行器保持关闭。它对该历史去重保存、同请求重放、不同请求独立保存及复制，核对逻辑 ID、持有、中文改名搜索及原件不变；不删除来源或伪造历史。

探针上传 JPG、JPEG、PNG、真实 FFmpeg 生成的短 MP4/MP3，以及为小 MP4 追加合法 `free` box 得到的恰好 20,971,520 字节样本，合计六个有效文件；另提交一个1字节 MP4及一个 MP4 字节冒充 PNG，须准入后确认失败且无文件，再核对0字节、上限加1和冲突 MIME 于初始化直接拒绝。整批先以并发2完成 PUT，再逐项确认及读回，避免确认/下载耗尽后项的 PUT 签名；预检和 PUT 前均核对签名剩余至少70秒（覆盖10秒预检与60秒PUT预算），不足明确退出 `LIVE_UPLOAD_SIGNATURE_BUDGET`，不自动延签或重试上传。

样本总量约20 MiB，签名读回流式计算 SHA-256、上限为声明长度；上传/服务校验、COS复制和两轮读回各自产生流量，不能把样本大小当作总网络量。每个有效文件均检查私有 PUT、真实精确 Origin 预检、匿名GET403、完成重放及应用重启重登后的原件摘要；重登后还重新读取活动节点，核对名称、原件、目录及版本。跨账号和坏件解析须精确返回逐ID的 `{assetId,available:false}`，空列表、漏项或携带下载地址均不能算拒绝成功。上传不增加生成历史，坏件不发布文件或持有。这里只做现行基础格式校验，不能据短样本成功证明任意文件可播放或深度媒体检测已实现。

数据和私有报告保留在 `.runtime/dev/personal-format-probes/<runId>/`，目录0700、报告及应用日志0600，不记录登录凭据或签名 URL；既有账号文件只用于登录。收到SIGINT/SIGTERM时，两个受控转码/格式探针复用同一终止处理，取消后续请求、按启动轮次合并应用关闭并等待收尾；强制终止或未确认清理仍为未知。这些开发反馈不代替完整业务验收、正式候选或浏览器端真实交互；项目实体授权、删除和GC仍按对应前置处理。

超过20MiB的平台产物保存可显式运行 `MIO_RUN_LIBRARY_TRANSCODE_LIVE=yes node tests/assets/library-transcode-live.ts --save-large-output`。它复用真实转码探针的空闲dev队列、独立应用/Worker与保留账号，不执行迁移、供应商请求、媒体删除或队列清理；先只读核验资产扩展/计算/个人库schema。上传阶段关闭计算，以有界FFmpeg生成125秒固定噪声MP4（源至多96MiB），经既有1GiB通用直传上传，随后原配置B转码；真实成品须大于20,971,520字节且至多32MiB，不用填充字节伪造大成品。

该场景验证从真实转码历史去重保存、同请求重放、不同请求独立保存、中文改名/复制/搜索，三个逻辑条目共享原件且各有独立持有；比较原件身份/ETag/大小与该账号资产数量，保存不新增生成历史。关闭Worker并重启应用、重新登录后核对节点元数据、保存回执与持有，再从新签名直连COS读回原件摘要，要求实际GET响应的CORS精确匹配受控前端Origin；跨账号解析须逐ID拒绝，保存须返回SOURCE_NOT_FOUND。它仍是有界开发环境观察，不证明浏览器交互、所有大文件或生产存量覆盖。源/成品、账号和报告保留在 `.runtime/dev/library-transcode-probes/<runId>/`；样本大小不等于通用上传、Worker下载/上传、COS复制及两轮直读的总流量，探针内存也随有界样本增长。小文件默认场景及生产1GiB/个人上传20MiB限制保持原契约。

若大输出探针已取得成功转码，但后续验证因环境配置中止，可在明确修复后用同一显式开关执行 `node tests/assets/library-transcode-live.ts --resume-large-output .runtime/dev/library-transcode-probes/<原runId>/report.json`。恢复模式只接受保留根内已关闭资源的成功大转码报告及同目录无apiKey登录文件，SQL核对原账号、请求/任务、输入/产物和终态，并要求该账号个人库尚为空。它登录原账号、仅启用资产/个人库，复用既有原件和单次Worker日志；不上传新源、不启动Worker、不重提计算任务。发生部分保存时拒绝自动恢复，按已留请求/条目ID核对，不能通过重复建资源消除未知。原失败报告不覆盖；新报告标记resumedExistingResult，计算请求重放只在默认新转码场景验证。正常及恢复验证均将唯一成功Worker记录与完整受理命令、任务/attempt、输入快照及实测产物大小/SHA-256对账，单一成功计数不能代替任务身份。

## DELETE /api/v1/personal-library/uploads/{id}

身份：当前登录 Cookie；要求允许 Origin、`application/json`，读取后复核会话。

输入：会话 UUID v4，正文严格为 `{}`，无 query 或额外字段，JSON 上限 8192 字节。本接口仅取消临时上传，不删除个人文件或底层 ready 原件。

成功：200 `{uploadId,state}`。pending 会话变为 cancelled，重复取消回放相同终态；已失败/到期返回 failed/expired，failed 另含 `{error:{code}}`。完成先赢时返回与 complete 一致的 `{uploadId,state:"completed",item}`，保留已完成文件及持有；取消先赢时后续 complete 返回 `UPLOAD_CANCELLED`。竞争时按会话行锁等待唯一事实，等待/服务不可用可重试。

错误：404 `UPLOAD_NOT_FOUND`；400 `BODY_INVALID`/`QUERY_INVALID`；503 `PERSONAL_UPLOAD_UNAVAILABLE`/`PERSONAL_LIBRARY_UNAVAILABLE`，以及共同身份/正文错误。

副作用：取消将非 ready 资产逻辑失效，不建立回收批次。取消和格式失败保留原 24 小时 staging 到期点，避免签名仍有效时删后迟到 PUT 留下漏清对象；现有分批 staging 清理到期只删临时键，ready raw 和个人持有不受影响。刷新后不恢复前端未完成/失败队列，已完成文件持久保留。

## 本域共同约定

身份只来自登录 Cookie；服务 Bearer 和请求体不能指定 owner、桶、对象键或目标 URL。POST/PATCH 要求允许的精确 Origin 和 `application/json`；GET 提供 Origin 时也须匹配；OPTIONS 无需登录但须允许 Origin。除接口单独声明外，JSON 上限为 8192 字节、10 秒；拒绝额外字段，读取后复核会话。所有响应 no-store，错误为 `{error:{code,message,requestId}}`，不返回 COS 或数据库错误详情。常见错误为 400 BODY_INVALID/QUERY_INVALID/ASSET_INPUT_INVALID、401 UNAUTHORIZED、403 ORIGIN_DENIED/ORIGIN_REQUIRED、404 NOT_FOUND/ASSET_NOT_FOUND、405 METHOD_NOT_ALLOWED、408 BODY_TIMEOUT、413 BODY_TOO_LARGE、415 JSON_REQUIRED 和 503 ASSET_UNAVAILABLE/ASSET_STORAGE_UNAVAILABLE。

AssetView 是 `{assetId,status,filename,contentType,size,createdAt,downloadUrl?,playbackUrl?,derivatives?}`。`status` 为 pending、finalizing、ready 或 expired。已登记的原件与可下载产物在 ready 时含短期下载地址，支持的音频 MIME 同时包含短期 inline 播放地址。计算任务的内部 HLS 清单与分片可按本人资产 ID 查询元数据，播放地址由[私有 HLS 接口](compute.md#私有-hls)签发。文件名和 MIME 是用户描述，不证明文件类型或内容安全。地址是临时 bearer 凭证，必须避免日志、公开缓存和转交；COS 浏览器直传需配置指定 Origin 的 CORS。若选定的 W3/P5 环境使用临时 COS 凭据，签名 URL 的实际有效期还受该凭据有效期限制；长期受限 Key 不需要额外会话配置。

原件视频在 ready 后返回 `derivatives={enabled,status,profiles}`。计算关闭时为 `{enabled:false,status:"disabled",profiles:[]}`。启用后有派生意图时为 `enabled`，早于此能力或关闭期间上传的原件为 `not_applicable`，其 `profiles` 为空且启动时不回填。

自动派生档位 `ordinary` 的每项含 `{profile,jobId,status,errorCode,outputs,playbackUrl?}`。`jobId`、`errorCode` 可为 null。`status` 为 `pending`、`scheduled`、`succeeded` 或 `failed`。调度成功前任务 ID 为空，处理成功后 `outputs` 含 `{assetId,name,role}`，并返回本人可访问的 HLS 主清单路径。画布档位通过[通用计算接口](compute.md#通用媒体处理)显式提交。封面、预览及 HLS 使用稳定的底层资产 ID，仅作为媒体展示的附属产物，均无独立生成历史或自动加入我的资产的记录。

[素材登记](materials.md#post-apiv1materialsgroupsidmaterials)复用本域的 ready 原件和已登记 derived 图片；不要求客户端重传已知 assetId。内部 `readMaterialSource` 使用独立 20 MiB 上限（视觉 `readVisionSource` 仍为 10 MiB，通用资产仍为 1 GiB），按 raw ETag 的 If-Match 读取并冻结 SHA-256/大小/键；`materialUrl` 重新核对归属、ready 与 raw HEAD 后签发 600 秒无 attachment 的供应商 GET。该 URL 不进入公开 AssetView、日志或永久文件身份；原上传 URL 不得覆盖 ready raw。

## POST /api/v1/assets/uploads

身份：当前登录用户。

输入：`{filename,contentType,size}`；文件名非空且 UTF-8 不超过 255 字节，contentType 是不带参数的 MIME，size 是 1 至 1073741824 的整数。

成功：201 `{assetId,uploadUrl,expiresIn:300,uploadHeaders?}`。调用方以 PUT 直传对应长度的文件并发送 `uploadHeaders` 中的头。签名绑定 Content-Length 和 Host。MP3、WAV、M4A、FLAC 的受支持 MIME 另签入 `x-cos-acl: private`，通过 `uploadHeaders` 返回。丢弃或改变该头会导致签名验证失败。浏览器直传的 COS CORS 须允许调用方精确 Origin、PUT 和签发的请求头。地址到期后新建上传。

错误：见共同约定。

副作用：持久化本人待上传记录并生成临时对象键；只签名，不转发文件字节。

## POST /api/v1/assets/{id}/complete

身份：资产所有者。

输入：路径为服务端生成的 UUID，正文必须为 `{}`。

成功：200 AssetView；已登记时重复调用返回同一原件，下载 URL 可重新签发。

错误：404 ASSET_NOT_FOUND；409 ASSET_UPLOAD_NOT_FOUND/ASSET_SIZE_MISMATCH/ASSET_SOURCE_CHANGED/ASSET_BUSY/ASSET_EXPIRED/ASSET_FINALIZE_SUPERSEDED；其余见共同约定。冲突可在明确原因后重试，源内容改变后应新建资产。

副作用：HEAD 核验长度及 ETag，持久冻结源标识并抢占，再按 ETag 条件复制和登记新的 raw 键。音频完成时核对本人原 staging 键和对象身份，为原 staging 和新 raw 明确使用 private ACL。PG 和 COS 分别提交，失败可能留下未登记的复制残留。成功的原件使用新 raw 键。计算已启用时，视频原件的 ready 登记与唯一 `(assetId, ordinary)` 派生意图同事务提交。后台使用持久的同一请求 ID 受理派生，经计算 outbox 投递。配额不足或暂时故障时保持 `pending`，容量恢复后继续；重复完成或重启不会重复创建派生任务。排队、失败及取消均保留已登记的原件和下载。计算产物直接登记 ready，无第二次自动派生。

## GET /api/v1/assets/{id}

身份：资产所有者。

输入：路径为服务端生成的 UUID，无查询参数。

成功：200 AssetView；上传未完成且已过 24 小时显示 expired。可下载的 ready 资源返回 5 分钟下载 URL，支持的音频 MIME 定向签发同一资产的 5 分钟播放 URL。原件视频返回当前派生状态。

错误：404 ASSET_NOT_FOUND；其余见共同约定。

副作用：读取本人元数据；ready 时在服务端签发下载地址，不读取或代理视频字节。

## GET /api/v1/asset-library/capabilities

身份：本人登录 Cookie。GET 可不带 Origin，若提供则精确匹配允许来源；响应 no-store。

输入：无 query 或正文。

成功：200 `{deletions:{history:boolean,personal:boolean,disabledReason:null|"REFERENCE_COVERAGE_PENDING"},recycle:{purge:boolean,empty:boolean,disabledReason:null|"REFERENCE_COVERAGE_PENDING"}}`。个人库未启用时 personal 为 false。前端只按明确 true 开放相应删除操作，旧后端404或能力查询失败均保持关闭。

错误：400 `QUERY_INVALID`，401 `UNAUTHORIZED`，403 `ORIGIN_DENIED`，503 `DELETION_UNAVAILABLE`。

副作用：只返回本次部署能力，不读写媒体、引用或删除批次。

`MIO_ASSET_LIBRARY_DELETIONS_ENABLED` 仅接受 true/false，缺省为 false；true 要求已启用认证和资产。个人库同时启用时，启动额外只读核验删除回执及冻结批次迁移，缺结构拒绝启动，不在启动时改表。需先备份并显式运行 `pnpm personal-library:migrate --apply`（历史回收结构沿用资产扩展迁移）。

**开放条件仍由统一资产库 PRD 约束**：必须先核实本期全部已上线消费者的持久引用保护，开关本身与单次审计零缺口均不构成覆盖证明。当前全量消费者对账尚未完成，业务环境保持缺省关闭；隔离回归夹具仅对已知的合成消费方显式启用。开启逻辑删除不自动开放彻底删除、清空或到期任务；这些能力另由 `MIO_ASSET_LIBRARY_RECYCLE_ENABLED=true` 控制，缺省 false，true 要求逻辑删除开关已经开启。两个开关均不开放 COS 物理删除。

## POST /api/v1/asset-history/deletions

身份：登录 Cookie、精确允许的必填 Origin、application/json，正文读取后再次核验同一用户及 sessionId；无 query、no-store。正文上限32768字节，读取超时10秒。

输入：严格为 `{requestId,items:[{historyId,revision}]}`，requestId 和 historyId 为 UUID v4，1–100项，拒绝重复逻辑身份及额外字段；revision 为无前导零的非负十进制字符串，至多9223372036854775807。缺省关闭时返回409 `DELETION_DISABLED`，不读取或写入删除数据。

成功：200 `{items:[{batchId,kind:"history",historyId,memberCount:1,deletedAt,expiresAt}]}`，按输入顺序为每条历史创建一个开放批次及冻结成员。时间来自取得锁后的数据库时钟，`expiresAt=deletedAt+interval '30 days'`，数据库保留完整时间精度。

同账号、同接口作用域、相同requestId和相同有序身份/版本回放原响应；异输入409 `REQUEST_CONFLICT`。即使之后已恢复，回放旧删除请求也只返回旧回执，不再删除。不同requestId需校验当前revision。事务沿个人库owner锁，媒体和输出按稳定ID顺序锁定，再锁历史；锁等待5秒、单条SQL10秒上限，故障整批回滚。

错误：400 `BODY_INVALID/QUERY_INVALID`，401 `UNAUTHORIZED`，403 `ORIGIN_REQUIRED/ORIGIN_DENIED`，413 `BODY_TOO_LARGE`，415 `JSON_REQUIRED`；409 `DELETION_DISABLED/REQUEST_CONFLICT/REVISION_CONFLICT/SOURCE_NOT_FOUND/RECYCLE_CONFLICT`，503 `DELETION_UNAVAILABLE`。不存在、他人、已删或原件非ready/raw统一SOURCE_NOT_FOUND，不返回部分结果。永久墓碑或已有开放批次身份冲突拒绝整批。

副作用：同一事务写入冻结回收批次和回执、隐藏历史并递增revision。仅改变逻辑可见性，不修改原完成时间、来源、输出身份、作品引用、个人副本、原件或派生媒体，不写永久墓碑。

## POST /api/v1/personal-library/deletions

身份：同历史删除的Cookie、Origin及正文读取后同用户同会话规则；开关缺省关闭，个人库未启用返回404。无query，JSON上限32768字节，no-store。

输入：严格为 `{requestId,items:[{kind:"file",libraryItemId,revision}|{kind:"folder",folderId,revision}]}`，1–100项，UUID与revision、幂等规则同历史删除。拒绝重复显式身份、虚拟根及客户端自报assetId/路径/owner。

复用移动/复制的活动目录校验与子树展开，校验每个显式版本及完整活动祖先；父子同选只保留最外层根，按输入顺序返回根批次。每次最多1000个展开文件及目录，超限409 `SUBTREE_LIMIT_EXCEEDED`，不截断。更早独立删除的子项仍属于原批次，不吞并、不重置期限、不随父批恢复。

成功：200 `{items:[{batchId,kind:"file"|"folder",libraryItemId|folderId,memberCount,deletedAt,expiresAt}]}`，memberCount包括根及全部冻结成员。恢复复用 `/api/v1/recycle-bin/restores` 的原位置、重名与回根规则。

错误：通用400/401/403/409/413/415/503同历史删除。显式文件/目录不存在或无权访问409 `ITEM_NOT_FOUND/FOLDER_NOT_FOUND`；缺失或错绑精确个人持有409 `REFERENCE_PROTECTION_REQUIRED`，已有冻结批次重叠409 `RECYCLE_CONFLICT`；超限409 `SUBTREE_LIMIT_EXCEEDED`；任何失败整批拒绝。

副作用：每个根建立一个开放批次，冻结当时全部活动成员身份、名字、父目录、深度和assetId，原子设置相同deletedAt并递增成员revision，写入独立个人删除回执。删除保留每个文件精确的 `personal-library-item/source` 持有；全部原件、其他独立副本、业务持有和画布文档保持原样。

## POST /api/v1/recycle-bin/purges

身份：本人登录 Cookie、精确允许的必填 Origin 和 application/json；正文读取后复核同一用户与 sessionId。无 query，no-store，JSON 最多 32768 字节。

输入：严格 `{requestId,batchIds}`，两个字段必填。requestId 与 batchId 为 UUID v4，batchIds 为 1–100 个不重复身份；混合历史、文件、文件夹批次可同事务提交。个人冻结成员总量最多 1000，超出返回 RECYCLE_MEMBER_LIMIT_EXCEEDED，应拆批。

成功：200 `{items:[{batchId,kind,memberCount,purgedAt}],physicalDeletion:false}`。items 按输入顺序。仅可终结本人 open 批次；历史写入独立永久去重墓碑，清除历史展示名称及来源快照，延迟产出回调和对账重放均不复活。保留逻辑身份、冻结成员及关系元数据供外键和幂等核对；个人文件仅释放精确 personal-library-item/source 持有，不释放任何其他副本或作品位置。终结后不能恢复。

错误：400 BODY_INVALID/QUERY_INVALID，401 UNAUTHORIZED，403 ORIGIN_REQUIRED/ORIGIN_DENIED，415 JSON_REQUIRED，404 RECYCLE_NOT_FOUND（含他人身份）；409 REQUEST_CONFLICT/RECYCLE_CONFLICT/RECYCLE_MEMBER_LIMIT_EXCEEDED；503 RECYCLE_UNAVAILABLE。终结开关未启用时插件不注册本组新路由，未匹配请求仍受宿主 Origin 规则约束；能力接口明确 false。任何成员不一致均整批回滚。

副作用：同 owner/接口 requestId 持久回放相同有序输入的原回执，异输入冲突。使用与删除/恢复一致的 owner 锁、按资产/输出/逻辑身份稳定排序行锁；锁等待5秒、单条SQL10秒。与恢复、清空、到期互斥。只改变逻辑批次、墓碑和所选个人持有，不读取、修改或删除 COS 字节；physicalDeletion 固定 false，不等于物理 GC 已完成。

## POST /api/v1/recycle-bin/empty

身份：同 purges 的 Cookie、Origin、JSON 与读取后会话复核。

输入：严格 `{requestId}`，UUID v4，无 query。

成功：202 OperationView：`{operationId,kind:"recycle-empty",state,totalCount,processedCount,failedCount,physicalDeletion:false,createdAt,completedAt,errorCode,failures}`。state 为 pending/processing/succeeded；数量均按顶层批次计数，含文件夹全部冻结成员。failures 最多20项 `{batchId,code}`，failedCount 为当前待重试的失败批次数，不冒充已完成。空快照直接 succeeded。

错误：400 BODY_INVALID/QUERY_INVALID，401/403/415 同 purges，503 RECYCLE_UNAVAILABLE；关闭时不注册路由。

副作用：受理事务沿 owner 锁冻结当时所有开放批次，含尚未加载的页面和已到期批次，批次变为 emptying；此刻即禁止恢复，后续新删除不扩大快照。同 requestId 返回同一 operationId 的当前状态，绝不重新展开。持久后台每10秒有界处理最多20个清空批次及20个到期批次，每批终结与进度同事务提交；崩溃回滚当前批，服务启动后继续未完成快照。失败保留原范围和错误，清空成员5分钟后重试，到期失败1小时后重试；不静默跳过或标记成功。只读查询不驱动清理。

## GET /api/v1/operations/{operationId}

身份：仅操作所有者 Cookie 可查；GET 可省略 Origin，携带时精确匹配允许来源，no-store。

输入：operationId 为本地 UUID v4，无 query。

成功：200 上述 OperationView；状态与成员统计在一个只读 repeatable-read 快照读取。前端仅按账号/环境保存操作ID、公共状态与计数，刷新后查询原操作，自动轮询最多30次，随后可手动续查。切换账号、会话或环境中止旧请求。

错误：404 OPERATION_NOT_FOUND（含他人、缺失或非法ID），400 QUERY_INVALID，401/403 同共同规则，503 RECYCLE_UNAVAILABLE；关闭时不注册路由。

副作用：只读，不重新受理、不推进任务、不签发媒体地址。恢复、终结及到期不会破坏已有作品引用。30天是否到期以锁后数据库时钟判断；到期终结为 expired 并保留永久历史墓碑。初始部署须显式执行资产扩展与个人库迁移，启动只检查结构；当前业务开关仍关闭，完整消费者引用核对、全量CI、真实COS联合验收及物理GC继续单独跟踪。
