# 画布项目 HTTP 契约

[API 导航](index.md)。当前提供本人项目与画布创建、列表、读取、带版本文档保存，以及本节节点结果、独立媒体持有和重开解析的后端实施契约；归档管理仍沿[画布 PRD](../tasks/canvas-integration/prd.md)后续切片。

需已启用 Mio 认证和完整资产配置，显式执行 `pnpm canvas:migrate --apply` 后设置 `MIO_CANVAS_ENABLED=true`。使用与资产库相同的 `MIO_ASSETS_DATABASE_URL`，为后续 U4 原子导入保留同库事务边界；启动只读检查，不自动建表。迁移预览 `pnpm canvas:migrate` 只输出 SQL，无需凭据或数据库连接。本地环境包装为 `pnpm migrate:dev canvas --apply`。

通用规则：Cookie 取得 owner，所有额外创建/保存字段直接拒绝。允许的精确 Origin 沿认证配置，写入必须有 Origin 与 `application/json`，读取允许省略 Origin；OPTIONS 返回相应允许方法且不读取身份。创建和解析JSON原始体最多8KiB，U4导入POST最多32KiB，文档PATCH和结果POST最多8MiB，均为10秒期限、严格UTF-8，读取后重新验证会话。全部响应no-store，错误沿 `{error:{code,message,requestId}}`，请求追踪ID不等于写入体的操作UUID。

名称和标题按NFC后trim，不为空，最多255UTF-8字节，不含C0/C1控制字符；不截断、不赋予路径语义。UUID为v4，按小写规范化。初始revision为字符串`"0"`，保存后按精确PostgreSQL bigint逐次递增。

## POST /api/v1/canvas-projects

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId,name}`。`requestId` 是客户端稳定 UUID。

成功：201 `{projectId,name,firstCanvasId,revision,createdAt,updatedAt,archivedAt}`，初始 `archivedAt:null`。同一次事务创建真实项目和标题为 `画布1` 的真实空画布。

错误：400 `BODY_INVALID/ID_INVALID/NAME_INVALID/QUERY_INVALID`；409 `REQUEST_CONFLICT`；通用 401、403、408、413、415 及 503 `CANVAS_UNAVAILABLE`。创建路径不接受查询参数。

副作用：项目、首张画布及成功回执同事务提交。按本人、`project-create`、requestId 幂等；同键同规范化输入返回冻结的原响应，同键异参 409，无半项目。响应丢失时沿原键重试。不会登记生成历史、媒体引用或个人库条目，也不调用 COS 或模型。

## GET /api/v1/canvas-projects

身份：登录本人。

输入：可选 `q,cursor,limit`，无其他或重复参数。q 按名称规则规范化后不区分大小写作字面子串匹配，`%/_` 没有通配语义；空 q 应省略。limit 默认 50，1–100。

成功：200 `{items,nextCursor}`，items 为项目元信息；只列活动项目，按数据库创建序号升序。nextCursor 为 null 或不透明签名游标；使用原 q 继续，不在客户端修改。

错误：400 `QUERY_INVALID/NAME_INVALID/CURSOR_INVALID`；通用认证、Origin 和可用性错误。

副作用：只读。游标绑定本人、列表作用域及规范化 q，不授予访问权；分页不冻结全列表快照。

## GET /api/v1/canvas-projects/{id}

身份：登录本人。

输入：项目 UUID，无查询参数。

成功：200 创建响应形状的当前项目元信息，含真实首张入口画布 ID。

错误：400 `ID_INVALID/QUERY_INVALID`；不存在与他人项目统一 404 `PROJECT_NOT_FOUND`；通用认证、Origin 和可用性错误。

副作用：只读。按 ID 的本人详情保留归档元信息，供后续归档重开接入。

## POST /api/v1/canvases

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId,projectId,title}`，目标为本人的活动项目，不接受 document、资产、结果或任务身份。

成功：201 `{id,projectId,title,revision,createdAt,updatedAt,archivedAt}`。新文档独立为空。

错误：400 输入或查询无效；404 `PROJECT_NOT_FOUND`；409 `REQUEST_CONFLICT`；通用认证、Origin、体限制和可用性错误。

