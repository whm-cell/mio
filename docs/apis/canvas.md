# 画布 HTTP

## 本域共同约定

私有画布接口使用本人 Mio 登录 Cookie，分享链接提供匿名只读入口。所有写入要求认证已允许的精确 Origin 和 JSON，并在读取请求体前完成单次会话鉴权。响应设置 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 和 `X-Request-Id`。错误为 `{error:{code,message,requestId}}`，其中请求标识由服务端生成。本人鉴权通过后，`message` 优先使用明确允许公开的错误说明，缺少说明时等于 `code`。匿名分享快照和分享资产签名两个入口即使收到登录 Cookie，也始终返回 `message = code`，不提供执行错误详情。

除编辑租约外，写入正文必须含小写 UUIDv4 `requestId`。同一账号在同一路径和方法下用相同输入重试时，返回原成功响应。相同标识对应不同输入返回 409 `REQUEST_CONFLICT`。重放检查先于修订号或输出版本检查。项目、画布、结果、媒体和认证素材用各自 UUIDv4 标识。节点用区分大小写的客户端标识，1 至 128 字符，首字符为字母或数字，其余可用字母、数字、下划线、点、连字符或冒号。

写入拒绝额外正文键。查询拒绝未知和重复参数。所有列表 `limit` 范围 1–100，默认 20，`cursor` 绑定账号、接口与筛选条件。详情和写入接受空查询。名称和标题去除首尾空白，长度 1–128。时间为 UTC ISO8601。

按完整 JSON 请求体的 UTF-8 字节数计，保存画布和调整项目内画布顺序的上限为 2 MiB，导入新项目为 32 KiB，追加节点结果（`POST .../results`）为 256 KiB，其余写入为 8 KiB。

共同错误包括 400 `BODY_INVALID` 或 `QUERY_INVALID`、401 `UNAUTHORIZED`、403 `ORIGIN_REQUIRED` 或 `ORIGIN_DENIED`、404 `NOT_FOUND`、405 `METHOD_NOT_ALLOWED`、408 `BODY_TIMEOUT`、413 `BODY_TOO_LARGE`、415 `JSON_REQUIRED` 和 503 `CANVAS_UNAVAILABLE`。资源不存在或属于其他用户时统一返回 404 本域资源错误。

### POST /api/v1/canvases/{canvasId}/edit-lease

仅本人未归档项目中的活动画布可以申请编辑。正文仅接受 `{action,token,expectedHolderId?}`，`token` 是页面在内存中新建的小写 UUIDv4。租期 60 秒，按数据库时钟判定。租约不改变修订号、画布更新时间或项目活动时间。预检允许 `X-Canvas-Editor`。

- `acquire` 在空闲或过期时授予，返回 200 `{granted:true}`。已占用时返回 200 `{granted:false,holderId}`。只读页面不续约。`holderId` 是有效令牌的 SHA-256 摘要，只用于辨认当前持有人，不能写入。
- `takeover` 可指定非空字符串 `expectedHolderId`。若当前仍为该持有人、已空闲或未传此字段，切换给新令牌。持有人已改变时返回新的 `{granted:false,holderId}`。其他动作不接受该字段。
- `renew` 从当前时间续期，`release` 立即释放。仅有效令牌可执行。续期成功返回 200 `{granted:true}`，释放成功或两种操作令牌失效时均返回 200 `{granted:false}`，不返回持有人信息。客户端每 20 秒续期，失权后停止保存和排队写入。
- 含 `document` 的画布 PATCH、追加节点结果、切换当前结果、发起执行、取消和恢复均需在 `X-Canvas-Editor` 传入有效令牌。验权先于幂等重放，缺失或失效返回 409 `CANVAS_EDIT_LOST`，非本人仍为 404。已受理执行的后台结算不依赖租约。
- 仅改画布标题时检查该画布。归档或永久删除单画布及整项目时，先锁定所属项目，再按画布 ID 顺序锁定项目全部画布。单画布操作只检查目标画布的占用状态，整项目操作检查项目内全部画布。检查范围内任一画布存在与请求头不匹配的有效租约，返回 409 `CANVAS_EDIT_OCCUPIED`。空闲时无需凭证，管理操作不接管编辑权。归档清除被归档范围内的租约。
- 新建、项目改名、复制、排序、分享及游客预览沿用原规则。

### xyflow 文档

`document` 固定为 `{schemaVersion:1,engine:"xyflow",engineVersion,records,businessBindings,viewport}`。引擎版本为三段数字。视口包含有限数值 `x`、`y` 和正数 `zoom`。记录包括唯一 `id`、`type`、有限数值 `x`、`y` 与 `props`。组的 `type` 为 `canvasGroup`，主节点为 `free-canvas-node` 并声明 `props.nodeType` 为 `text`、`image`、`video`、`audio` 或 `clip`。通过 `props.parentId` 指向同文档内分组，父组路径必须无环。布局、节点参数和槽位保留原值。

每条绑定为 `{id,fromId,toId,role,order,enabled}`。标识及源节点到目标节点组合唯一，端点必须是同文档内不同的主节点。文本源使用 `prompt`，媒体源使用 `reference`，`order` 为非负整数。文本可连接到主节点，媒体可连接到视频或剪辑节点，图片和视频可连接到图片节点。剪辑节点没有出边。提供 `referenceInputs`、`textSourceIds`、`imageSourceIds`、`videoSourceIds` 或 `audioSourceIds` 时，有效绑定须和声明的来源一致，`referenceInputs` 中每个 `{sourceId,slot}` 的槽号唯一。前端序列化采用对应来源列表的位置作为绑定顺序。文档最多 2,400 个记录和 4,800 条绑定。

除剪辑字幕正文外，节点参数全树拒绝 URL 字段及 HTTP、协议相对、`blob:` 或 `data:` 地址。媒体位置可保存一个 `assetId` 或一个 `materialId`。多素材使用多个独立位置；清空位置时移除相应引用字段。结果版本从服务端节点状态读取，与可保存的文档字段独立。

### 剪辑工程

剪辑随画布文档一起保存。空工程为 `{nodeType:"clip",referenceInputs:[],clip:{sources:[],segments:[]}}`。本人复制画布或项目时保留节点编号、工程和内部引用。分享链接只展示剪辑节点的布局和入边，并可在当前公开普通资产仍可见时投影 `coverAssetId` 与白名单 `coverTransform`。分享导入和首页示例的公开预览均移除剪辑节点及关联边。已导出的普通视频沿用普通媒体的可见性规则。

