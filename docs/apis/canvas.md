# 画布 HTTP

## 本域共同约定

画布使用本人 Mio 登录 Cookie。所有写入要求认证已允许的精确 Origin 和 JSON，请求体读取后再次校验会话。响应设置 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 和 `X-Request-Id`。错误为 `{error:{code,message,requestId}}`，其中请求标识由服务端生成。

写入正文必须含小写 UUIDv4 `requestId`。同一账号在同一路径和方法下用相同输入重试时，返回原成功响应。相同标识对应不同输入返回 409 `REQUEST_CONFLICT`。重放检查先于修订号或输出版本检查。项目、画布、结果、媒体和认证素材用各自 UUIDv4 标识。节点用区分大小写的客户端标识，1 至 128 字符，首字符为字母或数字，其余可用字母、数字、下划线、点、连字符或冒号。

写入拒绝额外正文键。查询拒绝未知和重复参数。所有列表 `limit` 范围 1–100，默认 20，`cursor` 绑定账号、接口与筛选条件。详情和写入接受空查询。名称和标题去除首尾空白，长度 1–128。时间为 UTC ISO8601。

共同错误包括 400 `BODY_INVALID` 或 `QUERY_INVALID`、401 `UNAUTHORIZED`、403 `ORIGIN_REQUIRED` 或 `ORIGIN_DENIED`、404 `NOT_FOUND`、405 `METHOD_NOT_ALLOWED`、408 `BODY_TIMEOUT`、413 `BODY_TOO_LARGE`、415 `JSON_REQUIRED` 和 503 `CANVAS_UNAVAILABLE`。资源不存在或属于其他用户时统一返回 404 本域资源错误。

### xyflow 文档

`document` 固定为 `{schemaVersion:1,engine:"xyflow",engineVersion,records,businessBindings,viewport}`。引擎版本为三段数字。视口包含有限数值 `x`、`y` 和正数 `zoom`。记录包括唯一 `id`、`type`、有限数值 `x`、`y` 与 `props`。组的 `type` 为 `canvasGroup`，主节点为 `free-canvas-node` 并声明 `props.nodeType` 为 `text`、`image`、`video` 或 `audio`。通过 `props.parentId` 指向同文档内分组，父组路径必须无环。布局、节点参数和槽位保留原值。

每条绑定为 `{id,fromId,toId,role,order,enabled}`。标识及源节点到目标节点组合唯一，端点必须是同文档内不同的主节点。文本源使用 `prompt`，媒体源使用 `reference`，`order` 为非负整数。文本可连接到主节点，媒体可连接到视频节点，图片和视频可连接到图片节点。提供 `referenceInputs`、`textSourceIds`、`imageSourceIds`、`videoSourceIds` 或 `audioSourceIds` 时，有效绑定须和声明的来源一致，`referenceInputs` 中每个 `{sourceId,slot}` 的槽号唯一。前端序列化采用对应来源列表的位置作为绑定顺序。文档最多 2,400 个记录和 4,800 条绑定。

节点参数全树拒绝 URL 字段及 HTTP、协议相对、`blob:` 或 `data:` 地址。媒体位置可保存一个 `assetId` 或一个 `materialId`。多素材使用多个独立位置；清空位置时移除相应引用字段。结果版本从服务端节点状态读取，与可保存的文档字段独立。只有 `PATCH /api/v1/canvases/{id}` 可使用 2 MiB JSON 请求体，其他写入上限为 8 KiB。

### 私有媒体