副作用：锁定活动项目后，同事务创建画布与回执。按本人、`canvas-create`、requestId 幂等；projectId 也属于输入摘要。重试先返回原回执，再考虑新写入的当前项目状态。项目创建与画布创建的键作用域分别独立。

## GET /api/v1/canvases

身份：登录本人。

输入：必填 `projectId`，可选 `q,cursor,limit`，分页与名称查询规则同项目列表，q 匹配标题。

成功：200 `{items,nextCursor}`，items 为画布元信息，只列该活动项目内的活动画布，按创建序号升序；空匹配返回空 items。

错误：400 输入、游标或查询无效；他人、不存在或已归档项目统一 404 `PROJECT_NOT_FOUND`；通用认证、Origin 和可用性错误。

副作用：单语句快照核对项目与子列表；游标另外绑定项目 ID。不读取文档正文，保留 bigint 序号精度。

## GET /api/v1/canvases/{id}

身份：登录本人。

输入：画布 UUID，无查询参数。

成功：200画布元信息加`document`，为当前已保存原文。新建文档为 `{schemaVersion:1,records:[],businessBindings:[],viewport:{x:0,y:0,zoom:1}}`，不附加旧CreationSession或隐式资产目录；后续布局、草稿、组、参数、关系和视口由PATCH持久化。

错误：400 `ID_INVALID/QUERY_INVALID`；不存在与他人画布统一 404 `CANVAS_NOT_FOUND`；通用认证、Origin 和可用性错误。

副作用：只读，返回持久存储原文。空文档结构已有本地源码依据；正式前端序列化与重开联合验收仍须实际执行。

## PATCH /api/v1/canvases/{id}

身份：登录本人，允许的精确Origin与JSON，读取后复核Cookie身份；目标画布及其项目均须活动。

输入：严格 `{requestId,baseRevision,title?,document?}`，title/document至少一个。baseRevision为规范十进制非负bigint字符串，不接受数字、负号或前导零；上限9223372036854775807。title沿名称规则；document按下述严格图契约，不合并旧字段。无查询参数。

成功：200 `{id,projectId,title,revision,createdAt,updatedAt,archivedAt}`，成功一次仅推进该画布revision一次；响应不重复携带大文档，GET读取当前持久原文。同键重放返回冻结原响应，即使画布已更新到更高版本也不回退文档。

错误：400 `BODY_INVALID/ID_INVALID/NAME_INVALID/REVISION_INVALID/DOCUMENT_INVALID/QUERY_INVALID`；404 `CANVAS_NOT_FOUND`统一隐藏缺失、他人或不可新写入的画布/项目；409 `REQUEST_CONFLICT`或 `REVISION_CONFLICT`，后者额外携带 `error.currentRevision`字符串，保留服务端已保存原稿。超出体限制413 `BODY_TOO_LARGE`，超出节点/输入关系数413 `DOCUMENT_TOO_LARGE`；其余认证、Origin、JSON、超时和可用性错误同创建。版本达到bigint上限也拒绝进一步推进并报告当前版本。

副作用：按本人、目标画布、`canvas-save`和requestId幂等，固定规范化title、baseRevision及文档。先重放原成功回执，再核对新写入的当前资源和版本。短事务先SHARE锁项目、再UPDATE锁画布；不同画布可并行保存，未来归档须等待相关保存。文档/标题/版本/成功回执同事务，任一失败全部回滚，不自动重试或调用外部服务。对象键顺序不改变输入身份，节点/输入数组顺序属于输入语义。只保存可编辑草稿，不写可信结果、生成历史、资产条目或持久媒体引用。

### 可编辑文档结构

用户已选择单次原始HTTP JSON体最多8388608字节、records含组最多20000项、有向输入位置含各独立槽位最多100000条；三项须同时满足。超限整次拒绝，不截断；不限制项目/画布总数、原件或下载ZIP总量。

根字段严格为`schemaVersion:1,records:[],businessBindings:[],viewport:{x,y,zoom}`，另允许编辑器字符串元信息`engine/engineVersion`。坐标为有限数、zoom为正有限数。对象键按固定次序规范化，值及数组顺序保留，未提供的可选字段不补默认值。

