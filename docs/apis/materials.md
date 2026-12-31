# 素材库 HTTP 契约

[API 导航](index.md)；需求与分期见[素材库 PRD](../tasks/onelink-material-library/prd.md)。当前包含素材管理、同步、读取与删除、图片与视频核验及登记，以及按配置启用的真人认证会话。Seedance 支持在适用视频路由引用本人有效的认证素材。

注销关闭旧号的本域异步写入，按批清理素材、分组、操作、在途视频引用及认证会话的本地映射；认证会话与在途引用计入剩余量，未清空时继续下一批并保留被引用的分组，全部清空后才记录本域完成。先确认确切资源定位与持有释放，再移除映射。远端供应商素材删除／撤销仍遵循上述独立授权，注销不自动扩大到远端级联。见[永久注销](../auth.md#永久注销与清理)。

## 本域共同约定

显式设置 `MIO_MATERIALS_ENABLED=true`，配置认证、供应商和 `MIO_ASSETS_DATABASE_URL`，先迁移 assets，再执行 `pnpm materials:migrate --apply`（本地 `pnpm migrate:dev materials --apply`）。素材域独立持池；仅素材管理且所有 COS 字段缺省时不注册资产 HTTP；任一 COS 字段出现则沿既有资产完整配置校验，部分配置失败。同一素材迁移建立 `mio_material_references` 并升级既有图片库，保留存量图片和在途引用。启动只读核查各表、绑定表的精确部分唯一索引和 `image`／`video` 类型约束。缺结构或约束时启动报告错误。未启用时不注册本域。真人认证使用[管理配置](admin.md#get-apiv1adminsettingsmaterial-auth)，无管理记录时才使用部署值 `MIO_MATERIALS_PUBLIC_BASE_URL`（可达 HTTPS origin，可含非默认端口，无用户信息、路径、query 或 fragment）。未开放管理路由的实例在启动时检查供应商库是否已有管理配置表，有表时同样读取管理配置。无管理配置表且无部署入口时不注册认证端点。不得从请求 Host 或既有生产认证域推导。执行当前 `materials:migrate` 显式增量建立会话表、审计列、公网入口列和可空的 `error_message` 列。已有会话的错误说明默认为空。已有管理配置表或指定部署入口时，启动只读核验该表的列、owner/requestId 唯一约束、owner/group 复合 FK 及到期清理索引。已有会话表时，素材服务的到期清理也覆盖关闭认证入口的运行环境。

身份仅来自登录 Cookie，资源按 owner 查询；服务 Bearer 不授予用户身份。写入要求允许的精确 Origin 和 `application/json`，GET 提供 Origin 时也须匹配；OPTIONS 无需登录但须允许 Origin。JSON 为对象、8192 字节、10 秒，拒绝额外字段，读取正文前完成单次会话鉴权。响应均 `no-store`、`X-Request-Id`；错误 `{error:{code,message,requestId}}`。常见错误为 400 BODY_INVALID/QUERY_INVALID/CURSOR_INVALID、401 UNAUTHORIZED、403 ORIGIN_DENIED/ORIGIN_REQUIRED/PROVIDER_RESOURCE_FORBIDDEN、404 NOT_FOUND/MATERIAL_NOT_FOUND、405 METHOD_NOT_ALLOWED、408 BODY_TIMEOUT、413 BODY_TOO_LARGE、415 JSON_REQUIRED、409 REVISION_CONFLICT/IDEMPOTENCY_CONFLICT/MATERIAL_BUSY/MATERIAL_GROUP_NOT_READY/RESOURCE_IN_USE/PROVIDER_UNAVAILABLE/UPSTREAM_RESOURCE_COLLISION、429 MATERIAL_QUERY_LIMITED（`Retry-After: 4`）、503 MATERIAL_UNAVAILABLE/PROVIDER_UNAVAILABLE/UPSTREAM_RESULT_UNKNOWN/UPSTREAM_RESPONSE_INVALID/UPSTREAM_REJECTED/UPSTREAM_RATE_LIMITED。

已登录接口的 `error.message` 和本人认证会话的 `errorMessage` 可返回经脱敏清洗的上游错误说明。仅提取匹配的火山方舟 OpenAPI 信封中的 `ResponseMetadata.Error.Message` 或 OneLink 网关直接拒绝时的 `error.message`。说明按纯文本展示，超过 300 个 Unicode 码点时保留前 300 个并追加省略号“…”。没有可公开的说明时，同步错误的 `message` 回退到 `code`，会话的 `errorMessage` 为 `null`。错误说明可保留供应商附带的请求编号。不得返回完整上游原始响应、密钥、Token、密文、上游资源 ID（`group-*`、`asset-*`）或签名 URL。公开手机回调页仅返回固定脱敏 HTML，不展示上游错误说明。

`GroupView={groupId,type,name,authStatus,state,revision,materialCount,coverMaterials,lastSyncedAt,lastSyncStatus,lastSyncErrorCode}`；type 为 real/aigc，authStatus 为 verified/not_applicable，state 为 creating/ready/unknown/deleting/deleted/failed，lastSyncStatus 为 running/succeeded/failed/null。`MaterialView={materialId,groupId,sourceAssetId,assetType,name,state,revision,lastSyncedAt,errorCode,errorMessage,pollAfterMs}`，assetType 为 image 或 video，state 为 registering/processing/active/rejected/unknown/deleting/deleted/failed；remote-only 来源 sourceAssetId 为 null，当前无预览 URL，processing 的 pollAfterMs 为 4000，其他为 0。`OperationView={operationId,kind,state,resultLocalId,errorCode,errorMessage,pollAfterMs}`，kind 只允许 create_group/register_material/delete_material_upstream/delete_group_upstream，state 为 creating/deleting/succeeded/failed/unknown，creating/deleting 的 pollAfterMs 为 3000，其他为 0。unknown 建组或素材登记已保存确切上游 ID 时可通过原 operation 精确复核恢复；无 ID 须人工核对，不能换 requestId 自动重发。

本人操作和关联素材的 `errorMessage: string | null` 仅保存确定失败的公开原因。结果未知、重试、成功或同步取得新的素材状态会清除对应旧说明。审核状态没有具体说明时沿用状态和错误码。视频核验时，明确的上游拒绝可随 `MATERIAL_VERIFICATION_UNAVAILABLE` 返回公开说明；资源不存在或非活跃仍为 `MATERIAL_NOT_ACTIVE`。

`coverMaterials` 为只读数组，每项仅含本地 `materialId` 和 `assetType`（`image` 或 `video`）。`ready` 组先按 `created_at DESC, id DESC` 取最近两条未删除素材，再按原顺序保留其中 `active` 的项，不用更早的素材补足。其他组状态均返回 `[]`。`materialCount` 仍统计组内所有未删除素材。

本地 PG 是组归属唯一权威，严禁枚举上游共享组池或按名称认领。逻辑组和素材只保存本地身份与 `source_asset_id`，线路身份及上游 ID 只保存在线路绑定表。组绑定的状态为 creating/ready/unknown/invalidated/deleted，资产绑定的状态为 certifying/processing/active/rejected/failed/unknown/invalidated/deleted。绑定只按 `(group_id,supplier_id)` 或 `(material_id,supplier_id)` 保持一个未失效实例，并按供应商和上游 ID 做部分唯一约束。凭据轮换保留本地归属和绑定历史，当前 Key 的 `asset_supplier_id` 决定新出站线路；同线换 Key 不改变本地素材身份。资源 403 不拒绝整个 provider，也不删除资源。`GetAsset` 和 `DeleteAsset` 只有带 `ResourceNotFound` 或 `NotFound.asset_id` 的精确 404 才表示资产不存在，`GetAssetGroup`、`DeleteAssetGroup` 和 `CreateAsset` 只有带 `ResourceNotFound` 或 `NotFound.group_id` 的精确 404 才表示组不存在。网关直接返回的裸 404 或不匹配 Action 的 404 按 503 `UPSTREAM_REJECTED` 处理，不能据此删除本地素材。

### 视频生成中的认证素材引用

Seedance `full` 模式可以按[视频生成 HTTP 契约](compute.md#post-apiv1generationsvideos)引用本人有效的认证图片和视频。受理阶段只核验 owner、本地 active 状态、真实组认证状态、模式能力和输入限额，并写入三列全空的在途引用，不读取旧线路 ID，也不因 `source_asset_id` 为空而拒绝本地 remote-only 引用。执行器在 `ready` 阶段首次读取一次 `/v1/key/suppliers`，严格冻结单一 `supplierId` 和 60 秒图片准备窗或 120 秒视频准备窗。缺少线路配置、选中自营 `-1`、线路不支持素材库、模型线路不一致或真人组没有目标线路 ready 绑定时，任务直接 failed 并释放引用。

准备阶段按 materialId 去重并行处理缺口。已有 active 绑定只做一次 GetAsset 探活，processing 或带上游 ID 的 unknown 绑定按 PostgreSQL `next_query_at` 做 3 秒单飞节流。精确 404 只允许一次自愈，失效绑定标记 invalidated 后在同一准备窗内重建目标线路组和资产。缺少本地原件的 remote-only 素材返回 MATERIAL_REMOTE_ONLY_CANNOT_HANDOFF。certifying 占位使用 75 秒租约，CreateAsset 未取得 ID 前的失败清理占位，发包后不确定结果保留 unknown，禁止盲目重发。未就绪时以 3 秒延迟退槽，准备窗超时以 MATERIAL_PREP_TIMEOUT failed。

准备完成后，提交事务重新锁定 active 绑定，回填 `mio_material_references` 的 `(supplier_id,upstream_group_id,upstream_asset_id)` 和 `command.certifiedImages`，随后才进入 submitting。`material_prep` 只存执行行，不写 checkpoint。漫剧角色主体仍只允许 active 图片，画布和复制继续按本地素材类型与节点类型核验。

直接受理在任务事务中建立在途引用。画布与漫剧先按同一请求身份预留，原生视频任务接管后由确定终态释放。已确认未提交的任务也会释放，回执或上游终态未知时继续持有。素材删除及确认为级联的组删除遇到在途引用时返回 409 RESOURCE_IN_USE。释放后，已完成的视频资产和历史沿各自位置持有。

## POST /api/v1/materials/groups

身份：当前登录用户。

输入：`{requestId,type:"aigc",name}`；requestId 为小写 UUID v4，名称为 1–100 个 Unicode 字符、非全空白且无控制字符。真人组只由后续认证流程生成。

成功：201 `{group:GroupView,operation:OperationView}`；同请求既有操作或未取得确定成功时为 `{operation:OperationView}`，确定成功 201，其他 202。202 仅表示已持久记录，必须检查 operation.state；failed 不代表远端成功。

错误：同 owner/操作/requestId 异输入 409 IDEMPOTENCY_CONFLICT；未启用账号凭据 409 PROVIDER_UNAVAILABLE。已持久操作后的远端拒绝记录 failed，超时、非法响应、全局 ID 碰撞或成功响应后数据库失败记录 unknown，通过操作视图查询。其余见共同约定。

副作用：先在同一短事务中登记 creating 组及不可逆操作，再调用固定 CreateAssetGroup 一次；按原租约提交组映射和操作终态，不自动重试外部创建。重复同输入只读回本人原操作。

## GET /api/v1/materials/groups

身份：当前登录用户。

输入：可选 `type=real|aigc`、不透明 `cursor`、`limit`（默认 20、1–100），参数不得重复。

成功：200 `{items:GroupView[],nextCursor:string|null}`，按 createdAt/id 降序；列表仅返回 `ready` 与 `deleting` 分组，`creating`、`unknown`、`failed` 和本地已删除组不出现，`deleting` 组的 `coverMaterials` 为空。分页游标保留数据库微秒精度。未确认建组仍通过 `GET /api/v1/materials/operations/{id}` 恢复。同步租约到期后，列表和详情立即按数据库时间报告 `lastSyncStatus=failed`、`lastSyncErrorCode=MATERIAL_SYNC_LEASE_EXPIRED`，保留最近成功的 `lastSyncedAt`。无需发起新的同步来结束旧状态。

错误：参数或游标非法 400；其余见共同约定。

副作用：在同一条本地 PG 查询中读取分组、素材计数和封面，不解密、不联网，不逐卡同步。

## GET /api/v1/materials/groups/{id}

身份：组所有者。

输入：本地小写 UUID v4，无查询参数。

成功：200 GroupView。各入口返回的 `materialCount` 为本人该组未删除的本地素材数。

错误：他人或已删除组统一 404 MATERIAL_NOT_FOUND；其余见共同约定。

副作用：只读本人本地组、素材计数和封面，不解密或联网。

## PATCH /api/v1/materials/groups/{id}

身份：组所有者。

输入：`{revision,name}`；revision 为当前正整数，名称限制同建组。

成功：200 已同步远端确认的 GroupView，revision 增加。

错误：旧 revision 409 REVISION_CONFLICT；在途租约 409 MATERIAL_BUSY；超时/未知结果明确失败，不返回假成功；其余见共同约定。

副作用：原子认领组 revision/租约，事务外通过 GetAssetGroup 核验权限，再调用 UpdateAssetGroup，租约仍有效且组仍 ready 时落本地名称。失败保留既有名称，并在本次 HTTP 响应报告错误。改名沿用组级互斥，保留同步时间、摘要和游标；迟到响应不能覆盖后续结果。无异步 operationId。

## POST /api/v1/materials/groups/{id}/sync

身份：组所有者。

输入：`{cursor?:string}`；首次省略，后续使用返回的十进制 1 基页码字符串。

成功：200 `{group:GroupView,syncedCount,nextCursor:string|null}`，每次最多 100 项；摘要直接包含最近同步状态。

错误：组租约被占用，或认领、提交时组内仍有创建中或结果未知的素材登记，返回 409 MATERIAL_BUSY。越组响应或非法信封 503 UPSTREAM_RESPONSE_INVALID；ID 与他人/其他组冲突 409 UPSTREAM_RESOURCE_COLLISION；租约过期/替代 409 MATERIAL_OPERATION_SUPERSEDED；其余见共同约定。

副作用：组租约内事务外核验 GetAssetGroup 并调用一页 ListAssets，强制非空 `Filter.GroupIds:[id]`、PageNumber/PageSize、每调用 20 秒及响应 2 MiB 上限。每项 GroupId 二次核验，`AssetType: "Image"` 或 `"Video"` 保存为对应真实类型。申请组租约和提交该页时都在组行锁下检查同组 register_material 操作。若有 creating 或 unknown，整页不导入，防止把刚在上游创建、尚未绑定本地 ID 的素材重复导入。提交时同一事务重验租约并写入素材与同步摘要。单页缺失不删除，本地墓碑及登记或删除未收束的素材不被覆盖，包括操作结果仍 unknown 的素材。组同步负责组同步摘要、时间及游标，后续组操作接手租约时只收束先前已过期的同步。无异步 operationId。

## POST /api/v1/materials/groups/{id}/materials

身份：当前登录用户，且为 ready 组与 ready 原件所有者；真人组须 verified，AIGC 组为 not_applicable。当前账号凭据须启用且未 rejected，无模型或目录依赖。

输入：`{requestId,assetId,name?}`；requestId/assetId 为小写 UUID v4，仅接受本人 ready 的 JPEG、PNG、WebP 图片（含支持的已登记 derived 图片），或 `video/mp4`、`video/quicktime` 原件。服务依据资产 MIME 判定类型。拒绝音频、URL、上游 ID、owner、桶及对象键。可选名称为 1–100 个 Unicode 字符且无控制字符，省略时保留空展示名。

成功：201 `{material:MaterialView,operation:OperationView}`；CreateAsset 返回仅表示登记成功，素材先 processing，之后按 pollAfterMs 刷新。已有操作读回 `{operation}`，未确认成功为 202；同 owner/requestId 同输入不重复创建，异输入 409 IDEMPOTENCY_CONFLICT。

错误：本实例图片读取与解码已达 3 个并发，或存在针对整组的在途或未知操作时，返回 409 MATERIAL_BUSY。图片满额时在读取原件前直接拒绝，不排队、不自动重试；未配置资产读取 409 MATERIAL_REGISTRATION_UNAVAILABLE；原件不存在/非本人或非 ready 为 404 ASSET_NOT_FOUND；单文件超限/类型非法 400 ASSET_INPUT_INVALID，图片内容损坏、尺寸比或像素预算非法为 400 MATERIAL_IMAGE_INVALID，视频容器签名不符为 400 MATERIAL_VIDEO_INVALID；ETag/长度变化 409 ASSET_SOURCE_CHANGED/ASSET_SIZE_MISMATCH；其余同共同约定。PNG 按当前解码器主图核验；带 APNG 扩展仍作为普通 PNG 提交完整原件，不新增专门支持、拒绝或静态化，不承诺所有动画帧已验证；最终审核由上游处理。

副作用：先按 owner/requestId/input 查询既有操作。仅图片从开始读取前到解码结束占用并发名额，视频前缀读取、组查询、签名、CreateAsset 与提交均不占用。签名前复核本人 ready 和 raw HEAD，签发固定 raw 的 600 秒 GET，无 attachment，保留 STS 编码。短事务锁定本人组，复核 ready、上游组身份和真人认证，检查 target_material_id IS NULL 的组级 creating、deleting、unknown 操作。登记不占用组同步租约，也不被其他素材的操作阻塞。保存素材 registering、受控原件摘要与原操作意图后，每笔新操作独立发一次 CreateAsset，可并行出站。按原操作租约和组身份提交结果。签名 URL 不持久化。已知 ID 的提交失败按原操作做精确 GetAsset 与组核验恢复，无 ID 时保留 unknown 供人工核对。

图片单原件最多 20 MiB。冻结 rawKey 和 raw ETag，经 If-Match 条件全量读取并核对实际长度与 SHA-256，使用纯 sharp 真实解码校验每帧宽高 300–6000、宽高比 0.4–2.5、可解码多页累计最多 36M 像素。单解码通过原生输出管线执行 15 秒处理预算，在原生调用前后检查服务取消，待本次原生工作收束后释放图片名额。WebP 使用 frame pageHeight。图片发送 `CreateAsset(AssetType: "Image")`，超时为 20 秒。

视频单原件最多 50 MiB。HEAD 核对实际长度和 raw ETag，使用 If-Match 和范围读取至多 1 KiB，比对 MP4 或 MOV 容器签名。时长、像素和编码由上游验证。视频发送 `CreateAsset(AssetType: "Video")`，超时为 60 秒，组与素材查询仍为 20 秒。上游同步 HTTP 400 收束为操作 failed，错误为 UPSTREAM_REJECTED，保留本地资产与 COS 原件。通用资产上限为 1 GiB，视觉输入上限为 10 MiB。

## GET /api/v1/materials/groups/{id}/materials

身份：组所有者。

输入：可选不透明 cursor 和 limit（默认 20、1–100）；参数不得重复。

成功：200 `{items:MaterialView[],nextCursor:string|null}`，按 createdAt/id 降序且排除本地墓碑。

错误：他人或已删除组统一 404 MATERIAL_NOT_FOUND；其余见共同约定。

副作用：只读本地本人组与素材，不解密或联网。

## GET /api/v1/materials/items/{id}

身份：素材所有者。

输入：本地小写 UUID v4，无查询参数。

成功：200 MaterialView；remote-only 素材 sourceAssetId 为 null，当前不签发其远端预览。

错误：他人或已删除素材统一 404 MATERIAL_NOT_FOUND；其余见共同约定。

副作用：只读本地本人素材，不解密或联网。

## POST /api/v1/materials/items/{id}/refresh

身份：素材所有者。

输入：正文 `{}`，无查询参数。

成功：200 MaterialView。单项刷新、组同步和已知远端 ID 的登记恢复保留实际 `assetType` 并按同一状态规则投影。`Active` 为 active，`Processing`/`Pending` 为 processing，`Rejected` 为 rejected，`Failed` 为 failed 并附固定 `UPSTREAM_MATERIAL_FAILED`。其他状态为 unknown。历史 `unknown` 记录若保留确定的 `Failed` 观察且无本地操作错误，读回显示 failed。仅精确 GetAsset 404/ResourceNotFound 且 GetAssetGroup 权限核验成功后可返回 deleted。

错误：目标素材正在登记、删除或自身操作未收束时返回 409 MATERIAL_BUSY，迟到结果返回 409 MATERIAL_OPERATION_SUPERSEDED；持久冷却内 429 MATERIAL_QUERY_LIMITED/Retry-After:4；403 保留本地资源与 provider 状态；其余见共同约定。

副作用：刷新不占用组同步租约。按单条素材在出站前原子更新 next_query_at，持久冷却 4 秒，失败与重启不清除。同组不同素材可同时刷新，也可与登记和组同步并行。只查询当前已知组和素材，每个请求至多各一次 Get。提交事务内重验本人组仍为 ready 且上游组身份一致，按素材身份和原 revision 条件更新，迟到结果不能覆盖新版本或复活墓碑。

## POST /api/v1/materials/items/{id}/delete

身份：素材所有者。

输入：`{requestId,revision,scope:"local"|"upstream"}`；requestId 为小写 UUID v4、revision 为当前正整数。

成功：local 为 200 `{material:MaterialView}`（state=deleted）；upstream 为 `{operation:OperationView}`，succeeded 200，其余 202，须检查操作 state。

错误：旧 revision 409 REVISION_CONFLICT；在途登记/删除/组租约或未收束操作 409 MATERIAL_BUSY；同远端删除 requestId 异输入 409 IDEMPOTENCY_CONFLICT；其余见共同约定。

副作用：local 不调用 OneLink，在同一事务保留本地墓碑，将该素材的所有线路资产绑定标记 deleted，并释放本地 `source_asset_id` 持有。upstream 先写操作事实，再使用当前 Key 的 supplier 绑定核验单资源权限并调用 DeleteAsset，一次不自动重发；确定成功后同事务提交墓碑与操作终态，超时保持 unknown。当前 Key 未配置、已禁用、返回 401 或没有当前线路绑定时，直接完成本地全线墓碑并释放原件。403、429、503、超时和其他未确认结果保留本地素材并返回显式错误。

## POST /api/v1/materials/groups/{id}/delete

身份：组所有者。

输入：`{requestId,revision,scope:"local"|"upstream",confirmCascade?:boolean}`，requestId 和 revision 限制同素材删除。仅组的 `scope:"upstream"` 可提交 `confirmCascade`，缺失或 `false` 表示未确认。其他动作提交该字段或提交非布尔值返回 400 BODY_INVALID。

成功：local 为 200 `{group:GroupView}`（state=deleted）。upstream 返回 `{operation:OperationView}`，succeeded 为 200，其余为 202。已受理的同 requestId、组、revision 和确认意图返回原操作。`resultLocalId` 在成功后为目标组 ID。

错误：未确认的 upstream 在本地有未删除成员或远端组仍存在时返回 409 RESOURCE_IN_USE，local 在本地有未删除成员时同样拒绝。在途操作、租约、组状态及 revision 校验对确认删除同样适用。首次组查询、组权限或凭据错误直接返回对应错误。同一远端删除 requestId 改组、revision 或确认意图返回 409 IDEMPOTENCY_CONFLICT。其他见共同约定。

副作用：local 仅在本地空组条件满足时留组墓碑，不调用 OneLink。upstream 以当前 supplier 绑定的组 ID 做精确 `GetAssetGroup`。未确认请求须通过本地空组检查，且该查询精确返回 HTTP 404 `ResourceNotFound`，才受理并落本地组墓碑。精确不存在回执须符合固定信封且缺省 Result 或带空 Result。明确提交 `confirmCascade:true` 授权永久删除指定远端组及供应商执行时的全部成员，包括本地未同步、已本地移除及确认后并发新增的成员。已确认删除在出站前持久化操作意图、目标、凭据版本和输入摘要。若组仍存在，仅对目标发一次 `DeleteAssetGroup`。回执 `Result.Id` 须与目标相符，回执 `Result:{}` 则仅在精确查询目标确认不存在后收束。当前 Key 未配置、已禁用、返回 401 或没有当前线路绑定时，直接完成本地全线墓碑并释放原件。403、429、503、超时、身份不符、协议不明或本地提交失败都保留组和成员并返回显式错误或 unknown。确认成功后，在一个事务中更新目标组、本地已知成员墓碑、所有线路绑定和操作终态。现有墓碑及历史、其他组和 COS 原件保留。撤销真人授权须经第三方平台单独办理。

## GET /api/v1/materials/operations/{id}

身份：操作所有者。

输入：本地小写 UUID v4，无查询参数。

成功：200 OperationView；expired creating/deleting 租约转 unknown，同事务保留实体未知事实。unknown create 在已保存确切上游 ID 时由当前 owner 凭据执行单资源 GetAssetGroup，确认存在后按原操作输入/双租约在同一事务补映射并收束 succeeded；无 ID 则需人工核对远端残留，不全池查找或重发。

错误：他人操作统一 404 MATERIAL_NOT_FOUND；其余见共同约定。

副作用：本地读取并收敛到期操作；CreateAssetGroup/CreateAsset 已返回合法 ID 但提交失败时，ID/RequestId 只保留于受限操作快照和审计，不能重发。已知建组/素材登记或远端删除的 unknown 由 5 秒持久冷却、操作/组双租约认领，最多执行本次必要的 GetAssetGroup/GetAsset 复核。恢复前重新读取当前 Key 的 supplier，并要求等于 protocol_snapshot.supplierId。已知建组确认存在才同事务发布 ready/succeeded；已知素材登记经当前组和 GetAsset 核验后按真实上游状态发布素材并收束 succeeded。远端删除须精确查询原资源收到 HTTP 404 `ResourceNotFound` 才收束 deleted/succeeded。准备态 `material_prep` 不进入 checkpoint，也不参与视频恢复。组操作按受理时的确认意图处理成员墓碑，历史未确认操作继续依赖本地空组检查。建组 403/404、删除仍存在或状态未知继续 unknown。恢复只查询原资源。

## POST /api/v1/materials/auth-sessions

身份：当前登录 Cookie 用户，要求精确允许 Origin 与 JSON。

输入：`{requestId,source:"materials",returnTarget:"materials"}`；小写 UUID v4，拒绝额外字段、任意 URL/owner/上游身份。相同本人 requestId/输入读回原会话，异输入 409 IDEMPOTENCY_CONFLICT。

成功：201 AuthSessionView（pending/completed），未取得确定就绪为 202 原视图；`AuthSessionView={sessionId,state,expiresAt,pollAfterMs,errorCode,errorMessage,launchUrl?,groupId?,originChanged?}`，state 为 creating/pending/verifying/completed/failed/expired/unknown，非终态 pollAfterMs 3000。pending 或 unknown 有创建证明密文且能确定原入口时返回原 HTTPS launchUrl；无 token 的 unknown 不提供重建/launch 权限。仅 pending 且当前已启用的域名不同于原入口时，读取或恢复返回 `originChanged:true`，允许本人确认后另开新请求。迁移前无入口快照的旧会话不重新拼接二维码，已有链接仍可继续回跳和核验；当前可新建时，旧 pending 提供相同的手动重录提示。

会话保留 `errorCode: string | null`，新增 `errorMessage: string | null`。创建时网关明确拒绝（例如 HTTP 400）返回 202 和 `failed`，网关超时（408）或 5xx 返回 202 和 `unknown`。本人可用原请求或会话编号读回错误说明。会话创建成功、认证完成、过期或租约失效收敛时清空旧说明。

错误：管理域启用但未配置或明确关闭时，新建返回 409 MATERIAL_AUTH_DISABLED，不发起上游调用。读取配置失败返回 503 MATERIAL_UNAVAILABLE，不回退至环境值；出站前账号凭据不可用时返回 409 PROVIDER_UNAVAILABLE。OneLink 网关返回 401 时，已创建的会话记录 PROVIDER_UNAVAILABLE，同步调用返回 503 PROVIDER_UNAVAILABLE。其余见共同约定。创建已发后超时/PG 失败保留 unknown，无自动第二次 Create；若有效返回证明已获得，fallback 保存原会话可恢复密文，fallback 同样失败或未得 token 则人工核对，不伪造恢复。

副作用：按本人 requestId 恢复已有会话；新建时读取一次公网入口，与 creating 意图、owner、凭据版本、固定协议和 20 分钟期限一并持久化，再单次 CreateVisualValidateSession。二维码与回跳使用同一快照。会话独立于 operations 表；H5Link 与 BytedToken 用 provider 同部署主密钥 AES-256-GCM 五元组加密，AAD 固定材料会话用途+owner/session/keyId，与旧凭据用途隔离；另保留 SHA-256 token_digest。经校验的上游 RequestId 在会话表中单独记录，用于单次动作审计，会话仍以本地 id 和原 token 摘要关联。返回/日志不含上游 H5 链接、token、密文或 PII，不创建真人组直到服务端复核通过。

真人会话同时冻结 `supplier_id`。创建和回调核验都读取当前 Key 的 `/v1/key/suppliers`，若 `asset_supplier_id` 改变则返回 MATERIAL_AUTH_SUPPLIER_CHANGED，不把回调结果写入另一条线路。账号注销按认证会话、素材操作、视频引用、资产绑定、逻辑素材、组绑定、逻辑组的顺序分批删除，并以剩余行数决定是否继续。

## GET /api/v1/materials/auth-sessions/{id}

身份：会话所有者，Cookie/Origin 同本域共同约定。

输入：本地小写 UUID v4，无查询参数。

成功：200 AuthSessionView；completed 返回本地 groupId；有密文 unknown 仍可重新打开原 launchUrl，无密文 unknown 显示需核对。模型/目录能力不参与视图读取。

错误：他人会话统一 404 MATERIAL_NOT_FOUND；其余见共同约定。

副作用：未到期且无失效租约时，本人状态和创建幂等读只查一次会话表，列限于状态视图、原入口、密文是否存在以及重放所需摘要。仅 pending 需再读取当前管理配置判断入口是否变更。需要收敛时锁住原会话，再以数据库时刻核对会话期限与 creating/verifying 租约。会话到期转 expired 并清五元组，在会话有效期内失去租约转 unknown 并保留已有恢复证明。查询不解密、不联网。有效期固定为创建后 20 分钟，服务启动及健康运行时每 30 秒最多清理 100 条到期记录。停机期间的后台清理顺延至服务恢复。completed 保留脱敏结果、映射和重放所需 digest，完成事务立即清密文。

## POST /api/v1/materials/auth-sessions/{id}/refresh

身份：会话所有者 Cookie；要求本域原有精确 Origin/JSON。此端点不属于公开手机路径，不通过临时隧道转发。

输入：正文严格 `{}`，本地小写 UUID v4，无 query。不得提交 token、上游会话或 GroupId。

成功：200 AuthSessionView。手机回跳查询超时/断线，或回调页已关闭时，owner 可用原 sessionId 显式复核，不依赖再打开 H5 必定触发回跳；使用存储的原 token 与 owner 当前账号凭据，同一 verify 路径成功后原子完成。completed 重复返回原结果，不查询或创建远端会话。

错误：他人会话统一 404 MATERIAL_NOT_FOUND，且不解密/联网；原 token 未取得的 unknown 为 409 AUTH_RECOVERY_UNAVAILABLE，明确需人工核对；到期 410 AUTH_EXPIRED；共享 3 秒冷却/8 次终生验证 claim/60 秒租约，在途、冷却或预算耗尽 429 AUTH_QUERY_LIMITED/Retry-After:3。缺证保持 unknown，不发第二次 Create。

副作用：显式 owner 恢复可以受控解密并执行必要单资源 GetResult/GetGroup；与公开 complete 复用同一原会话、digest/租约/预算/硬截止/事务终态，公开回调仍须先证明 supplied token digest。GET 状态继续只读本地，无隐式出站；私有恢复不扩大公开 allowlist。

## GET /api/v1/materials/auth-sessions/{id}/launch

身份：无桌面 Cookie/Origin 的公开手机入口，仅精确此路径和 GET；其他素材接口不继承公开放行。

输入：高熵小写 UUID v4，无查询参数，无 returnUrl/Host 推导。

成功：302 至创建时校验过的 `https://ark.volcengine.com/region:cn-beijing/mobile/livenees-face-manage/authorization` 原 H5Link；no-store/no-referrer/CSP，Location 是本次必要手机 launch 权限，不进入日志或公开结果。

错误：不存在 404、expired 410 AUTH_EXPIRED、无可用创建证明/状态 409 AUTH_NOT_READY、解密失败 503 MATERIAL_AUTH_SECRET_UNAVAILABLE、公开处理器最多 4 个在途，超出即 429 AUTH_QUERY_LIMITED/Retry-After:3，不进入 PG；非 GET 405。方法和 query 的失败不触发上游。

副作用：按原会话状态/到期检查后受控解密一次供重定向，不调用远端创建；禁止任意 host/path/open redirect，校验与凭据目的不同的密文不能解开。

## GET /api/v1/materials/auth-sessions/{id}/complete

身份：公开手机 GET 回跳，仅精确此路径；当前无 HMAC 协议，不信任 resultCode 本身。

输入：仅读取必传单值 `bytedToken`（16–512 非控制/空白字符）和可选单值 `resultCode`（1–10 位十进制数字），任一重复即拒绝。含查询串的请求路径不超过 8192 字符。忽略供应商随手机回跳附带的其他参数，包括客户端附带的身份、目标、GroupId 或状态。

成功：200 脱敏固定 HTML；服务端将 supplied token 的 SHA-256 与原会话 digest 常量时间比较，再持久认领会话、用存储的原 token 与 owner 当前启用凭据单次 GetVisualValidateResult，要求合法 GroupId 并经单资源 GetAssetGroup 确认为 LivenessFace，方在同 PG 事务原子新建本人 verified 真人组、完成会话并立即清五元组。completed 合法重放返回原成功，不再查询或造组；固定返回链接 `/materials`。

错误：错误/跨会话 token 400 AUTH_PROOF_INVALID；请求路径超长、支持字段重复或 resultCode 格式无效 400 AUTH_QUERY_INVALID；未完成会话收到非 `10000` 的 resultCode 返回 400 AUTH_RESULT_UNCONFIRMED，保留原会话和查询预算；到期 410。公开槽上限 4、同会话 3 秒持久冷却/60 秒租约、会话生存期最多 8 次验证 claim；在途/冷却/预算耗尽 429 AUTH_QUERY_LIMITED/Retry-After:3，unknown 不被伪造为 failed。403/404/未知响应/组类型不符/跨 owner 上游 ID 碰撞保留 unknown 与脱敏错误，不拒绝整个 provider、不绑定他人组。

副作用：验证出站/结果写入按原会话身份、owner、token digest、clock_timestamp 租约和到期 CAS；迟到结果不能覆盖新终态，实体与完成/清密文在同事务提交。会话审计保留查询结果、核验组各自最近一次经校验的上游 RequestId，覆盖仍有有效会话认领的失败回退。Create 与 callback 不双写 operations；无 token 的 unknown 不自动重建。错误 HTML 与日志不回显 query/token/远端原文，所有响应 no-store/no-referrer。业务验收须核对本人在公开 HTTPS 上从授权页到回跳、落库的完整链路。