- `props.referenceInputs` 按连线顺序存放 `{sourceId,slot,manual?}`。每个来源仅出现一次，槽号为唯一非负整数，启用的入边 `order` 等于数组下标。文本源使用 `prompt`，图像、视频、音频源使用 `reference`。`manual:true` 表示从工作台加入素材箱，初次连接不上轨。
- `props.clip.sources` 与引用同序，每项为 `{sourceId,key}`。普通媒体用永久资产 UUID，认证素材用本地素材 UUID，文本用 UTF-16 码元顺序的 64 位 FNV-1a 摘要，写成 16 位小写十六进制。尚无有效版本可填 `null`，此时不能有对应片段。版本标识不额外登记资产位置。
- `segments` 每项含 `id,sourceId,type,track,start,duration`，时间以秒计。图像和视频分别用 `image`、`video`，轨道为 V1–V6。音频用 `audio` 和 A1–A6，分离原声继续引用视频节点。媒体片段通过 `sourceId` 找来源，不能保存资产编号或播放地址。音量、偏移和速度用 `volume,offset,speed` 表示，视频支持 `hasAudio`，音频支持 `useSourceEnd`。
- 字幕用 `subtitle` 和 S1–S6。独立手工字幕的 `sourceId` 为 `null`。仅 `segments[].text` 可包含地址字样，仍须符合可存储文本规则，最多 4096 个 UTF-16 码元。字幕样式 `style` 的颜色用 `#rrggbb`，透明度与位置用 0–100 的百分数。编译时转为带透明度的 `#rrggbbaa` 和字幕位置。
- 视觉片段可带 `visualTransform`。模式为 `legacy_contain`、`cover` 或 `manual`。手工模式的 `center_x,center_y` 在 0–1 内，`width,height` 大于 0 且不超过 1。编译时按输出像素计算相对画布中心的偏移和宽高。
- 可选 `mainTracks` 按 V、A、S 指定主轨，`trackSettings` 按轨道编号保存开关和音量。每类至多 6 轨，总计至多 256 个片段、64 个实际使用的唯一媒体输入和 3600 秒。仅字幕可保存和预览。
- `aspectRatio` 初次采用首个有效视觉素材的最简宽高比，包括 `5:4` 等非预设值。工作台支持 `16:9`、`9:16`、`4:3`、`3:4`、`1:1`、`3:2`、`2:3`、`21:9`，手动选择后沿用已保存比例。未选比例时剪辑按 `16:9` 导出。`resolution` 支持 `720p`、`1080p`、`4k`，默认 `1080p`。输出尺寸在导出时按[媒体计算约定](compute.md#本域共同约定)核对。
- 剪辑节点自身的 `outputVersion` 恒为 0。对其追加结果、切换当前结果或发起其他生成操作均不允许。来源换版、断线吸附和字幕上轨由编辑器计算，服务端保存已提交的工程。

### 私有媒体

新增媒体引用需本人已确认的画布直传、活动生成历史、活动个人库条目、已持有该媒体的本画布，或有效本人认证素材。同一项目内，未归档画布已保存持有的本人就绪图片、视频和音频，也可在另一张未归档画布保存文档或手工登记结果时引用。目标画布建立独立持有，来源节点删除后仍可解析。任务临时输入、跨账号授权和已进入对象回收的媒体不适用此规则，执行请求也不能借用其他画布的持有。

画布只能登记与当前节点类型匹配的结果，认证素材使用本地 `materialId`。媒体用[资产批量解析](assets.md#post-apiv1assetsresolve)重签。带 `canvasId` 时，只有这个画布持久持有的资产与认证素材会返回可用项，包括归档画布和保留的节点批次。无对应持有或无权访问的 ID 逐项返回 `available:false`。结果登记直接建立精确持有，切换结果保持整个批次历史。节点删除或清空独立输入位置在成功保存中释放对应持有。归档后的画布继续保留媒体。

### 部署与迁移

启用剪辑下载前先运行下方画布迁移，新增任务表 `mio_canvas_clip_exports` 及调度索引，再重启服务。需要媒体计算与私有 COS，剪映导出还需要原件读取与 ZIP 写入。下载域名须允许应用来源跨域 GET、HEAD，读取文件名时暴露 `Content-Disposition`，参见 [COS 接入](../integrations/cos.md)。

升级到支持执行错误说明的版本时，重启前先在 Provider 库完成音频任务迁移（`pnpm providers:migrate --apply`），在 Media 库完成生成任务迁移（`pnpm generations:migrate --apply`）及下述画布迁移。四张表新增的 `error_message text` 允许为空，历史行不回填。启动检查会拒绝已安装但缺列的表。

先完成 [资产库迁移](../integrations/postgres.md)，再从服务工作区运行下列命令。命令使用已在进程环境中提供的 `MIO_ASSETS_DATABASE_URL`。

```sh
node --input-type=module -e 'const { migrateCanvasSchema } = await import("./src/canvas/schema.ts"); await migrateCanvasSchema(process.env.MIO_ASSETS_DATABASE_URL)'
```

迁移使用独立连接池和单事务，安装画布表、索引与账号关闭写入栅栏。剪辑版增量扩展 `mio_canvas_nodes.node_type` 的 CHECK 约束以接受 `clip`，启动检查拒绝缺少该类型的旧约束。重复执行保留既有画布和媒体记录。服务启动只读取库结构，媒体库安装完整后挂载画布路由，发现部分安装时报告配置失败。注销分批清理画布持久数据并按现有资产注销流程释放持有。

## POST /api/v1/canvas-projects

身份：本人登录 Cookie。

输入：`{requestId,name}`。

成功：201 `{projectId,firstCanvasId}`。

错误：见共同约定。

副作用：在同一事务创建项目和名为「画布1」的空画布，初始修订号为 0。

## GET /api/v1/canvas-projects

身份：本人登录 Cookie。

输入：可选 `q`、`limit`、`cursor`、`status=active|archived`，默认 active，游标按状态隔离。搜索按去除首尾空白后的名称子串匹配，忽略大小写。

成功：200 `{items,nextCursor}`，响应带 `Cache-Control: no-store`。每项为 `{id,name,createdAt,updatedAt,archivedAt,lastActivityAt,coverUrl}`，按创建次序倒序返回本人对应状态的项目。

仅列表返回 `coverUrl: string | null`。读取本页各项目未归档画布上未删除的图片、视频节点，优先从当前选中的结果批次中按批次从新到旧、批内输出索引从小到大、资产创建时间从新到旧选图。无可用结果静图时，按资产创建时间从新到旧、输入位置从后到前回退到节点输入。同序时按资产 ID 升序。

只使用本人资产、本人活动且分组就绪的认证素材原件或本画布已获授权的跨账号资产。原件须就绪且未被 GC 认领。图片优先用可用缩略图，缺失或已被 GC 认领时用原图。视频只用已就绪且未被 GC 认领的首帧静图，优先 `poster`，其次 `thumbnail`，跳过没有静图的视频。服务端本地签发短期私有 inline URL，接收账号已关闭、无可用静图或未配置签名能力时返回 `null`。列表不访问 COS、不触发转码、不保存签名。

仅列表返回 `lastActivityAt`（ISO 8601 UTC 字符串）。读取时取本人该项目的 `updatedAt`、未归档画布的最近更新时间和活跃资产历史（`state=active`）的最近完成时间三者中的最大值。手动追加结果或切换当前结果计入画布更新时间，调整画布顺序、归档或永久删除单张画布计入项目更新时间。重放或未改变选择、顺序不额外记时。`updatedAt` 仍表示项目自身的更新时间。活动时间不参与排序或游标计算。

错误：见共同约定。

副作用：只读。

## GET /api/v1/canvas-projects/{id}

身份：本人登录 Cookie。

输入：项目 UUIDv4。

成功：200 项目摘要及 `defaultCanvasId`、`canvasOrderVersion`。活动项目的 `defaultCanvasId` 是当前排序首项的画布 ID。整项目归档后，活动画布列表为空，详情仍以按保存顺序首个未单独归档的画布 ID 作为 `defaultCanvasId`，供本人重开。顺序版本初始为 0，追加或单独归档活动画布、保存排序、首次归档整个项目时各加 1。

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

副作用：在活动项目的排序末尾追加一张空画布。

## GET /api/v1/canvases

身份：本人登录 Cookie。

输入：必填 `projectId`，可选 `limit`、`cursor`、`status=active|archived`。默认 active，游标按状态隔离。

成功：200 `{items,nextCursor}`，活动画布按保存的顺序排列，初始为创建次序。游标使用读取时的项目排序版本。摘要为 `{id,projectId,title,revision,createdAt,updatedAt,archivedAt}`。归档项目的活动列表为空。归档列表按创建顺序返回单独归档或随项目归档的画布。

错误：404 `PROJECT_NOT_FOUND`。游标中的顺序版本失效时返回 409 `CANVAS_ORDER_VERSION_CONFLICT`，请重新读取第一页。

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

## POST /api/v1/canvas-projects/{id}/purge

身份：项目所有者，合法 Origin，单独确认永久删除。

输入：仅 `{requestId}`，活动与已归档项目均可操作。

成功：200 `{id,purged:true}`。同账号、动作、目标及请求号重放原回执。

错误：非本人或不存在返回 404。项目内在途、可恢复执行或待结算复制返回 409 `REQUEST_CONFLICT`。锁定期间新增未锁定的授权属主返回 409 `ASSET_SOURCE_CHANGED`。

副作用：不可恢复，不进回收站。覆盖全部子画布（含已归档），每张画布按下节处理。原 DELETE 归档仍占用空间。

## POST /api/v1/canvases/{id}/purge

身份：画布所有者，合法 Origin，单独确认永久删除。

输入：仅 `{requestId}`，活动与已归档画布均可操作。

成功：200 `{id,purged:true}`。同账号、动作、目标及请求号重放原回执。

错误：非本人或不存在返回 404。活动项目最后一张活动画布返回 409 `LAST_ACTIVE_CANVAS`。在途、可恢复执行或待结算复制返回 409 `REQUEST_CONFLICT`。

副作用：不可恢复，不进回收站。更新剩余默认入口与排序版本。事务清除正文、独立输入、全部节点批次和对应持有，撤销公开分享。历史保留来源快照并标记来源已删除。独立副本、个人库、已导入的接收方授权及已发短签原期限不变。最后一处有效引用解除才退额。

## GET /api/v1/canvases/{id}/generation-history

身份：本人登录 Cookie。

输入：画布 UUIDv4。查询接受 `mediaType`、`limit` 和 `cursor`。

成功：200 `{items,nextCursor}`。条目字段、排序和 `historyId` 与 [U1 生成历史](assets.md#get-apiv1asset-history)一致，只包含当前画布上下文中的活动历史。游标随画布上下文封装，仅可在相同账号、画布与媒体筛选条件下接着读取。

新建配音任务在原生音频就绪且历史投递至媒体库后才显示成功，列入音频。投递期间画布执行保持运行中，不能永久删除来源。视频抽帧和裁剪在计算产物确认时分别列入图片和视频。与画布生图、生视频相同，`sourceSnapshot` 保存执行时的画布标题、项目和画布 ID、源节点、操作及 `usedInputs`。配音保留模型、音色和生效参数。抽帧、裁剪另记 `targetNodeId`，`parameters` 分别保存 `timestampSeconds` 或 `startSeconds`、`endSeconds`。历史按 [资产展示参数](assets.md#get-apiv1asset-history)读取，视频编辑和图片编辑的 `displayPrompt` 为 `null`。

错误：404 `CANVAS_NOT_FOUND`，其他见共同约定。

副作用：只读。使用 [U1 删除接口](assets.md#post-apiv1asset-historydeletions)回收历史。回收和恢复同时反映在全局历史与画布历史。画布继续保留整批节点结果，包括四图中的所有输出。将活动历史选入当前画布或本人另一张画布时，使用节点结果写入接口和条目的 `assetId`，保存节点结果及对应持有。

## POST /api/v1/canvas-project-imports

身份：本人登录 Cookie。

输入：`{requestId,projectName,items}`。逐项选择 `{type:"history",historyId}` 或 `{type:"libraryItem",libraryItemId}`，至少 1 项，最多 200 项。

成功：201 `{projectId,canvasId,inputToNode}`。映射中每项含原选择的 `type`、`historyId` 或 `libraryItemId`，以及新 `nodeId`。

错误：重复条目 ID、超限和额外字段（含 `targetProjectId`）返回 400 `BODY_INVALID`。选择不存在、归属他人、已清除或媒体被 GC 认领时返回 404 `IMPORT_ITEM_NOT_FOUND`。所选逻辑条目在回收站时返回 409 `IMPORT_ITEM_NOT_ACTIVE`。

副作用：按选择顺序创建四列媒体节点，起点为 (0, 0)，列间距 320、行间距 240。项目、画布1、各节点的初始结果（`outputVersion:1`）和精确媒体持有在同一事务提交，重放返回同一组标识。不同逻辑条目引用同一物理文件时各建独立节点。导入保留原 U1 历史与来源上下文。视频按原资产规格接收，事务提交后既有派生调度按媒体幂等补齐 `video.derivatives (profile=canvas)`。

## POST /api/v1/canvas-projects/{id}/copies

身份：本人登录 Cookie。

输入：源项目 UUIDv4 与 `{requestId}`。

成功：202 `{operationId}`。

错误：404 `PROJECT_NOT_FOUND`，已归档返回 409 `PROJECT_ARCHIVED`。

副作用：在后台创建新项目，按执行时已保存的活动顺序复制各画布。新项目沿用原名称和各画布标题。

## POST /api/v1/canvases/{id}/copies

身份：本人登录 Cookie。

输入：源画布 UUIDv4 与 `{requestId}`。

成功：202 `{operationId}`。

错误：404 `CANVAS_NOT_FOUND`，源画布或项目已归档返回 409。

副作用：在后台复制执行时已保存的单张画布，并在原项目排序末尾追加。本人复制保留原可编辑结构和选中批次内仍合法的节点输出，建立新结果身份与持久引用。接收画布中失效的授权媒体会在副本清空对应输入位置，保留该节点及其他可用位置。复制使用原物理对象，保留原生成历史，执行记录和冻结输入停留在源画布。

## GET /api/v1/canvas-operations/{operationId}

身份：本人登录 Cookie。

输入：操作 UUIDv4。

成功：200 `{operationId,kind,status,result,errorCode}`。`kind` 为 `projectCopy`、`canvasCopy` 或 `shareImport`。状态为 `queued`、`succeeded` 或 `failed`。完成时 `result` 为 `{projectId,canvasId}`，项目复制返回新项目首张画布 ID。其余状态下 `result` 为 `null`。失败时 `errorCode` 表明原因，其余状态下为 `null`。

错误：404 `OPERATION_NOT_FOUND`。

副作用：只读。同一创建请求重放返回原 `operationId`。

## PUT /api/v1/canvas-projects/{id}/canvas-order

身份：本人登录 Cookie。

输入：项目 UUIDv4 与 `{requestId,expectedOrderVersion,canvasIds}`，以项目详情的 `canvasOrderVersion` 为前提。有序 ID 必须覆盖项目当前全部活动画布且各出现一次。

成功：200 `{projectId,canvasOrderVersion,canvasIds}`。

错误：重复 ID 返回 400 `BODY_INVALID`，集合不符返回 409 `CANVAS_ORDER_MEMBERSHIP_CONFLICT`，版本失效返回 409 `CANVAS_ORDER_VERSION_CONFLICT`。

副作用：原子更新项目顺序与版本。相同请求的重放先于集合和版本检查。

## GET /api/v1/canvases/{id}/share

身份：画布本人登录 Cookie。

输入：画布 UUIDv4。

成功：200 `{enabled,token}`。关闭或归档时 `token` 为 `null`。

错误：404 `CANVAS_NOT_FOUND`。

副作用：只读。

## PUT /api/v1/canvases/{id}/share

身份：画布本人登录 Cookie。

输入：画布 UUIDv4 与 `{requestId,enabled,rotate?}`。开启时可选 `rotate:true`。

成功：200 `{enabled,token}`。开启时令牌为 43 字符区分大小写的 base64url 字符串，关闭时为 `null`。已开启的分享保持令牌，直到关闭或显式轮换。

错误：404 `CANVAS_NOT_FOUND`，归档返回 409。关闭时传 `rotate:true` 返回 400 `BODY_INVALID`。

副作用：关闭或轮换提交后，旧链接的匿名读取和新导入返回 404。此前已经签发的地址按各自原有时限到期。

## GET /api/v1/canvas-shares/{token}

身份：持有效分享令牌的匿名访客。

输入：分享令牌。

成功：200 `{title,document,nodeStates}`。布局保留视口、节点和组位置、数值宽高、父组、连线及字符串型自定义名称 `props.label`，并使用本快照内的节点和边标识。节点状态为 `{nodeId,currentResultId,outputs}`，输出为选中批次内仍可公开的 `{resultId,index,text}` 或 `{resultId,index,assetId}`。没有选中结果的媒体节点可以展示直接保存在节点 `props.assetId` 的本人普通媒体。选中的结果无法公开时，该节点公开结果为空。

剪辑节点（含空工程和组内节点）以 `free-canvas-node` 返回，`props.nodeType` 为 `clip`，按已有布局提供坐标、数值尺寸、字符串型自定义名称 `props.label` 和快照内的父组编号。若节点缺少尺寸且剪辑保存了合法 `aspectRatio`，分享快照按保存的 `resolution`（缺省为 `1080p`）补齐 `width` 与 `height`。剪辑存在可见的首个图片片段时返回 `coverAssetId`，存在就绪的首个视频静态派生图时优先使用 `poster`，缺失后才使用 `thumbnail`，并返回对应的 `coverAssetId`。首个片段带有裁剪构图时才返回白名单字段组成的 `coverTransform`，视频没有就绪派生图时不返回封面或构图。首个片段按 `start` 最小选择，同一时间按轨道编号更高者优先，并跳过隐藏片段和隐藏轨道。封面仅在片段源键仍与当前画布公开普通资产一致时投影，跨账号授权资产和认证素材不投影。入边通过 `businessBindings` 给出快照内的来源节点、目标节点和顺序。节点状态为 `{nodeId,currentResultId:null,outputs:[]}`。不返回 `props.clip`、`referenceInputs`、源版本键、轨道或字幕，不授予工程读取、编辑或导出权限。

错误：令牌不存在、已失效，或者源画布无法继续公开时返回 404 `SHARE_NOT_FOUND`。

副作用：只读，返回目前已保存的分享投影。公开媒体来自作者本人持有的普通媒体位置。节点参数、认证素材、上游执行输入和旧批次留在源画布的私有接口中。

## GET /api/v1/canvas-shares/{token}/assets/{assetId}

身份：持有效分享令牌的匿名访客。

输入：分享令牌和快照中可见的普通资产或剪辑 `coverAssetId` UUIDv4。

成功：200 `{assetId,url,expiresIn:600}`，`url` 用于内联读取私有 COS 原件或视频 `poster`/`thumbnail` 静态派生图，`expiresIn` 表示签名的最短剩余秒数。视频剪辑封面优先签发 `poster`，仅在其不可用时签发 `thumbnail`。

错误：链接失效或媒体当前未出现在该链接的允许投影时，返回 404 `SHARE_NOT_FOUND`。

副作用：只签发当前快照可见媒体的读取地址。关闭或轮换提交后停止签发旧链接的地址。

## POST /api/v1/canvas-shares/{token}/imports

身份：接收者本人登录 Cookie。

输入：有效分享令牌与 `{requestId}`。

成功：202 `{operationId}`，以 [操作查询](#get-apiv1canvas-operationsoperationid)查看结果。

错误：新请求使用失效链接返回 404 `SHARE_NOT_FOUND`。受理后在执行事务中重新核验原令牌，已关闭或轮换的操作以该错误收敛为 `failed`。原请求重放继续返回同一操作 ID。

副作用：以执行时公开的已保存版本为准，为接收者新建项目和画布。导入前移除剪辑节点及关联边，对剩余节点和边独立编号，保留其布局、字符串型自定义名称 `props.label` 和可见输出。接收者通过 [资产批量解析](assets.md#post-apiv1assetsresolve)传入本人接收画布的 `canvasId` 重新签发媒体，完成后源分享撤销不影响该画布或本人复制所得画布的可读性。位置清除后释放相应持有，底层媒体和存储计量沿用原对象。接收者可再次分享自己的普通媒体。授权原件只在接收者的私有画布中使用，匿名快照、匿名签名及再次克隆均隐藏授权原件。

没有正式结果时，节点顶层 `props.assetId` 仅用于展示。该位置的跨账号授权媒体不会自动成为本节点的参考输入，也不会单独阻止生成。通过启用的上游连线、显式参数或操作支持的嵌套独立槽使用授权媒体，或对授权视频执行抽帧、裁剪时，执行入口在持久入队和上游提交前返回 409 `CANVAS_GRANTED_MEDIA_READ_ONLY`。

跨账号授权图片在接收画布中解析时，原件和同一归属的有效 WebP 缩略图使用内联签名，返回 `expiresIn:600`。缩略图缺失或已进入回收流程时，`thumbnailUrl` 为 null，原件仍可读取。

分享者永久注销后，接收者及其本人复制的画布继续按已保存的授权位置重签对应原件。归档画布保留媒体。删除节点、清空媒体位置、永久删除接收画布或接收者永久注销后，最后一个活动授权释放的原件由共享 GC 按精确键回收。[永久注销与清理](../auth.md#永久注销与清理) · [共享精确键 GC](../integrations/cos.md#账号注销与共享精确键-gc)

## POST /api/v1/canvases/{id}/media-waveforms

身份：本人登录 Cookie。仅限活动项目中的活动画布，无需编辑租约。

输入：`{requestId,assetId}`，资产为本人在该画布已持有的音频或视频原件。每次调用均核验当前持有关系。

成功：返回 `{jobId,assetId,state,errorCode,peaks,durationSeconds}`。非终态返回 202，终态返回 200。仅 `succeeded` 提供峰值数组和秒数，其他状态二者均为 `null`。轮询时原样提交同一请求体，按 `state` 判断结果。

错误：400 `BODY_INVALID` 或 `MEDIA_INPUT_INVALID`，404 `CANVAS_NOT_FOUND` 或 `ASSET_NOT_FOUND`，409 `REQUEST_CONFLICT`、`CANVAS_ARCHIVED` 或 `PROJECT_ARCHIVED`，503 `CANVAS_MEDIA_UNAVAILABLE`。

副作用：先查原请求，再复用本人同一原件已成功的波形，未命中时创建私有 `audio.waveform` 作业。波形不会创建画布节点、生成历史或新的画布修订。

## GET /api/v1/canvases/{id}/nodes/{nodeId}/results

身份：本人登录 Cookie。

输入：画布 UUIDv4 与节点 ID。

成功：200 `{nodeId,currentResultId,outputVersion,batches}`。每批为 `{batchId,usedInputs,createdAt,outputs}`，依写入顺序返回。批次输出含 `resultId`、`index` 和 `text`、`assetId`、`materialId` 三者之一。归档结果保留。

错误：404 `CANVAS_NOT_FOUND` 或 `NODE_NOT_FOUND`。

副作用：只读。统一资产库的历史可见性变化不会移除批次结果。

## POST /api/v1/canvases/{id}/nodes/{nodeId}/results

身份：本人登录 Cookie。

输入：画布 UUIDv4、节点 ID、`requestId`、非负整数 `expectedOutputVersion`，以及 `text`、`assetId` 或 `materialId` 三者之一。完整 JSON 请求体的 UTF-8 编码上限为 256 KiB。文本原样保存。媒体由服务端核验来源和类型。

成功：201 节点状态和新的 `batch`。新输出成为当前结果，`outputVersion` 增加 1。

错误：400 `BODY_INVALID`，404 `CANVAS_NOT_FOUND`、`NODE_NOT_FOUND`、`ASSET_NOT_FOUND` 或 `MATERIAL_NOT_FOUND`，409 `OUTPUT_VERSION_CONFLICT`、`CANVAS_ARCHIVED` 或 `PROJECT_ARCHIVED`。请求体超过 256 KiB 时返回 413 `BODY_TOO_LARGE`。

副作用：写入单输出批次和持久媒体引用。同项目未归档画布已保存持有的本人就绪媒体可直接登记，目标画布独立持有该结果。音频节点按资产依次从本人同项目未归档画布的原结果、活跃生成历史、活跃个人库继承不可变的 `transcript`，跨账号授权仅查当前画布的授权结果。修改提示词草稿不改变台词。无台词的本地上传结果省略该字段。

确认后的画布直传视频以每原件唯一请求身份排入 `video.derivatives` 的 `canvas` 档。原件可立即使用，派生就绪后可在画布资产解析中取得预览和 HLS 地址。手工登记不会新增统一资产库生成历史或个人库条目。

## PUT /api/v1/canvases/{id}/nodes/{nodeId}/current-result

身份：本人登录 Cookie。

输入：画布 UUIDv4、节点 ID 与 `{requestId,expectedOutputVersion,resultId}`。

成功：200 节点状态。当前结果改变时 `outputVersion` 增加 1，选中当前结果时保留原版本。

错误：剪辑节点返回 400 `BODY_INVALID`。404 `CANVAS_NOT_FOUND`、`NODE_NOT_FOUND` 或 `RESULT_NOT_FOUND`，409 `OUTPUT_VERSION_CONFLICT`、`CANVAS_ARCHIVED` 或 `PROJECT_ARCHIVED`。

副作用：只切换当前结果指针，保留全部批次及其持久媒体引用。

### 图片节点执行

图片生成和编辑默认在事务中读取同一修订下启用的直接上游连线，按绑定的 `order` 和文档次序冻结上游选中的结果。缺少所需的上游结果时拒绝受理。切换本节点的历史结果会改变下游连线读到的内容，不会自动给本节点下次执行添加参考图。顶层 `props.assetId` 仅供没有正式结果的节点展示。

- `image.generate` 只使用启用的直接上游连线和请求中显式提供的 `parameters.imageAssetId` 或 `parameters.imageAssetIds` 作为参考图来源，不读取本节点保存的媒体槽。
- `image.erase` 只读取请求指定的原图和蒙版，跳过上游图片、文本连线和本节点参考槽。执行和结果批次的 `usedInputs` 均为 `[]`。
- `image.edit` 同时传入 `maskAssetId` 和显式源图（`imageAssetId` 或非空 `imageAssetIds`）时，只使用指定的源图、蒙版和请求中的非空 `prompt`。不读取启用的直接上游连线（图片和文本）或本节点保存的独立参考槽。执行和结果批次的 `usedInputs` 均为 `[]`。
- `image.edit` 未显式指定源图（包括 `imageAssetIds: []`）或未传蒙版时，依次合并启用的直接上游连线、本节点按槽顺序保存的非顶层嵌套独立槽和请求显式指定的参考图。读取独立槽时排除整个顶层位置，包括 `props.assetId` 和 `props.materialId`。蒙版由 `maskAssetId` 单独指定。

多个来源使用同一底层媒体时，保留原有位置和上游身份，按首次出现顺序给图片服务提供唯一媒体 ID。客户端在同一个 `imageAssetIds` 数组中重复传入 ID 时返回 400。

**重开与当前输出**　执行查询和节点批次保留 `usedInputs` 的 `{nodeId,resultId,outputVersion}`。前端比较它与当前节点状态，即可显示上游更新。后台结果可继续结算至已归档画布；当节点输出版本已经改变时，只追加结果批次。删除后重新出现的同 ID 节点有新的生命周期，旧执行仍可查询，结果不会写入新节点。

**统一媒体历史**　图片服务在每个输出首次物化时按原序号登记一条 U1 历史。远端生图和模型编辑携带画布上下文、项目 ID 以及受理时冻结的来源快照，包括节点和有序上游结果身份。生图的 `displayPrompt` 是请求正文和有序上游正文的可见原文。模型编辑和浏览器变换的历史提示词为 `null`。执行快照的 `providerPrompt` 保留请求正文，并将有序上游正文转义为素材块。原生受理回执缺失时，按冻结请求的摘要核对幂等身份。已有原生任务 ID 时，沿该任务的检查点恢复。

## POST /api/v1/canvases/{id}/executions

身份：本人登录 Cookie。

输入：`{requestId,nodeId,baseRevision,expectedOutputVersion,operation,modelRef?,expectedCapabilitiesVersion?,parameters}`。支持下列操作。

- `text.generate` 在文本节点执行单轮无会话文本请求。省略 `modelRef` 时按[聊天默认规则](providers.md#get-apiv1providersonelinkmodels)选择模型。参数只接受可选 `prompt`。
- `image.generate` 以已选文本及请求提示词生成图片，按路由能力接受参考图。
- `image.erase` 用消除笔编辑，`parameters` 仅接受 `{imageAssetId,maskAssetId}`，分别为本人原图和 PNG 蒙版的 UUIDv4。传入 `modelRef`（含 null）、`prompt`、`imageAssetIds`、`maskMode` 或其他额外字段返回 400 `BODY_INVALID`。执行视图和历史的 `displayPrompt` 均为 `null`。
- `image.edit` 使用参考图编辑。蒙版重绘的 `n` 最多为 8，超限时图片准入以 `IMAGE_INPUT_INVALID` 拒绝，不提交生图。传 `maskAssetId` 引用本人 PNG 蒙版时，使用[平台局部涂抹重绘](../providers.md#局部涂抹重绘)，须省略 `modelRef`，传 null 同样返回 400 `BODY_INVALID`。
  - 同时传入 `maskAssetId` 和显式源图（`imageAssetId` 或非空 `imageAssetIds`）时，只使用指定的源图、蒙版和请求中的 `prompt`，不读取启用的直接上游连线（图片和文本）或本节点保存的独立参考槽。此时省略 `prompt` 或只传空白返回 400 `BODY_INVALID`，执行和结果批次的 `usedInputs` 均为 `[]`。
  - 未显式指定源图或未传蒙版时，沿用[图片节点执行](#图片节点执行)的合并规则。 局部重绘保留请求原文和参考顺序，取首张原图作为视觉定位和语义编辑的目标。蒙版只用于标记预览，内部指令不进入历史。
- `image.outpaint` 提交 `parameters: {imageAssetId,geometry,prompt?}`。`imageAssetId` 指定唯一的本人原图，忽略上游图片、文本连线和本节点独立槽。执行和结果批次的 `usedInputs` 均为 `[]`。`geometry` 含 `left,top,right,bottom` 四个非负安全整数，单位为像素，至少一边大于零。省略 `prompt`、传空字符串或纯空白时，使用与创作对话框相同的自然扩图默认指令，不回显该指令。提示词含非空白字符时原样使用。传入的 `prompt` 须符合图片提示词长度与文本合法性要求。执行视图和历史的 `displayPrompt` 均为 `null`。传入 `modelRef`（含 null）或其他参数返回 400 `BODY_INVALID`。[扩图](../providers.md#扩图)
- `image.smart_upscale` 提交 `parameters: {imageAssetId,size,prompt?,aspectRatio?}`。指定本人图片为唯一参考图，`size` 取 `2K`、`3K` 或 `4K`。提示词由 `prompt` 或已选上游文本提供，图像连线和独立槽省略。传入 `modelRef`（含 null）或其他参数返回 400 `BODY_INVALID`。[智能超清](../providers.md#智能超清)
- `image.transform` 登记浏览器裁剪或翻转的已确认私有 PNG。输入 `parameters: {sourceAssetId,assetId}`，二者为不同的本人资产。省略 `modelRef`。
- `video.generate` 在视频节点生成。提供 `modelRef`、`expectedCapabilitiesVersion` 及原生视频模式参数。上游正文可提供 `prompt`，详情见下文。
- `audio.generate` 在配音节点生成。提供 `modelRef` 和 `parameters: {voiceRef,text?,segments?,parameters?}`，内层参数允许 `speed,volume,pitch,format,emotion`，不接受 `voiceModify`。普通台词可指定整段情绪，或仅用上游文本。分段时 `segments` 为非空数组，每段仅含非空 `text` 和可选 `emotion`，必须指定 `format: "mp3"`，不能同时传外层台词或整段情绪。上游非空正文按顺序用两个换行连接，分段时整体作为无情绪尾段。仅支持分段的模型可用，相邻同情绪或相邻普通段合并计费。合并后的台词含已知情绪开闭标签（如 `{happy}`、`{/sad}`，不区分大小写）时返回 400 `AUDIO_TEXT_MARKER_INVALID`，不创建执行。普通 `{变量}` 照常保留。
- `video.extract_frame` 从已选的源视频提取一帧。顶层 `nodeId` 和 `expectedOutputVersion` 指源，`parameters: {timestampSeconds,targetNodeId,expectedTargetOutputVersion?}` 指时间和图片目标，0 秒有效。
- `video.trim` 从已选的源视频裁剪时段。顶层字段同抽帧，`parameters: {startSeconds,endSeconds,targetNodeId,expectedTargetOutputVersion?}` 指时间段和视频目标，0 秒可为起点。
- `clip.render` 导出已保存的剪辑工程。仅允许下文所列字段，先保存成功再提交该修订。

普通生成和无蒙版编辑传 `modelRef`。文本以已选正文或请求提示词提供。参考输入可使用 `imageAssetId` 或 `imageAssetIds`。路由参数采用 `async,n,background,moderation,quality,size,aspectRatio,outputFormat,outputCompression,user`，取值和能力由图片服务准入决定。新图片执行在现有快照中保存模型或场景目标，历史仅保存 `modelRef` 的在途执行仍沿原模型运行。

成功：202 执行视图。远端操作初始阶段为 `queued`，浏览器变换在媒体验证和事务提交后返回 `succeeded`。执行视图包含 `executionId,canvasId,nodeId,operation,status,usedInputs,displayPrompt,outputs,errorCode,errorMessage,canCancel,canRecover,createdAt,updatedAt`。输出中 `index` 保留底层序号，成功结果含 `resultId` 及 `assetId` 或 `text`。配音输出同时含 `assetId` 与 `transcript`。视频编辑和剪辑导出同时返回 `targetNodeId`。

错误：非法字段、结构或同步可识别的参数错误返回 400。资源、引用或账号权限不匹配沿用本域 404。版本冲突、归档或缺少本次执行所需的上游结果返回 409。所需原生服务未配置时返回 503。含认证素材的视频在受理前同步核对路由和模式，能力版本过期时返回 409 `VIDEO_CAPABILITIES_STALE`。已受理后的路由、模型能力或运行错误通过执行状态、`errorCode` 和 `errorMessage` 查询。

蒙版编辑、智能超清和扩图在写入新执行前检查场景。本人账号未配置返回 404 `PROVIDER_NOT_CONFIGURED`。账号禁用、凭据被拒、场景未启用或无合格模型分别返回 409 `PROVIDER_DISABLED`、`PROVIDER_AUTH_REJECTED`、`SCENE_NOT_ENABLED`、`SCENE_MODEL_UNAVAILABLE`。已受理请求继续按同一 `requestId` 重放。

消除笔和带蒙版的图片编辑在创建画布执行前检查 OneLink 的 `image.inpaint`，仅启用自定义卡返回 409 `SCENE_CUSTOM_PROVIDER_UNSUPPORTED`。返回 202 后，图片服务在写入图片任务前检查 `chat.vision_understand`。视觉场景不可用时画布执行转为 `failed`，通过 `errorCode` 和 `errorMessage` 返回原因，不创建图片任务。无法识别目标位置时以 `IMAGE_INPUT_INVALID` 提示重新涂抹。两种情况都不提交生图。成功时按模型实际成图登记结果，不保证选区外像素完全不变。

副作用：原子保存输入快照和执行意图。图片、配音、视频和媒体计算以画布执行 ID 幂等受理原生任务。浏览器变换以 COS 条件读取核对已确认原件的 PNG 文件头、尺寸和文件头校验码，再在短事务核对同一原件及版本，写入一批结果和一条编辑历史。结果可用时持有媒体，目标输出版本未变时更新当前结果。

### 剪辑异步导出

使用页面持有的 `X-Canvas-Editor`。请求体上限为 8 KiB，`expectedOutputVersion` 固定为 0，参数只有新视频节点编号。以下示例将已保存的第 7 版剪辑导出到 `video-2`。

```json
{
  "requestId": "3e302817-fd5f-4263-8c98-487371c5a14e",
  "nodeId": "cut",
  "baseRevision": 7,
  "expectedOutputVersion": 0,
  "operation": "clip.render",
  "parameters": { "targetNodeId": "video-2" }
}
```

1. 在已保存的 `baseRevision` 上读取剪辑，只核对时间线使用的来源。优先取上游当前结果，未选择结果时读取节点顶层媒体位置或文本正文。按来源版本核对后，以首次出现顺序去重媒体并建立执行持仓。执行快照冻结原生 `composition.render` 参数、目标编号和落点。`usedInputs` 只记录实际选中的上游结果。
2. 仅字幕或无媒体返回 409 `COMPOSITION_MEDIA_REQUIRED`。来源换版、只读授权、认证素材及目标编号占用分别返回 409 `UPSTREAM_RESULT_CHANGED`、`CANVAS_GRANTED_MEDIA_READ_ONLY`、`CANVAS_VIDEO_MATERIAL_UNSUPPORTED`、`CANVAS_NODE_EXISTS`。修订冲突返回 409 `REVISION_CONFLICT`。非法参数返回 400 `BODY_INVALID`。已选上游正文合计超过 2 MiB 或编译后的原生请求超过 256 KiB 返回 413 `CANVAS_EXECUTION_SNAPSHOT_TOO_LARGE`。
3. 202 表示受理。查询执行列表和详情时按 `executionId` 跟进，`nodeId` 仍指原剪辑。受理未知时核对原请求，禁止自动换号重发。`canRecover:true` 时由持有编辑权的用户明确请求恢复原执行。退出工作台只保存。
4. 成功结算时在最新画布新增独立、无连线的普通视频节点，登记当前结果、画布生成历史和派生视频任务。删除剪辑或其上游不会中止已冻结的导出。客户端重新读取画布及结果，无需另建节点或再次保存。不同版本使用不同请求号和目标编号。失败不建空卡，目标被抢占或文档已达上限时保留现有布局，执行分别报告 `CANVAS_MEDIA_TARGET_CHANGED` 或 `CANVAS_MEDIA_DOCUMENT_LIMIT`。

### 剪辑临时下载

| 用途     | 创建任务                                           | 查询与续签                                                |
| -------- | -------------------------------------------------- | --------------------------------------------------------- |
| 本地 MP4 | `POST /api/v1/canvases/{id}/clip-downloads`        | `GET /api/v1/canvases/{id}/clip-downloads/{jobId}`        |
| 剪映工程 | `POST /api/v1/canvases/{id}/clip-jianying-exports` | `GET /api/v1/canvases/{id}/clip-jianying-exports/{jobId}` |

四个接口都使用本人登录 Cookie，要求画布和所属项目未归档。无需 `X-Canvas-Editor`。先保存画布，再提交已保存的 `baseRevision`。POST 仅接受下列 JSON 字段，最多 8 KiB。MP4 示例为

```json
{
  "requestId": "a9ee6bd9-475b-49fc-88f9-bf90c5ad3bc3",
  "nodeId": "cut",
  "baseRevision": 7
}
```

剪映请求须另传 `"format":"jypack"` 并使用独立的 UUIDv4 请求号。同一用户、画布、请求号和参数重放返回原任务的当前状态。更换节点、版本或导出类型须换号，否则返回 409 `REQUEST_CONFLICT`。GET 只接受对应类型的任务编号，无查询参数。

POST 返回 202，GET 返回 200。响应字段均在顶层，排队时为 `{"jobId":"44ee10a4-3d9a-4a09-8d6d-cbf5e04e1de7","status":"queued"}`。处理中为 `processing`。成功为 `succeeded` 并附 `filename`、`downloadUrl`，下载响应采用附件模式，类型分别为 `video/mp4` 和 `application/zip`。失败为 `failed` 并附 `error.code` 和 `error.message`，例如 `CLIP_RENDER_FAILED`、`JIANYING_ASSET_UNAVAILABLE`、`JIANYING_SOURCE_WINDOW_INVALID`。查询超时或下载中断时继续查询原编号，明确失败后可用新号重新导出。

请求错误沿用 `error.code/message/requestId`。画布、节点、任务不存在或不可见分别返回 404 `CANVAS_NOT_FOUND`、`NODE_NOT_FOUND`、`CLIP_EXPORT_NOT_FOUND`，应与未部署的 `NOT_FOUND` 区分。未登录返回 401，格式错误返回 400，版本、上游换版、无媒体、只读授权或认证素材冲突沿用[剪辑异步导出](#剪辑异步导出)的 409。原件不可用返回 409 `CLIP_SOURCE_UNAVAILABLE`，预检超限返回 413 `JIANYING_EXPORT_TOO_LARGE`。文件已清理或过期返回 410 `CLIP_EXPORT_EXPIRED`，须重新导出。存储暂时不可用时查询返回 503，可重查原任务。

受理时冻结已保存的时间线与实际引用的原件，结束后释放输入。修改或删除剪辑、关闭页面均不取消任务。导出不改变画布版本、节点、连线或结果，不写故事板、个人库、生成历史或画布执行列表，失败不另行导出到画布。主文件和附属文件都只供临时下载。每次成功查询均核验文件并重新签名，响应禁止缓存。

| 配置                                | 默认秒数 | 允许范围 | 生效规则                           |
| ----------------------------------- | -------: | -------- | ---------------------------------- |
| `MIO_CLIP_EXPORT_URL_SECONDS`       |      300 | 1–3600   | 链接有效期不超过文件剩余完整秒数   |
| `MIO_CLIP_EXPORT_RETENTION_SECONDS` |    86400 | 1–604800 | 从任务成功时计时，重签不延长保留期 |

过期后停止签名，撤销下载持有并将临时对象交给共享媒体 GC。物理删除另需 `MIO_ASSETS_MEDIA_GC_DELETE_ENABLED=true` 和独立删除身份，详见 [COS 接入](../integrations/cos.md)。原素材沿用原有持有与回收规则。

剪映包复用[故事板打包器](drama.md#post-apiv1drama-episodesepisodeidjianying-exports)的原件检测、源窗口和压缩限制。保存的[剪辑工程](#剪辑工程)每类最多 6 轨，共 256 个片段、64 份不同媒体、3600 秒。外层 ZIP 最多 128 MiB，两个主 JSON 合计最多 2 MiB。包内含导入说明、字幕文件和 `.jypack`，无分镜清单。网页直接保存 `.jypack`，其中包含字幕和所用原件。同一视频的多个片段引用包内同一份原件，导入后从剪映「本地草稿」打开。

保留可编辑的多轨、时间位置、裁剪、变速、静音与音量、画面变换、字幕及样式。按工程像素尺寸输出，支持非预设比例。字幕字体沿用合成映射，`serif` 和 `Noto Serif CJK SC` 采用衬线字体，其余采用无衬线字体。编辑器主轨与磁吸设置不改变已保存的位置。具体客户端的导入兼容性单独验收。

## GET /api/v1/canvases/{id}/executions

身份：本人登录 Cookie。

输入：画布 UUIDv4，可选 `limit`、`cursor`。

成功：200 `{items,nextCursor}`，执行按受理次序倒序。每页最多 4,000 个上游输入标识，超出该页预算可用游标接着读，列表保留 `errorCode`、`errorMessage`、`usedInputs` 与输出的 `index,resultId,assetId` 等标识。视图反映 `queued`、`running`、`succeeded`、`partial`、`failed`、`unknown` 或 `cancelled`。

错误：404 `CANVAS_NOT_FOUND`，游标非法返回 400 `QUERY_INVALID`。

副作用：只读。已归档画布保留在途和已结算任务查询。使用执行详情读取 `displayPrompt`、`modelObservation`、文本输出与配音转录。

## GET /api/v1/canvases/{id}/executions/{executionId}

身份：本人登录 Cookie。

输入：画布 UUIDv4 和执行 UUIDv4。

成功：200 单个执行视图。

列表和详情均返回 `errorMessage: string | null`。图片、视频、文本和配音在确认拒绝或终态失败时，可提供经过清洗的供应商说明。供应商说明在折叠空白后最多保留 300 个 Unicode 码点，超出追加 `…`。命中已知密钥或规定的敏感格式（如 Bearer 凭据、签名查询参数或上游素材标识）时整条丢弃。执行阶段的确定性 HTTP 错误也可提供公开说明。客户端应按纯文本展示。没有可用说明时返回 `null`，客户端可按 `errorCode` 显示本地提示。状态判断仍以状态和错误码为准。

提交结果未知、等待重试、取消和成功均不保留供应商说明。进入恢复流程或改为新的本地错误时清除旧说明。文本的 `modelObservation` 不含此字段。

错误：404 `EXECUTION_NOT_FOUND`。

副作用：只读。`canCancel` 表示文本协作取消仍可受理。`canRecover` 取决于原任务可用的物化检查点、上游身份和剩余恢复窗口。

## POST /api/v1/canvases/{id}/executions/{executionId}/recover

身份：本人登录 Cookie。

输入：画布 UUIDv4、执行 UUIDv4 和 `{requestId}`。

成功：202 原执行视图。对可恢复任务登记恢复意图，界面通过原 ID 查询结果。

错误：404 `EXECUTION_NOT_FOUND`，不满足已有任务的恢复条件返回 409 `EXECUTION_NOT_RECOVERABLE`，所需下游服务未配置返回 503。

副作用：恢复使用底层既有任务查询或原物化检查点。图像和视频读取原任务检查点。音频恢复在进程越过跨库调用前先消费该意图。若进程在调用前退出，可在原音频任务仍显示可恢复时再次请求。提交结果未知且缺少原生恢复记录的任务保持 `unknown`。

### 文本节点

`text.generate` 通过无会话提示词运行时执行。文本节点从直接上游读取已选正文字节，按连接顺序冻结正文和 `usedInputs`。提供 `parameters.prompt` 时，这段原文单独作为指令，上游正文各进入隔离信封。省略提示词时，将有序正文拼接成一个隔离数据块，配合固定的文本任务指令。该运行时使用本人 BYOK，按选定路由的上下文窗口估算输入和预留输出预算，默认省略推理强度，并只保存文本块。

画布的持久输入快照将直接上游正文限制在共 2 MiB，避免提交合法节点数量的极端图时复制数十 MiB 正文。这项限制与模型接口的参数和预算独立。执行列表仅返回摘要，冻结提示词和模型观测在单个执行详情中查询。

排队文本任务持久化无密钥的路由和凭据版本标识。重新认领排队任务时，只有有效绑定仍一致才在请求内恢复运行时快照。已越过调用标记的执行若失去持有者，按已有持久观测收敛状态，缺少可证实结果时记 `unknown`。模型凭据始终留在内存，执行不会创建 DSH 会话或媒体生成历史。

## POST /api/v1/canvases/{id}/executions/{executionId}/cancel

身份：本人登录 Cookie。

输入：画布 UUIDv4、执行 UUIDv4 和 `{requestId}`。仅支持 `text.generate`。

成功：202 原执行视图。排队执行直接进入 `cancelled`，在途执行接受取消信号后收敛。若已经记录模型的成功结束观测，保留原执行的结算。

错误：404 `EXECUTION_NOT_FOUND`。其他执行类型返回 409 `EXECUTION_CANCEL_UNSUPPORTED`。

副作用：原子登记用户取消意图，提交成功后通知本进程，其他实例从同一持久状态调和。删节点保存采用同样的取消操作。持久调用标记建立后，数据库行锁将运行时交接与取消序列化。先提交的取消阻止交接，外部观测为空。交接后，AbortSignal 在共享运行时内协作停止，物理 HTTP 请求由共享运行时发出。模型如果已经以 `stop` 成功结束，保留实际正文。用户取消与进程关闭以先写入的原因裁决。观测到用户主动中止时保存 `aborted`，进程或网络中断导致结果未知时保存 `unknown`，同一执行提交模型至多一次。

### 视频、配音和媒体编辑

视频沿用 `GET /api/v1/compute/video-capabilities/{modelRef}` 和路由参数。前端将所读的能力版本随画布请求提交。`video.generate` 使用请求显式指定的媒体、启用的直接上游连线和本节点非顶层嵌套独立槽。顶层 `props.assetId`、`props.materialId` 和本节点选中的历史结果不会自动加入参考输入。直接上游的已选正文保留原字节，支持普通图片、视频和配音资产。按画布保存的拖线源、文本源、按槽排序的参考输入读取，后续再改选择不会改变已经提交的任务。

首尾帧可显式指定 `firstFrame:{assetId}` 和 `lastFrame:{assetId}`。画布选择按顺序填入其余帧位置。多参考模式接受原生 `references:[{assetId,mediaType?,role?}]`，同一显式引用数组重复 ID 返回 400。模型准入与具体范围由视频底座判断。[视频能力与计算接口](compute.md#get-apiv1computevideo-capabilitiesmodelref)

上游媒体节点的当前结果可通过本地 `materialId` 引用本人认证素材。视频受理通过共享视频路由和素材服务校验可用模式、归属及远端认证，并在同一事务冻结输入和登记在途引用。本地素材映射缺失或非本人时返回 404 `MATERIAL_NOT_FOUND`。已选素材存在但认证或可用状态已失效时返回 409 `MATERIAL_NOT_ACTIVE`，可引导用户重认证。素材服务未启用时返回 503 `MATERIAL_UNAVAILABLE`。复核遇到网络错误或暂无法核实状态时返回 503 `MATERIAL_VERIFICATION_UNAVAILABLE`。认证图片使用共享的 Seedance `full` 能力。视频模式可用但路由不支持认证图片时返回 400 `VIDEO_MATERIAL_MODE_UNSUPPORTED`。若复核期间上游结果已变化，返回 409 `UPSTREAM_RESULT_CHANGED`，需按当前选择发起。画布响应和文档使用本地 ID。

配音以冻结的选中正文和请求台词提交本人已选音色。画布不接收整段或选区情绪和效果器参数。停顿和语气词按当前配音型号声明提供。新执行在音频任务准入时校验合并正文中的停顿和语气词。标记不符合型号要求时执行失败，错误码为 `AUDIO_TEXT_MARKER_INVALID`，不调用供应商。已就绪输出以原始台词保存 `transcript`，可再次作为视频的普通音频参考。视频生成服务在首次物化时登记带项目 ID、画布上下文和冻结来源快照的 U1 历史，`displayPrompt` 保存用户可见原文，`video_edit` 固定为 `null`。模型请求使用独立的 `providerPrompt`，有序上游正文转义封装为素材块。重复拉取与恢复沿同一原生任务及冻结身份关联输出。

抽帧和裁剪以源节点当前已选的普通视频提交原生媒体计算。新目标由给定的 `targetNodeId` 原子创建。活动目标须提供与当前一致的 `expectedTargetOutputVersion`，并具备匹配的节点类型。结算在最新保存的文档上添加所需的下游边、节点、结果与媒体持有，源节点及其结果保持原样。目标手选已变更时，只追加新批次。若源或目标的生命周期在执行期间改变，执行以 `CANVAS_MEDIA_TARGET_CHANGED` 收敛。若新增边会形成启用连线环或使文档超出保存规模，执行分别以 `CANVAS_MEDIA_EDGE_CYCLE` 或 `CANVAS_MEDIA_DOCUMENT_LIMIT` 收敛，原文档无增量。媒体计算确认的产物进入统一历史，即使后续节点挂载失败也保留。新执行通过画布执行接口恢复，公开媒体计算接口不允许查询、恢复或取消这些业务任务。发版前已受理、未冻结业务上下文的任务继续使用原通道。[媒体计算接口](compute.md#post-apiv1computemedia)

生成、裁剪及剪辑导出的视频挂入画布时触发幂等的 `video.derivatives (profile=canvas)`。已确认的 6 秒分片经原有 `/api/v1/compute/media/{id}/hls` 鉴权消费。资产解析按画布返回可用播放入口。HLS 附属派生文件无独立生成历史。