每项record严格为`{id,type,x,y,props}`。所有节点/组ID在本画布唯一，为非空无控制字符的良构Unicode字符串，最多255UTF-8字节。`type="free-canvas-node"`的props必须有`nodeType="text"|"image"|"video"|"audio"`；`type="canvasGroup"`表示组。

普通节点可选props：字符串`label,prompt,content,model,promptSnapshot,generationMode,ratio,resolution`；字符串或布尔`textFlow`；非负安全整数`sequence`；正安全整数`count`；`parentId`；`assetId`仅允许空字符串（不授予资产权限）；`referenceInputs:[{sourceId,slot}]`（slot非负安全整数）；有序ID数组`textSourceIds,imageSourceIds,videoSourceIds,audioSourceIds`。组只允许`label,sequence,parentId,groupWidth,groupHeight,stacked`，尺寸正有限数、stacked布尔。所有字符串须良构且不含PostgreSQL文本不能保存的NUL；正文允许换行等正常文本，仅受总字节限制，其中普通URL不形成媒体引用。

parentId须指向本画布已存在的组、不得自指，父组链无环。每个输入源须指向本画布非组节点，不能自指；全部有向输入位置构成DAG。同一来源数组内不得重复；referenceInputs中同一(sourceId,slot)不得重复，同源不同槽位各算一个位置。组隶属不计入100000输入位置，但同样受总节点和无环约束。

businessBindings严格为`{id,fromId,toId,role,order,enabled:true}`，id唯一、最多1024UTF-8字节。依records顺序，对每个非组目标先访问referenceInputs，再访问textSourceIds/imageSourceIds/videoSourceIds/audioSourceIds。前者role为reference，其他依源节点类型：text为prompt，其余为material。对(fromId,toId,role)按首次出现去重，bindings必须与该派生序列逐项一致，order为全局零基下标。多槽位仍分别计入100000位置，不因binding去重而漏计。

未知字段、客户端自报任务/历史/可信结果/当前结果或非空资产ID、对象键、媒体URL字段一律拒绝整次写入；textSubmission等可信提交位置本期未开放。可编辑草稿不自动成为手工定稿或生成结果，第2期另行登记。

项目详情仅GET/OPTIONS，画布详情GET/PATCH/OPTIONS，集合GET/POST/OPTIONS；其余方法405及Allow，未匹配子路径404。归档尚未由这些接口开放。正式前端适配、编辑器保存/重开及第2期引用联合验收仍须实际执行。

## POST /api/v1/canvases/{id}/nodes/{nodeId}/results

身份：登录本人，活动画布及项目，精确 Origin 与 JSON。

输入：严格 `{requestId,expectedOutputVersion,text,select}`（文本）或 `{requestId,expectedOutputVersion,assetId,source,select}`（媒体），最多8MiB完整JSON。select 必填布尔。expectedOutputVersion 是规范十进制bigint字符串，独立于画布revision。正文可空、可含换行与普通URL，不允许NUL或非法Unicode。source 只接受精确 `{kind:"generation_history",historyId}`、`{kind:"personal_library",libraryItemId}` 或 `{kind:"direct_upload",assetId}`。

节点路径 nodeId 使用原始节点ID的UTF-8规范base64url（无填充）。浏览器以TextEncoder取字节再作URL-safe Base64；服务端仅解码一次并校验回编码一致。合法 `.`、`..`、斜杠及字面百分号ID均可访问，不受URL正规化影响。先PATCH保存真实节点；可编辑文档仍不能自报assetId、resultId、任务或成功状态。

成功：201 `{nodeInstanceId,outputVersion,currentResultId,result}`。result包含resultId、nodeType、text或assetId、batchId、outputIndex、createdOutputVersion、createdAt；无签名地址。手工批次只有一个结果，当前不接受客户端批次/输出身份。每次成功新结果将outputVersion增加1，select决定是否同时选中。相同请求先重放原成功回执；不会反向改变当前选择或图文档。