新增媒体引用需本人已确认的画布直传、活动生成历史、活动个人库条目、已持有该媒体的本画布，或有效本人认证素材。画布只能登记与当前节点类型匹配的结果，认证素材使用本地 `materialId`。媒体用[资产批量解析](assets.md#post-apiv1assetsresolve)重签。带 `canvasId` 时，只有这个画布持久持有的资产与认证素材会返回可用项，包括归档画布和保留的节点批次。无对应持有或无权访问的 ID 逐项返回 `available:false`。结果登记直接建立精确持有，切换结果保持整个批次历史。节点删除或清空独立输入位置在成功保存中释放对应持有。归档后的画布继续保留媒体。

### 部署与迁移

先完成 [资产库迁移](../integrations/postgres.md)，再从服务工作区运行下列命令。命令使用已在进程环境中提供的 `MIO_ASSETS_DATABASE_URL`。

```sh
node --input-type=module -e 'const { migrateCanvasSchema } = await import("./src/canvas/schema.ts"); await migrateCanvasSchema(process.env.MIO_ASSETS_DATABASE_URL)'
```

迁移使用独立连接池和单事务，安装画布表、索引与账号关闭写入栅栏。重复执行保留既有画布和媒体记录。服务启动只读取库结构，媒体库安装完整后挂载画布路由，发现部分安装时报告配置失败。注销分批清理画布持久数据并按现有资产注销流程释放持有。

## POST /api/v1/canvas-projects

身份：本人登录 Cookie。

输入：`{requestId,name}`。

成功：201 `{projectId,firstCanvasId}`。

错误：见共同约定。

副作用：在同一事务创建项目和名为「画布1」的空画布，初始修订号为 0。

## GET /api/v1/canvas-projects

身份：本人登录 Cookie。

输入：可选 `q`、`limit`、`cursor`。搜索按去除首尾空白后的名称子串匹配，忽略大小写。

成功：200 `{items,nextCursor}`。每项为 `{id,name,createdAt,updatedAt,archivedAt}`，按创建次序倒序返回本人活动项目。

错误：见共同约定。

副作用：只读。

## GET /api/v1/canvas-projects/{id}

身份：本人登录 Cookie。

输入：项目 UUIDv4。

成功：200 项目摘要及 `defaultCanvasId`，默认为项目内当前最早创建且仍未单独归档的画布。

错误：404 `PROJECT_NOT_FOUND`。

副作用：只读，支持本人读取归档项。

## PATCH /api/v1/canvas-projects/{id}

身份：本人登录 Cookie。

输入：项目 UUIDv4 与 `{requestId,name}`。

成功：200 更新后的项目详情。

错误：404 `PROJECT_NOT_FOUND`，409 `PROJECT_ARCHIVED`。

副作用：修改活动项目名称。

## DELETE /api/v1/canvas-projects/{id}

身份：本人登录 Cookie。

输入：项目 UUIDv4 与 `{requestId}`。

成功：200 `{id,archivedAt}`。

错误：404 `PROJECT_NOT_FOUND`。

副作用：归档整个项目并关闭新写入。已保存画布、批次和资产持有可继续读取。

## POST /api/v1/canvases

身份：本人登录 Cookie。

输入：`{requestId,projectId,title}`。

成功：201 `{canvasId,projectId,title,revision:0}`。

错误：404 `PROJECT_NOT_FOUND`，409 `PROJECT_ARCHIVED`。

副作用：在活动项目的创建顺序末尾追加一张空画布。

## GET /api/v1/canvases

身份：本人登录 Cookie。

输入：必填 `projectId`，可选 `limit` 和 `cursor`。

成功：200 `{items,nextCursor}`，活动画布按创建次序升序。摘要为 `{id,projectId,title,revision,createdAt,updatedAt,archivedAt}`。归档项目返回空列表。

错误：404 `PROJECT_NOT_FOUND`。

副作用：只读。

## GET /api/v1/canvases/{id}

身份：本人登录 Cookie。

输入：画布 UUIDv4。

成功：200 画布摘要加上 `document` 和 `nodeStates`。每个主节点返回 `{nodeId,currentResultId,currentResult,outputVersion,usedInputs}`。没有当前结果时两个当前结果字段均为 null，`usedInputs` 为空数组。

错误：404 `CANVAS_NOT_FOUND`。

副作用：只读。归档的画布或项目仍可重开。

## PATCH /api/v1/canvases/{id}

身份：本人登录 Cookie。

输入：画布 UUIDv4、`requestId`、非负整数 `baseRevision`，以及 `title` 或 `document` 中至少一项。

成功：200 含新 `revision` 的画布摘要。

错误：400 `BODY_INVALID` 用于文档或输入不合法，413 `BODY_TOO_LARGE` 用于请求超出 2 MiB。404 `CANVAS_NOT_FOUND`、`ASSET_NOT_FOUND` 或 `MATERIAL_NOT_FOUND`。修订号不匹配、归档或用同一节点 ID 改变既有节点类型时分别返回 409 `REVISION_CONFLICT`、`CANVAS_ARCHIVED`／`PROJECT_ARCHIVED` 或 `NODE_TYPE_CONFLICT`。

副作用：原子更新文档、节点集合及发生变化的媒体持有位置。移动或改名保留已有节点结果和版本。删除节点同步清除该节点保留版本和持有，并推进该节点的输出版本。重新添加相同节点 ID 时沿用推进后的版本。

## DELETE /api/v1/canvases/{id}

身份：本人登录 Cookie。

输入：画布 UUIDv4 与 `{requestId}`。

成功：200 `{id,archivedAt}`。

错误：404 `CANVAS_NOT_FOUND`，活动项目内最后一张活动画布返回 409 `LAST_ACTIVE_CANVAS`。

副作用：只归档所选画布。默认入口随剩余活动画布更新。文档、节点结果和媒体持有继续保留。

## GET /api/v1/canvases/{id}/nodes/{nodeId}/results

身份：本人登录 Cookie。

输入：画布 UUIDv4 与节点 ID。

成功：200 `{nodeId,currentResultId,outputVersion,batches}`。每批为 `{batchId,usedInputs,createdAt,outputs}`，依写入顺序返回。批次输出含 `resultId`、`index` 和 `text`、`assetId`、`materialId` 三者之一。归档结果保留。

错误：404 `CANVAS_NOT_FOUND` 或 `NODE_NOT_FOUND`。

副作用：只读。统一资产库的历史可见性变化不会移除批次结果。

## POST /api/v1/canvases/{id}/nodes/{nodeId}/results

身份：本人登录 Cookie。

输入：画布 UUIDv4、节点 ID、`requestId`、非负整数 `expectedOutputVersion`，以及 `text`、`assetId` 或 `materialId` 三者之一。文本原样保存。媒体由服务端核验来源和类型。

成功：201 节点状态和新的 `batch`。新输出成为当前结果，`outputVersion` 增加 1。

错误：400 `BODY_INVALID`，404 `CANVAS_NOT_FOUND`、`NODE_NOT_FOUND`、`ASSET_NOT_FOUND` 或 `MATERIAL_NOT_FOUND`，409 `OUTPUT_VERSION_CONFLICT`、`CANVAS_ARCHIVED` 或 `PROJECT_ARCHIVED`。

副作用：写入单输出批次和持久媒体引用。确认后的画布直传视频以每原件唯一请求身份排入 `video.derivatives` 的 `canvas` 档。原件可立即使用，派生就绪后可在画布资产解析中取得预览和 HLS 地址。手工登记不会新增统一资产库生成历史或个人库条目。

## PUT /api/v1/canvases/{id}/nodes/{nodeId}/current-result

身份：本人登录 Cookie。

输入：画布 UUIDv4、节点 ID 与 `{requestId,expectedOutputVersion,resultId}`。

成功：200 节点状态。当前结果改变时 `outputVersion` 增加 1，选中当前结果时保留原版本。

错误：404 `CANVAS_NOT_FOUND`、`NODE_NOT_FOUND` 或 `RESULT_NOT_FOUND`，409 `OUTPUT_VERSION_CONFLICT`、`CANVAS_ARCHIVED` 或 `PROJECT_ARCHIVED`。

副作用：只切换当前结果指针，保留全部批次及其持久媒体引用。

### 图片节点执行

图片执行在事务中读取同一修订下启用的直接上游连线，按绑定的 `order` 和文档次序冻结已选内容。缺少已选上游结果时拒绝受理。保存的独立输入按槽顺序冻结。连线、独立槽、请求参考图依次送入模型，多个独立来源使用同一底层媒体时，保留原有位置和上游身份，按首次出现顺序给图片服务提供唯一媒体 ID。客户端在同一个 `imageAssetIds` 数组中重复传入 ID 时返回 400。

**重开与当前输出**　执行查询和节点批次保留 `usedInputs` 的 `{nodeId,resultId,outputVersion}`。前端比较它与当前节点状态，即可显示上游更新。后台结果可继续结算至已归档画布；当节点输出版本已经改变时，只追加结果批次。删除后重新出现的同 ID 节点有新的生命周期，旧执行仍可查询，结果不会写入新节点。

**统一媒体历史**　远端图片使用图片服务原有的唯一历史登记。生图的 `displayPrompt` 是请求正文和有序上游正文，按执行 API 显示的原文提交。生成输出按原序号各进入一次历史。模型编辑和浏览器变换的历史提示词为 null。浏览器变换写入画布来源；远端生成和模型编辑沿用图片服务的通用来源，画布专属来源及私有提示词分层由后续接线承接。

## POST /api/v1/canvases/{id}/executions

身份：本人登录 Cookie。

输入：`{requestId,nodeId,baseRevision,expectedOutputVersion,operation,modelRef?,parameters}`。支持下列操作。

- `text.generate` 在文本节点执行单轮无会话文本请求。可传 `modelRef`，否则采用本人默认聊天模型。参数只接受可选 `prompt`。
- `image.generate` 以已选文本及请求提示词生成图片，按路由能力接受参考图。
- `image.edit` 使用参考图编辑，按路由能力接受 `maskAssetId` 的 PNG 蒙版。
- `image.outpaint` 使用 `geometry` 的 `left,top,right,bottom` 四个整数，模型路由须显式开放 `allowOutpaintGeometry`。
- `image.transform` 登记浏览器裁剪或翻转的已确认私有 PNG。输入 `parameters: {sourceAssetId,assetId}`，二者为不同的本人资产。省略 `modelRef`。

远端图片操作传 `modelRef` 并可传 `prompt`。文本以已选正文或请求提示词提供。参考输入可使用 `imageAssetId` 或 `imageAssetIds`。路由参数采用 `async,n,background,moderation,quality,size,aspectRatio,outputFormat,outputCompression,user`，取值和能力由图片服务准入决定。

成功：202 执行视图。远端操作初始阶段为 `queued`，浏览器变换在媒体验证和事务提交后返回 `succeeded`。执行视图包含 `executionId,canvasId,nodeId,operation,status,usedInputs,displayPrompt,outputs,errorCode,canCancel,canRecover,createdAt,updatedAt`。输出中 `index` 保留底层序号，每个成功结果有 `resultId` 及 `assetId`。

错误：非法字段或结构返回 400。资源、引用或账号权限不匹配沿用本域 404；版本冲突、归档或缺少已选上游结果返回 409。图片服务未配置时远端操作返回 503。底层能力和参数拒绝通过执行的终态与 `errorCode` 查询。

副作用：远端图片将冻结输入和执行意图原子保存，以该执行 ID 幂等受理图片任务。浏览器变换以 COS 条件读取核对已确认原件的 PNG 文件头、尺寸和文件头校验码，再在短事务核对同一原件及版本，写入一批结果和一条编辑历史。结果可用时持有媒体，在等版本未变的情况下更新当前结果。

## GET /api/v1/canvases/{id}/executions

身份：本人登录 Cookie。

输入：画布 UUIDv4，可选 `limit`、`cursor`。

成功：200 `{items,nextCursor}`，执行按受理次序倒序。视图反映 `queued`、`running`、`succeeded`、`partial`、`failed` 、`unknown` 或 `cancelled`。

错误：404 `CANVAS_NOT_FOUND`，游标非法返回 400 `QUERY_INVALID`。

副作用：只读。已归档画布保留在途和已结算任务查询。使用执行详情读取 `displayPrompt` 与 `modelObservation`。

## GET /api/v1/canvases/{id}/executions/{executionId}

身份：本人登录 Cookie。

输入：画布 UUIDv4 和执行 UUIDv4。

成功：200 单个执行视图。

错误：404 `EXECUTION_NOT_FOUND`。

副作用：只读。图片执行 `canCancel` 为 false。`canRecover` 取决于原任务可用的物化检查点、上游身份和剩余恢复窗口。

## POST /api/v1/canvases/{id}/executions/{executionId}/recover

身份：本人登录 Cookie。

输入：画布 UUIDv4、执行 UUIDv4 和 `{requestId}`。

成功：202 原执行视图。对可恢复任务登记恢复意图，界面通过原 ID 查询结果。

错误：404 `EXECUTION_NOT_FOUND`，不满足已有任务的恢复条件返回 409 `EXECUTION_NOT_RECOVERABLE`，图片服务未配置返回 503。

副作用：恢复使用底层既有任务查询或原物化检查点。按已经消耗的查询轮次与物化恢复代数识别已执行的恢复。提交结果未知且缺少上游身份的任务保持 `unknown`。

### 文本节点

`text.generate` 通过无会话提示词运行时执行。文本节点从直接上游读取已选正文字节，按连接顺序冻结正文和 `usedInputs`。提供 `parameters.prompt` 时，这段原文单独作为指令，上游正文各进入隔离信封。省略提示词时，将有序正文拼接成一个隔离数据块，配合固定的文本任务指令。该运行时使用本人 BYOK，按选定路由的上下文窗口估算输入和预留输出预算，默认省略推理强度，并只保存文本块。

画布的持久输入快照将直接上游正文限制在共 2 MiB，避免提交合法节点数量的极端图时复制数十 MiB 正文。这项限制与模型接口的参数和预算独立。执行列表仅返回摘要，冻结提示词和模型观测在单个执行详情中查询。

排队文本任务持久化无密钥的路由和凭据版本标识。重新认领排队任务时，只有有效绑定仍一致才在请求内恢复运行时快照。已越过调用标记的执行若失去持有者，按已有持久观测收敛状态，缺少可证实结果时记 `unknown`。模型凭据始终留在内存，执行不会创建 DSH 会话或媒体生成历史。

## POST /api/v1/canvases/{id}/executions/{executionId}/cancel

身份：本人登录 Cookie。

输入：画布 UUIDv4、执行 UUIDv4 和 `{requestId}`。仅支持 `text.generate`。

成功：202 原执行视图。排队执行直接进入 `cancelled`，在途执行接受取消信号后收敛。若已经记录模型的成功结束观测，保留原执行的结算。

错误：404 `EXECUTION_NOT_FOUND`。其他执行类型返回 409 `EXECUTION_CANCEL_UNSUPPORTED`。

副作用：原子登记用户取消意图，提交成功后通知本进程，其他实例从同一持久状态调和。删节点保存采用同样的取消操作。尚未交给提示词运行时的执行无需外部观测；已进入原生调用的执行通过 AbortSignal 协作停止，保留真实模型观测。用户取消与进程关闭以先写入的原因裁决。观测到用户主动中止时保存 `aborted`，进程或网络中断导致结果未知时保存 `unknown`，同一执行不会再次提交模型。
