# 漫剧 D1 HTTP 契约

[API 导航](index.md)；分期需求见[漫剧工作流 PRD](../tasks/drama-workflow/prd.md#d1--项目分集与总览)。本页只描述 D1 已实现接口，不代表 D2–D6 或生产验收完成。

## 本域共同约定

漫剧与资产同库不同表，使用 `MIO_ASSETS_DATABASE_URL`。配置认证与私有资产后，先显式执行 `pnpm assets:migrate --apply`，再 `pnpm drama:migrate --apply`（本地可用 `pnpm migrate:dev drama --apply`）。迁移全部采用 `CREATE TABLE IF NOT EXISTS`，可重复执行；启动不建表、不改表、不联网，只发现项目表并检查本域六张表及销户写入触发器。未安装项目表时不注册漫剧路由；安装不完整则启动失败。没有额外开关、连接地址或 Canvas 依赖。

身份只来自登录 Cookie，资源只按本人 owner 查询，服务 Bearer 不提供用户身份。他人资源统一 404。GET 提供 Origin 时须精确允许；所有写入（含 DELETE）要求允许的 Origin、`application/json` 对象正文，读完再次核对会话。正文上限 2 MiB、10 秒；未知字段、非法 UTF-8、NUL、缺必填字段快速失败。查询参数不允许重复；仅项目列表接受查询参数。OPTIONS 无需身份、要求允许的 Origin，204 并返回准确允许方法。

成功为 JSON；所有响应 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 和服务端 `X-Request-Id`。错误统一 `{error:{code,message,requestId}}`，不泄露数据库、对象键、供应商 ID 或私有提示词。共同错误：400 BODY_INVALID/QUERY_INVALID；401 UNAUTHORIZED；403 ORIGIN_DENIED/ORIGIN_REQUIRED/ACCOUNT_DELETED；404 NOT_FOUND/PROJECT_NOT_FOUND/EPISODE_NOT_FOUND/STYLE_NOT_FOUND/OPERATION_NOT_FOUND/ASSET_NOT_FOUND/VOICE_NOT_FOUND；405 METHOD_NOT_ALLOWED；408 BODY_TIMEOUT；409 REQUEST_CONFLICT/REVISION_CONFLICT/PROJECT_ARCHIVED/EPISODE_STATUS_CONFLICT/SCRIPT_REQUIRED/EPISODE_NUMBER_CONFLICT/STYLE_IN_USE/VOICE_UNAVAILABLE；413 BODY_TOO_LARGE；415 JSON_REQUIRED；503 DRAMA_UNAVAILABLE/VOICE_UNAVAILABLE。

创建、复制和写稿的 `requestId` 为小写 UUIDv4。同 owner、作用域、归一化输入重放原响应（包括原 revision 或 pending 状态），异参 409 REQUEST_CONFLICT；不会因重放再执行。资源 ID 为小写 UUIDv4。所有修改/删除及复制带正整数 `baseRevision`；过期 409 REVISION_CONFLICT。项目、分集、工作区和风格 revision 从 1 开始。

`Project={id,ownerId,name,description,coverAssetId,narratorVoiceRef,aspectRatio,creationMode,visualStyle,language,notes,status,revision,createdAt,updatedAt}`。项目字段：

- `name` 必填，1–50 个 Unicode 字符且非全空白；`description` 默认空，最多 300 字。
- `aspectRatio` 必填 `16:9 | 9:16 | 1:1`，`creationMode` 必填 `dialogue | narration`。
- `visualStyle` 必填，1–1000 字，允许预设键、自由风格词或 `custom:<styleId>`；custom 必须是本人现存风格。
- `coverAssetId`、`narratorVoiceRef` 可空，默认 null。封面归属、ready 和 GC 排他由资产库在同一事务核验；音色复用供应商音色查询，须本人可用且可用于生成。未配置供应商时非空音色返回 503，不触发目录刷新或配音。
- `language` 默认 `zh-CN`，1–50 字；`notes` 默认空，最多 3000 字。
- `status` 为 active/archived；时间为 ISO 8601 UTC 字符串。

`Episode={id,projectId,episodeNumber,title,summary,text,itemId,status,revision}`：集号为 1–100000 整数、项目内唯一；标题 1–100 字，摘要默认空、最多 3000 字；手工集 itemId=null。`Style={id,name,profile,revision}`：名称 1–50 字且非全空白，profile 非全空白、UTF-8 最多 16 KiB。

## POST /api/v1/drama-projects

身份：当前登录用户。

输入：`{requestId,...项目字段}`，字段及默认值见共同约定。

成功：201 Project；同输入重放返回最初的 Project。

错误：幂等异参 409 REQUEST_CONFLICT；封面不存在/非本人/非 ready/已被 GC 认领为 404 ASSET_NOT_FOUND；自定义风格、音色与其余错误见共同约定。

副作用：同库短事务创建 active 项目、空正文 draft 工作区，并委派资产库建立 cover 持有；任一步失败全部回滚。零物理文件拷贝、零生成历史增量。

## GET /api/v1/drama-projects

身份：当前登录用户。

输入：`q?`（最多 300 字，默认空）、`status=active|archived`（默认 active）、`limit=1..100`（默认 20）、不透明 `cursor?`。

成功：200 `{items:Project[],nextCursor:string|null}`，本人项目按 UUID 降序；q 对名称/描述做大小写不敏感的字面子串搜索（`%`/`_` 不作为通配符）。游标绑定 owner、q 和 status，不是创建时间排序。

错误：无效或不匹配游标 400 QUERY_INVALID；其余见共同约定。

副作用：只读，无外部调用。

## GET /api/v1/drama-projects/{id}

身份：项目所有者，归档仍可读。

输入：项目 ID，无查询参数。

成功：200 Project。

错误：不存在或他人项目 404 PROJECT_NOT_FOUND；其余见共同约定。

副作用：只读。

## PATCH /api/v1/drama-projects/{id}

身份：active 项目所有者。

输入：`{baseRevision,...至少一个项目可编辑字段}`，字段限制同创建，不接受 status/ownerId/revision。

成功：200 Project，revision 加 1。

错误：旧 revision 为 409 REVISION_CONFLICT；归档 409 PROJECT_ARCHIVED；其余见共同约定。

副作用：字段和封面持有同步增释在同一事务。修改 narratorVoiceRef 仅查询可用性并写字段；置 null 仅解绑，绝不级联 TTS、任务或历史。

## DELETE /api/v1/drama-projects/{id}

身份：项目所有者。

输入：JSON `{baseRevision}`。

成功：200 archived Project；首次封存 revision 加 1；已封存且 revision 匹配则读回。

错误：旧 revision 409 REVISION_CONFLICT；其余见共同约定。

副作用：固定封存、不物理删除，不释放任何有效持有；停止新的项目/分集写入与复制执行。归档封面仍经既有 [`POST /api/v1/assets/resolve`](assets.md#post-apiv1assetsresolve) 传 `dramaProjectId` 重签/单文件下载，不新增 U4 接口。

## POST /api/v1/drama-projects/{id}/copies

身份：active 项目所有者。

输入：`{requestId,baseRevision,name?}`，name 限制同项目名称，缺省沿用源名称。

成功：202 `{id,projectId,state,errorCode}`；id 是 operation ID，projectId 是目标项目 ID，state 初始 pending。重放返回原受理响应，完成情况通过 operation 查询。

错误：源 revision 冲突、归档、幂等冲突等见共同约定。

副作用：事务冻结项目、工作区正文与分集快照，生成新项目/分集 ID，按稳定位置为新项目建立独立资产持有。后台本地短事务创建结构并结算 succeeded，重启可恢复；不复制会话、在途生成任务或物理对象，不新增 U1 历史。dialogue 工作区复制为 draft；正在 editing 的分集降至 storyboarded，排除在途编辑执行。D1 的真实媒体字段只有封面；九类位置复制/分集重映射接缝已预留，下游业务表随相应批次接入。若源项目先封存，操作为 failed/PROJECT_ARCHIVED，并释放此次目标预留持有。

## GET /api/v1/drama-operations/{operationId}

身份：操作所有者。

输入：操作 ID，无查询参数。

成功：200 `{id,projectId,state:pending|succeeded|failed,errorCode:null|string}`。

错误：他人或不存在 404 OPERATION_NOT_FOUND；其余见共同约定。

副作用：只读，不借查询重新提交任务。

## GET /api/v1/drama-projects/{id}/overview

身份：项目所有者，归档仍可读。

输入：项目 ID，无查询参数。

成功：200 `{project,script:{stage,revision,hasText},episodes:[{...分集摘要,hasScript}],progress:{episodes,scripted,edited},subjects:{character:{total,finalized},scene:{total,finalized},prop:{total,finalized}},media:{subjects:[],shots:[],audio:[],films:[]}}`。分集摘要不含 text，按 episodeNumber/id 有序；scripted 计非 draft 集数，edited 计已 edited 集数。D1 主体统计为零、四类媒体为空，未落表域不作推测性查询；D3–D6 再接当前定稿主体、镜头选用媒体、音频位置与倒序全部成功成片版本。

错误：他人或不存在项目 404 PROJECT_NOT_FOUND；其余见共同约定。

副作用：单接口只读进度与资产摘要，不建立持有、不生成历史、不签 URL、不进行媒体写入或在途任务结算。

## GET /api/v1/drama-projects/{id}/episodes

身份：项目所有者。

输入：项目 ID，无查询参数。

成功：200 `{items:Episode[]}`，按 episodeNumber/id 排序，含手工正文。

错误：他人或不存在项目 404 PROJECT_NOT_FOUND；其余见共同约定。

副作用：只读，归档仍可读。

## POST /api/v1/drama-projects/{id}/episodes

身份：active 项目所有者。

输入：`{requestId,episodeNumber,title,summary?}`。

成功：201 Episode，空正文、draft、revision=1。

错误：相同集号 409 EPISODE_NUMBER_CONFLICT；其余见共同约定。

副作用：同库创建手工分集；无生成、历史或会话副作用。

## PATCH /api/v1/drama-episodes/{episodeId}

身份：分集及其 active 项目所有者。

输入：`{baseRevision,episodeNumber?,title?,summary?,status?}`，至少一个修改字段。

成功：200 Episode，revision 加 1。

错误：状态不相邻前进或试图进入 editing 为 409 EPISODE_STATUS_CONFLICT；空白正文进入 scripted 为 409 SCRIPT_REQUIRED；其余见共同约定。

副作用：仅修改元数据和明确状态。状态按 `draft → scripted → extracted → storyboarded → editing → edited` 单向相邻推进（原状态可保持）；通用 PATCH 不能进入 editing，也不能跳过它进入 edited。进入 editing 留给专用剪辑接口。

## DELETE /api/v1/drama-episodes/{episodeId}

身份：分集及其 active 项目所有者。

输入：JSON `{baseRevision}`。

成功：200 `{id,deleted:true}`。

错误：旧版本、归档或他人等见共同约定。

副作用：同事务删除该集并委派资产库释放 `episode/<episodeId>/...` 全部位置持有，不影响 cover、其他集、生成历史或物理文件。

## PUT /api/v1/drama-episodes/{episodeId}/script

身份：分集及其 active 项目所有者。

输入：`{requestId,baseRevision,text}`，text UTF-8 最多 256 KiB，可为空。

成功：200 Episode，revision 加 1；非全空白正文令 draft 进入 scripted，已前进状态不回退。同请求重放原结果。

错误：过期 409 REVISION_CONFLICT；异参重放 409 REQUEST_CONFLICT；其余见共同约定。

副作用：写单集正文，不启动模型/媒体任务、不新增生成历史。D1 不提供项目级修订/对话采纳，留给 D2。

## GET /api/v1/visual-styles

身份：当前登录用户。

输入：无查询参数。

成功：200 `{items:Style[]}`，本人风格按 ID 有序。

错误：见共同约定。

副作用：只读用户级自定义风格；不混入全局预设。

## POST /api/v1/visual-styles

身份：当前登录用户。

输入：`{requestId,name,profile}`，限制见共同约定。

成功：201 Style，revision=1；同输入重放原结果。

错误：异参重放 409 REQUEST_CONFLICT；其余见共同约定。

副作用：创建用户级风格，不生成媒体。

## PATCH /api/v1/visual-styles/{id}

身份：风格所有者。

输入：`{baseRevision,name?,profile?}`，至少一个修改字段。

成功：200 Style，revision 加 1。

错误：旧 revision 409 REVISION_CONFLICT；他人或不存在 404 STYLE_NOT_FOUND；其余见共同约定。

副作用：更新风格定义，不改项目 revision，不级联生成。

## DELETE /api/v1/visual-styles/{id}

身份：风格所有者。

输入：JSON `{baseRevision}`。

成功：200 `{id,deleted:true}`。

错误：被本人项目（含归档）或 pending 复制快照使用时 409 STYLE_IN_USE；其余见共同约定。

副作用：仅删除未使用的自定义风格；先解除项目绑定后可删，不制造悬空 custom 引用。

### 持有与永久销户

稳定位置相对于项目：`cover`；其余为 `[episode/<episodeId>/]<kind>/<id>`，kind 为 `source | subject | shot-candidate | creation-form | shot-audio | composition | render | export`。主体候选/参考、composition 时间线/素材箱各使用不同稳定 id；旧可恢复分镜版本使用各自 id，不覆盖旧持有。业务事务只调用共享资产库引用原语，不自行核验对象大小、记账、去重或物理 GC。归档持续保留全部持有。

六张本域表均注册永久销户 INSERT/UPDATE 屏障；清理运行时发现 drama 域，按有界批次删除操作/请求、分集、工作区、项目和本人风格，并以同事务 receipt 记录 remaining。在 drama 清空后才进入共享持有释放与物理 GC；不能只安装触发器而遗留业务正文。账号清理不扩展任何远端供应商删除授权。参见[永久注销](../auth.md#永久注销与清理)。