错误：400 `BODY_INVALID/ID_INVALID/NODE_ID_INVALID/OUTPUT_VERSION_INVALID/TEXT_INVALID/RESULT_TYPE_INVALID`；404 `CANVAS_NOT_FOUND/NODE_NOT_FOUND`；409 `REQUEST_CONFLICT/OUTPUT_VERSION_CONFLICT/RESULT_MEDIA_UNAVAILABLE/RESULT_SOURCE_UNAVAILABLE`。版本冲突包含 `error.currentOutputVersion`。通用401/403/408/413/415/503沿既有规则。

副作用：媒体必须本人ready、具有原件且MIME主类型匹配节点；同一事务内验证精确活动历史/输出身份，或精确活动个人条目/独立持有/完整活动祖先路径，或新直传的服务端来源身份。不要求旧原件已有SHA。真实结果、独立canvas-result持有、当前选择与幂等回执同事务生效，无需再次保存布局；手工正文/媒体不产生生成历史。已有画布持有不能直接授予新选材权限。

## PUT /api/v1/canvases/{id}/nodes/{nodeId}/current-result

身份：登录本人，活动画布及项目，精确Origin与JSON；nodeId编码沿结果POST。

输入：严格 `{requestId,expectedOutputVersion,resultId}`，最多8KiB。只能选择该节点当前内部身份的已有结果。

成功：200，沿结果POST的回执形状；outputVersion精确增加1，与图revision独立。

错误：400输入无效，404 `CANVAS_NOT_FOUND/NODE_NOT_FOUND/RESULT_NOT_FOUND`，409 `REQUEST_CONFLICT/OUTPUT_VERSION_CONFLICT`，版本冲突含当前outputVersion。通用鉴权、Origin、JSON与可用性错误沿既有规则。

副作用：只改当前选择并写回执；保留全部结果与独立持有。同键同输入先重放原成功回执，同键变参409。

## GET /api/v1/canvases/{id}/nodes/{nodeId}/results

身份：登录本人；归档画布/项目仍可读，nodeId编码沿结果POST。

输入：可选limit（1..100，默认50）、签名cursor，无额外/重复参数。

成功：200 `{nodeInstanceId,nodeType,outputVersion,currentResultId,currentResult,items,nextCursor}`。currentResult只传一次，位于当前页之外仍返回正文。items按精确创建序号倒序；游标签名绑定本人、画布、节点及内部身份。为控制传输和JSON聚合内存，按8MiB保守字节预算分批、至少返回一个完整结果，页项数可能少于limit；不截断正文、不限制可保留结果数量，nextCursor只越过实际返回项。

错误：400 `QUERY_INVALID/CURSOR_INVALID/ID_INVALID/NODE_ID_INVALID`，404 `NODE_NOT_FOUND`；通用认证、Origin和可用性错误。

副作用：只读单语句快照，无媒体调用或新增引用。切换当前输出、断线与隐藏来源均保留可重开版本。

## POST /api/v1/canvases/{id}/assets/resolve

身份：登录本人；归档作品仍可读取与续签，不能新增写入。

输入：严格 `{assetIds}`，1..100个UUID，先到先留去重，完整体最多8KiB。

成功：200 `{items}`，按去重顺序。本人该真实画布、活动节点当前内部身份、真实保留结果、精确结果持有与本人ready原件一致，才返回assetId、available:true、filename、contentType、size、downloadUrl。缺失/他人/无绑定单项available:false；签名故障该项不可用，可按原身份重试。

错误：400 `BODY_INVALID/ID_INVALID`，404 `CANVAS_NOT_FOUND`；通用鉴权、Origin、JSON和可用性错误。

副作用：只读单语句授权快照后逐项签名，不新增持有或读取媒体；原来源条目不必继续活动。通用 `/assets/resolve` 仍只处理选材，不接收canvasId。

### 保存与迁移衔接

每个结果持有独立 `(owner,canvasId,resultId)` 位置；成功PATCH删节点或改变节点类型才释放原内部身份的全部结果位置，其他节点、个人副本、任务与作品持有保留。旧图版本、写入失败或回滚不解除持有；原成功请求重放不重新建持有。删后复用同一nodeId使用新nodeInstanceId，outputVersion沿墓碑继续递增，旧标签页不能以旧版本误改新节点。当前图只有指向源节点的关系，没有直接文件输入槽；槽位与执行输入持有另行实施。

`canvas:migrate --apply` 显式增加真实节点、结果与约束，仅从旧图补齐缺失非组节点身份，不补媒体或持有；启动仍只读检查。`assets:migrate --apply` 增加新直传来源表，仅通用上传申请原子登记；个人上传、生成与未知旧原件不自动登记来源。存量部署先备份并明确迁移，再启用新代码。本节仍是后端实施契约，整期前端和跨模块业务验收尚未完成。

## POST /api/v1/canvas-project-imports

身份：登录本人，已启用 `MIO_CANVAS_ENABLED=true`，精确Origin与JSON；仅POST/OPTIONS，不接受查询参数。OPTIONS不读身份，写入读完正文后重新验证Cookie。

输入：严格 `{requestId,projectName?,sources}`，完整原始JSON最多32KiB。requestId为稳定UUIDv4。projectName沿项目名称规则做NFC与trim，省略时固定为 `素材导入`，不取当前日期。sources原始数组1..100项，只有 `{kind:"generation_history",historyId}` 或 `{kind:"personal_library",libraryItemId}`；不接受文件夹、直传来源、裸assetId、targetProjectId、owner、URL、文档或客户端结果。先核对原始项数，再按精确逻辑来源去重并保留首次顺序；不同逻辑副本共享assetId仍是不同项。

成功：201 `{projectId,canvasId,revision:"0",inputToNode}`。每个inputToNode项为 `{source,nodeId,resultId,assetId,nodeType,outputVersion:"1"}`，对应去重后来源顺序。真实新项目中只有首张 `画布1`，每项一个独立类型节点与已选中的初始媒体结果；导入后即可读取、续签和重开。初始图的坐标为 `x=(index%3)*360,y=floor(index/3)*260`，viewport为0/0/1，无自动连线，label保留来源逻辑名称。图使用相同canvasSave校验，遵守既定8MiB/20000节点/100000输入位置保护；初始图已持久化，revision仍为创建版本0。

错误：400 `BODY_INVALID/ID_INVALID/NAME_INVALID/QUERY_INVALID`；409 `IMPORT_SOURCE_UNAVAILABLE/REQUEST_CONFLICT`。任一来源缺失、他人、不可活动、祖先不完整、原件未ready/缺失、类型不支持或预检后改变，整批拒绝。原始请求或生成初始文档超限413 `BODY_TOO_LARGE`。通用鉴权、Origin、JSON、读超时与503 `CANVAS_UNAVAILABLE`沿既有规则，不返回可见半项目。

副作用：同一画布池事务中先全量读来源、按UUID排序锁定唯一物理资产，再以同一SQL语句快照复核活动历史/精确输出身份或个人条目/完整活动祖先/精确持有，并锁定对应逻辑行。全部来源确认后才创建项目、画布、图节点、结果、每结果独立引用及成功回执；后续任一步失败整体回滚。无新增生成历史，不改原来源上下文，不读写或中转媒体字节，不签名，不新增迁移。

幂等范围是本人+`canvas-project-import`+requestId；同键同规范输入先重放原成功ID映射，网络回执丢失、来源后来隐藏或作品后来编辑不造成重复项目，也不反向修改当前图或重建被释放的引用。UUID大小写、名称规范化及同逻辑重复项不改变规范输入；有效顺序、来源或项目名变化返回409。同素材使用新requestId会明确创建另一个新项目。现有源条目与导入作品各自持有；已保存结果的重开按画布归属与真实引用授权。

## POST /api/v1/canvases/{id}/executions

身份：本人登录 Cookie；精确 Origin、JSON 和正文后身份复核，响应 no-store。依赖已启用的真实图片应用服务，未启用返回 503 IMAGE_UNAVAILABLE，不建立空执行。

输入：严格 `{requestId,nodeId,baseRevision,expectedOutputVersion,operation,modelRef,parameters}`。operation 当前为 `image.generate`；编辑和扩图不在此入口推断。requestId 为 UUID v4；nodeId 使用已保存节点的原始字符串，版本为无前导零的非负十进制 PostgreSQL bigint 字符串。parameters 允许 prompt、async、n、background、moderation、quality、size、aspect_ratio、output_format、output_compression、user；实际路由继续核对能力、枚举、张数和组合。n 的协议上界为16，实际模型可能更低。禁止客户端传资产 ID、结果、媒体 URL、对象键、来源上下文或操作覆盖。严格 UTF-8 原始正文上限160000字节，10秒；生成应用服务的完整命令和引用字节限制继续有效。

服务端先核对真实本人活动项目/画布、图片节点实例与两个版本，再冻结该节点保存的有序直接输入。textSourceIds 读取当前已选正文，imageSourceIds 与 referenceInputs 读取当前已选图片及精确结果持有；草稿 content 不作为已发布正文。视频/音频输入在此图片入口拒绝。指令优先采用显式 parameters.prompt，否则采用节点已保存 prompt，之后按顺序以两个换行拼接已选正文；最终 prompt 非空且最多32000字符。保存输入位置和槽位；相同原件在多个位置出现时保留位置映射，实际图片请求按首次出现去重，wireIndex 明确关联发送顺序。单张参考图最多16MiB，实际发送参考图合计最多32MiB，路由可进一步限制。

成功：202 执行视图，包含 executionId、projectId、canvasId、nodeId、nodeInstanceId、status、canCancel:false、canRecover、jobId（未受理为null）、requestedCount、errorCode、outputs、createdOutputVersion 和 createdAt；详情另含 modelRef、两个受理版本、公开冻结输入与参数。outputs 每项为 `{index,assetId,resultId}`，节点移除后的 resultId 可为null。生成请求私有身份和原件对象键不返回。

执行意图、输入持有及创建回执先提交，随后使用独立私有稳定请求身份调用既有图片应用服务。受理成功时真实任务与输入持有接管、意图任务关联在同一事务提交；之后图编辑、来源隐藏或用户改选不改变原输入。原件键/类型/长度改变不得被替换为另一份输入。同一 owner/canvas/requestId 的同规范请求先重放原执行，再查当前真实任务；不重新按新图受理。异参409 REQUEST_CONFLICT，版本冲突409 REVISION_CONFLICT/currentRevision 或 OUTPUT_VERSION_CONFLICT/currentOutputVersion。来源不可用409 EXECUTION_INPUT_UNAVAILABLE，无效输入400 EXECUTION_INPUT_INVALID；拒绝前不保留半意图、持有或回执。

意图提交后图片准入失败，视图保留 admission_failed 和稳定错误码，可显式 recover 使用原身份重试准入；真实任务的 accepted/submitted/processing/materializing/completed/partial/materialization_failed/unknown/failed/rejected 沿用图片任务语义。未知上游提交不能改为新的生成请求。响应丢失后重放和查询找到原任务，不产生新的供应商提交。原生成任务的额度、持久检查点、查询上限和恢复规则沿现行图片服务。

成功原件、已核验摘要、真实批次结果/持有及同源生成历史在原图片物化事务发布。一次执行保留每个原始输出序号，每个成功输出一条历史；同执行的结果共用 batchId=executionId 和一个 createdOutputVersion。部分成功不会撤回已确认项，后续恢复追加同批版本。仅首次发布且原节点实例与受理 outputVersion 仍匹配时自动选中首个可用结果；后来用户选择不被迟到输出覆盖。节点已移除、换型或重建时保留真实原历史及来源快照，报告 NODE_CHANGED，不绑定新实例或重建旧持有。手工选材和导入不会由此新增历史。

副作用：使用既有画布连接池和图片执行服务，无新增媒体代理、供应商配置或通用资产解析权限。部署先备份并显式执行更新后的 canvas:migrate；启动只读检查。完整前端与真实环境联合验收单独取得，接口存在不代表已接受。

错误：通用身份/Origin/JSON错误；400 BODY_INVALID/EXECUTION_INPUT_INVALID，404 CANVAS_NOT_FOUND/NODE_NOT_FOUND，409 REQUEST_CONFLICT/REVISION_CONFLICT/OUTPUT_VERSION_CONFLICT/EXECUTION_INPUT_UNAVAILABLE，413 BODY_TOO_LARGE；数据库故障503 CANVAS_UNAVAILABLE。意图已提交后的准入错误记录在执行视图。

## GET /api/v1/canvases/{id}/executions

身份：本人 Cookie；可读归档画布。可选 nodeId、status、limit（1..100，默认50）、cursor，无重复或未知参数；status 为上述任务状态及 pending/admission_failed。返回 `{items,nextCursor}`，列表不返回完整冻结正文/参数，仅包含执行摘要和已登记输出。按稳定序列降序翻页，游标绑定本人、画布、节点及状态；非法/跨作用域返回400 CURSOR_INVALID。分页不是跨请求快照，状态改变可能要求刷新。读操作不重提任务。

输入：nodeId、status、limit、cursor，规则见下文。

成功：200 `{items,nextCursor}`，按稳定执行序列降序。

错误：400 QUERY_INVALID/CURSOR_INVALID/NODE_ID_INVALID，404 CANVAS_NOT_FOUND；其余沿通用身份和503错误。

副作用：只读执行/真实任务状态；不启动任务或媒体请求。

## GET /api/v1/canvases/{id}/executions/{executionId}

身份：本人 Cookie；无查询参数。返回上述执行详情，核对真实项目/画布归属；节点后来移除不影响已受理执行查询。不存在、跨账号或错误画布404 EXECUTION_NOT_FOUND。短期媒体地址仍由画布专属解析或原件下载接口获取。

输入：画布和执行 UUID，无查询参数。

成功：200 执行详情。

错误：400 ID_INVALID/QUERY_INVALID；404 EXECUTION_NOT_FOUND；其余沿通用身份与503错误。

副作用：只读；不触发准入或恢复。

## POST /api/v1/canvases/{id}/executions/{executionId}/recover

身份：本人 Cookie，精确 Origin 和 JSON，读取后复核身份；正文严格 `{}`，上限8192字节/10秒。未关联任务的意图按原输入/私有请求身份重试准入；已关联任务只委托原任务的 checkpoint/剩余查询恢复，不换上游身份或新增生成POST。不可恢复409 EXECUTION_RECOVERY_UNAVAILABLE，成功受理202最新执行视图。图片当前 canCancel 始终 false。

输入：严格空 JSON 对象，无查询参数；8192字节/10秒。

成功：202 最新执行视图。

错误：400 BODY_INVALID/ID_INVALID/QUERY_INVALID，404 EXECUTION_NOT_FOUND，409 EXECUTION_RECOVERY_UNAVAILABLE 或底层 RESULT_CONFLICT；服务不可用503 IMAGE_UNAVAILABLE/CANVAS_UNAVAILABLE。

副作用：仅按原任务身份请求已有检查点/查询恢复；尚未关联任务时按原冻结意图尝试准入。

## GET /api/v1/canvases/{id}/generation-history

身份：本人 Cookie；核对真实本人项目和画布，归档仍可读。参数仅 mediaType（image/video/audio）、nodeId、limit（1..100，默认30）、cursor，拒绝重复或其他参数。返回统一资产历史的同一 `{items,nextCursor}` 与相同 historyId、删除状态、原件；按原 completedAt DESC/null排后及稳定序列分页，游标独立绑定画布/节点/账号/媒体，不能与全局或其他画布互换。

上下文只沿真实图片输出→真实本人图片任务→服务端冻结的执行意图关联，不以客户端来源快照、手工结果或导入引用推断。当前只有真实画布图片执行已接入，未接入的生产域不会被伪造成上下文历史。保留首次项目/画布名称，sourceDeleted 按原节点实例是否仍存活动态投影；项目或画布归档也投影 sourceDeleted:true 以禁用来源跳转，历史仍可查询。节点移除/重建后仍可按原 nodeId 查询历史，不改写原快照。此处不开放历史删除；后续删除须复用统一历史与完整引用保护门禁。全局 asset-history 继续只允许媒体筛选，没有新增项目或节点筛选。

输入：仅 mediaType、nodeId、limit、cursor，规则见下文。

成功：200 `{items,nextCursor}`，同统一历史身份与删除状态。

错误：400 QUERY_INVALID/CURSOR_INVALID/NODE_ID_INVALID，404 CANVAS_NOT_FOUND；其余沿通用身份与503错误。

副作用：只读同源历史；不写历史、引用、来源快照或调用媒体。
