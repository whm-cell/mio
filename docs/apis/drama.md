# 漫剧 D1–D6 HTTP 契约

[API 导航](index.md)；分期需求见[漫剧工作流 PRD](../tasks/drama-workflow/prd.md)。本页描述当前后端接口。分期验证结果与业务接受见任务成果索引。

## 本域共同约定

漫剧与资产同库不同表，使用 `MIO_ASSETS_DATABASE_URL`。配置认证与私有资产后，先显式执行 `pnpm assets:migrate --apply`，再 `pnpm drama:migrate --apply`（本地可用 `pnpm migrate:dev drama --apply`）。已有环境升级候选快照只需执行一次 `pnpm drama:migrate --apply`，为主体和镜头候选增加可空的 `generation_snapshot jsonb`，不回填历史候选。迁移以幂等建表/索引安装本域十九张表；启动不建表、不改表、不联网，只发现项目表并检查本域列与销户写入触发器。未安装项目表时不注册漫剧路由；安装不完整则启动失败。D2a 任务需配置现有 BYOK 供应商与 PromptRuntime；对话另需既有对话配置及 `pnpm conversations:migrate --apply`，以安装请求与原生输入消息的持久关联。没有额外开关、连接地址或 Canvas 依赖。

局部涂抹重绘沿用漫剧显式迁移。迁移为 `mio_drama_tasks` 增加可空 `scene_key`，使 `model_ref` 可空，并用数据库约束要求两列恰有一列填写。重复执行保留存量任务及原模型引用。启动只读检查两列和约束。

身份只来自登录 Cookie，资源只按本人 owner 查询，服务 Bearer 不提供用户身份。他人资源统一 404。GET 提供 Origin 时须精确允许；所有写入（含 DELETE）要求允许的 Origin、`application/json` 对象正文，并在读取正文前完成单次会话鉴权。正文读取限时 10 秒。仅 `PUT /api/v1/drama-projects/{id}/script/text` 的 JSON 正文上限为 4 MiB，其他写入仍为 2 MiB。未知字段、非法 UTF-8、NUL、缺必填字段快速失败。查询参数不允许重复；项目列表、主体列表和主体同源历史接受各自白名单查询参数。OPTIONS 无需身份、要求允许的 Origin，204 并返回准确允许方法。

成功为 JSON；所有响应 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 和服务端 `X-Request-Id`。错误统一 `{error:{code,message,requestId}}`，不泄露数据库、对象键、供应商 ID 或私有提示词。鉴权后有可公开的校验或拒绝原因时，`message` 返回具体说明，否则等于 `code`。共同错误：400 BODY_INVALID/QUERY_INVALID；401 UNAUTHORIZED；403 ORIGIN_DENIED/ORIGIN_REQUIRED/ACCOUNT_DELETED；404 NOT_FOUND/PROJECT_NOT_FOUND/EPISODE_NOT_FOUND/STYLE_NOT_FOUND/OPERATION_NOT_FOUND/ASSET_NOT_FOUND/VOICE_NOT_FOUND；405 METHOD_NOT_ALLOWED；408 BODY_TIMEOUT；409 REQUEST_CONFLICT/REVISION_CONFLICT/PROJECT_ARCHIVED/EPISODE_STATUS_CONFLICT/SCRIPT_REQUIRED/EPISODE_NUMBER_CONFLICT/STYLE_IN_USE/VOICE_UNAVAILABLE；413 BODY_TOO_LARGE；415 JSON_REQUIRED；503 DRAMA_UNAVAILABLE/VOICE_UNAVAILABLE。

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

成功：200 `{items:(Project & {lastActivityAt:string})[],nextCursor:string|null}`，本人项目按 UUID 降序。q 对名称和描述做大小写不敏感的字面子串搜索（`%` 和 `_` 不作为通配符）。游标绑定 owner、q 和 status。

仅列表返回 `lastActivityAt`（ISO 8601 UTC 字符串）。读取时取本人该项目的 `updatedAt`、最近手动内容保存时间（剧本、分集、主体、分镜及合成编辑）、活跃资产历史（`state=active`，含成片渲染）的最近完成时间和成功任务（`state=succeeded`）的最近创建时间中的最大值。手动内容保存与业务写入在同一事务记时，不改变项目版本或项目自身的更新时间。重复请求回放、未实际写入的操作及失败事务不记时。历史项目无需回填。`updatedAt` 仍表示项目自身的更新时间。活动时间不参与排序或游标计算。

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

副作用：固定封存、不物理删除，不释放任何有效持有；停止新的项目/分集写入与复制执行。归档封面和导入原件仍经既有 [`POST /api/v1/assets/resolve`](assets.md#post-apiv1assetsresolve) 传 `dramaProjectId` 重签/单文件下载，不新增 U4 接口。

## POST /api/v1/drama-projects/{id}/purge

身份：项目所有者，合法 Origin，另行明确确认。支持活动及已归档项目。

输入：仅 `{requestId,baseRevision}`，使用本人所见版本。

成功：200 `{id,purged:true}`。同一账号、项目、动作和请求号先重放原成功回执。

错误：非本人或项目不存在返回 404 PROJECT_NOT_FOUND。异参重放 409 REQUEST_CONFLICT，版本过期 409 REVISION_CONFLICT，在途、可恢复任务或复制未结算 409 PROJECT_BUSY。

副作用：不可恢复，不入回收站。事务先解除项目内所有版本和位置的持有，再移除业务数据。已生成历史及来源快照保留并标记来源已删，已回收历史仍可在期限内恢复。其他项目、副本及独立成片不受影响。最后一处持有解除后才退额。

## POST /api/v1/drama-projects/{id}/copies

身份：active 项目所有者。

输入：`{requestId,baseRevision,name?}`，name 限制同项目名称，缺省沿用源名称。

成功：202 `{id,projectId,state,errorCode}`；id 是 operation ID，projectId 是目标项目 ID，state 初始 pending。重放返回原受理响应，完成情况通过 operation 查询。

错误：源 revision 冲突、归档、幂等冲突等见共同约定。

副作用：事务冻结项目、工作区正文、当前/已发布结构与分集、已登记的全部导入源文件、各集当前分镜版本的完整有序镜头、镜头主体引用及当前采用的图像/视频/配音/草稿槽、主体字段及出现关系、主体当前定稿候选与参考图集合，生成新项目及各业务对象 ID，按稳定位置为新项目建立独立资产持有。复制的定稿候选保留图片或视频生成快照，新项目独立持有快照引用的本地资产，`taskId` 和 `outputIndex` 置 null。主体未定稿候选和在途任务输入不复制；角色绑定保留本地 voiceRef/materialId，不触发外部操作。后台本地短事务创建结构并结算 succeeded，重启可恢复；不复制会话、任务队列、修订历史或物理对象，不新增 U1 历史。结构的 itemId 保留，目标结构与主体 revision 从 1 开始。目标各集的当前分镜以版本 1 保存，源项目的其它分镜版本及持有留在源项目。目标导入源记录重建项目持有并沿用原 assetId。dialogue 工作区复制为 draft。D2b 安装前已受理的复制快照按原有字段完成。正在 editing 的分集降至 storyboarded，排除在途编辑执行。其余九类位置复制/分集重映射接缝继续保留，下游业务表随相应批次接入。若源项目先封存，操作为 failed/PROJECT_ARCHIVED，并释放此次目标预留持有。

## GET /api/v1/drama-operations/{operationId}

身份：操作所有者。

输入：操作 ID，无查询参数。

成功：200 `{id,projectId,state:pending|succeeded|failed,errorCode:null|string}`。

错误：他人或不存在 404 OPERATION_NOT_FOUND；其余见共同约定。

副作用：只读，不借查询重新提交任务。

## GET /api/v1/drama-projects/{id}/overview

身份：项目所有者，归档仍可读。

输入：项目 ID，无查询参数。

成功：200 `{project,script,episodes,progress,subjects,media}`。media.subjects 为主体当前图：已定稿取定稿候选，未定稿取该主体最新候选；没有任何候选的主体不出现。`progress.subjects.*.finalized` 仍只统计已定稿主体。media.shots 按集号与镜头顺序给出 `{shotId,episodeId,shotNumber,sortOrder,imageAssetId,videoAssetId}`，未定稿的位置为 null。media.audio 给出当前版本片段及位置 `{clipId,assetId,episodeId,shotId,dialogueIndex,durationMs}`。media.films 给出仍属于本项目分集的成功成片，按完成时间和 ID 倒序，每项含 `renderId`、`compositionId`、`episodeId`、`assetId`、`version`、`completedAt`。

错误：他人或不存在项目 404 PROJECT_NOT_FOUND；其余见共同约定。

副作用：单接口只读进度与资产摘要，不建立持有、不生成历史、不签 URL、不进行媒体写入或在途任务结算。

## GET /api/v1/drama-projects/{id}/overview/media

身份：项目所有者，归档仍可读。

输入：必填 `section=storyboards|audio|exports`。仅 storyboards 可选 `episodeId`，省略时按集号跨集排列。可选 `limit=1..10`（默认 10）和 `cursor`，游标仅用于本人、原项目、原分类及相同分集筛选。

成功：200 `{items,nextCursor}`，末页游标为 null。返回的 `resource` 是[下载与保存](assets.md#post-apiv1downloadsresolve)使用的 `{kind:"business_reference",context:{type:"drama_project",id:项目ID},positionId,assetId}`，位置以 `episode/{episodeId}/` 开头，原件授权仍以实际持有为准。

- storyboards 按当前版本集号、镜头顺序返回 `{id,episodeId,shotNumber,sortOrder,name,finalizedMedia}`。id 为镜头 ID。未定稿的 finalizedMedia 为 null，已定稿为 `{candidateId,assetId,mediaType,displayPrompt,createdAt,generation,resource}`，位置后缀 `shot-candidate/{shotId}`。
- audio 按当前版本集号、镜头顺序、对白序号及片段 ID 返回 `{id,assetId,episodeId,shotId,dialogueIndex,durationMs,name,mediaType:"audio",transcript,voiceRef,speed,resource}`。位置后缀 `shot-audio/{shotId}`。本人唯一配音记录和原件、音色一致时补 `voiceSnapshot.{name,source}`、`modelRef`、`parameters.{pitch,volume}`、`completedAt`。旧记录的参数或完成时间可空。
- exports 仅返回仍有对应分集的成功渲染，按完成时间及渲染 ID 降序。每项为 `{id,compositionId,episodeId,assetId,version,name,versionName,mediaType:"video",completedAt,resource}`，取渲染快照中的工程名，版本展示为 V 加版本号，位置后缀 `render/{renderId}`。

错误：非法查询或游标返回 400 QUERY_INVALID，项目不存在或不属于本人返回 404 PROJECT_NOT_FOUND。

副作用：只读，不签发 URL，不写入持有或结算任务。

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

副作用：写单集正文，不启动模型/媒体任务、不新增生成历史。项目级修订/对话采纳见下文 D2a。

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

稳定位置相对于项目：`cover`；其余为 `[episode/<episodeId>/]<kind>/<id>`，kind 为 `source | subject | shot-candidate | creation-form | shot-audio | composition | render | export`。主体候选、当前参考图及候选快照中的参考图共同由 `subject/<subjectId>` 持有。镜头候选及快照引用的图片、视频与音频由 `episode/<episodeId>/shot-candidate/<shotId>` 持有。每个位置按资产 ID 去重。保存候选和同步该位置的持有在同一写事务内完成。任务结算按原有规则释放临时的 `/task/<taskId>` 持有。清空参考、取消定稿、删除生成历史不释放候选仍引用的资产。移除候选时只释放该位置已不再使用的资产。composition 时间线/素材箱与旧可恢复分镜版本使用各自稳定 id，不覆盖旧持有。业务事务将各位置的资产 ID 集合交给共享资产库引用原语，对象大小核验、用量去重、记账和物理 GC 由资产库负责。归档持续保留全部持有。

十九张本域表均注册永久销户 INSERT/UPDATE 屏障；清理运行时发现 drama 域，按有界批次删除任务、不可变修订、结构、操作/请求、主体候选/参考/分集关系、无子项主体、镜头主体关联/候选/配音、无子项镜头、无镜头分镜版本及其源文件、分集、工作区、项目和本人风格，并以同事务 receipt 记录 remaining。父行仅在其子行清空后删除，避免级联绕过每表每轮 100 条的批次上限。在 drama 清空后才进入共享持有释放与物理 GC；不能只安装触发器而遗留业务正文。账号清理不扩展任何远端供应商删除授权。参见[永久注销](../auth.md#永久注销与清理)。

### D2 结构、任务与修订约定

本期实现 `mio_drama_tasks`、`mio_drama_script_revisions`、`mio_drama_structures`。对话设定为 {episodeCount,episodeDurationSeconds}，数值可空，null 表示自动。随工作区正文及不可变修订保存，恢复历史稿时一并恢复。现有数据库用 drama 显式增量迁移增加字段，原有记录默认自动。所有 D2a 写操作除创建/复用对话外均携带 `requestId` 和工作区 `baseRevision`，不使用 Project 或 Episode 的 revision。同作用域同输入重放首次响应，任务的最新状态另由 GET 查询。

`Script={stage,text,revision,conversationId,dialogueSettings,structure,sources,activeTasks}`，stage 为 `draft | dialogue | structured | published`；sources 为最新一次导入的 `[ScriptSource]`（无导入时为空数组），activeTasks 仅含 pending/running 的 `{id,state}`。`structure` 为 null 或 `{revision,data,publishedRevision,publishedData}`；data 是当前结构草稿（可空），publishedData 是最后发布快照（可空），两者分别保留 revision。手改整稿、采纳新的整稿及恢复纯文本修订会清空当前结构并保留发布快照和正式分集。整篇剧本在手工保存、文档导入和对话采纳时去掉开头的 BOM，将 CRLF、CR 统一为 LF，再按 Unicode 码点计数，最多 300,000 个。超限返回 `413 SCRIPT_TOO_LARGE`，提示「剧本正文超过 30 万字符，请精简内容后重试。」保存或导入失败保留原正文和修订号，不启动拆集。published 阶段允许直接编辑或重新提取蓝图。修改整稿、编辑分集、确认、重新分集、单集重写或采纳前仍须先 reopen，否则 409 SCRIPT_PUBLISHED。

ScriptStructure 使用 `mio.drama.structure.v1`，包含 `schema`、`scriptDesign`、`subjects` 和 `items`。草稿、已发布快照、修订和结构化任务输出使用该结构。整包最多 8 MiB。

- `scriptDesign` 包含 `storySynopsis`、`storyBackground`、`worldSetting`、`coreConflict`，分别是故事梗概、故事背景、世界观设定、核心冲突。每项最多 16 KiB。模型生成蓝图时按字段顺序要求 24–220、20–180、18–180、18–180 个有效文字。
- `subjects` 最多 54 项，每项包含 `kind`（`character | scene | prop`）、`name`、`displayRole` 和 `description`。主体名称非空且最多 300 UTF-8 字节，描述最多 16 KiB。非角色的 `displayRole` 为空。
- `items` 为 1–200 个有序条目，每项包含稳定的 UUIDv4 `itemId`、`title`、`keyPlotPoints`、`characters`、`scenes`、`props`、`cliffhanger`、`summary`、`text`。标题非空且最多 100 字，摘要最多 3000 字，单集正文最多 256 KiB UTF-8。模型生成的 `keyPlotPoints` 原始数组为 1–3 条，提示词优先写两条。每条原始值最多 120 UTF-8 字节，去除首尾空白后按 Unicode 码点计为 2–30 字。校验后按首次出现顺序去重，以顿号连接为 `summary`。生成的 `cliffhanger` 原始值最多 320 UTF-8 字节，去除首尾空白后为 1–80 字，句末标点随语气。主体数组只引用冻结蓝图中同类型的完整名称，每个名称至多出现一次。手工摘要可独立编辑。

`Task={id,projectId,requestId,baseRevision,action,itemId,state,modelRef,templateVersion,output,observations,errorCode,errorMessage,settledRevision}`。action 涵盖 `script_confirm | script_resplit | episode_regenerate | script_blueprint_refresh | episode_script_generate | subject_extract | subject_fields | subject_image | subject_edit | storyboard_generate | storyboard_rework | shot_image | shot_image_edit | shot_audio | shot_video | shot_frame | shot_video_trim`；state 为 `pending | running | succeeded | failed | conflicted | unknown`。不返回入模上下文、路由快照或凭证；数据库仅保留加密凭证信封和去除 apiKey 的路由快照。observations 是现有 PromptRuntime 的出站观测摘要，不包含正文/思考/私有提示词。

本人任务的 `errorMessage: string | null` 仅在 `failed` 时提供可公开的校验原因或经脱敏的模型拒绝说明。无可用说明、待执行、执行中、未知、冲突、恢复和成功时均为 null。状态判断和重试规则继续使用 `state` 与 `errorCode`。

主体图片、镜头图片、配音和视频的 `output` 子项以及配音的 `lines` 各自保留可选的 `errorMessage`，旧记录可能缺少此字段。批量任务沿用原有状态优先级，任务失败时取决定状态的首个失败子项的说明。其他子项仍可独立成功或失败，展示时优先采用对应子项的说明。抽帧和裁剪沿用计算服务错误码。

结构化任务受理时冻结输入、所选 `modelRef`、去除密钥的 `ChatRuntimeSnapshot` 和 `templateVersion`。新受理任务需要路由显式声明 `maxOutputTokens`，缺失返回 409 `MODEL_MAX_OUTPUT_TOKENS_REQUIRED`。剧本任务使用 `drama.script_confirm@v1`、`drama.script_resplit@v1`、`drama.episode_regenerate@v1`、`drama.script_blueprint_refresh@v1`、`drama.episode_script_generate@v1`。Mio 向 SDK 提交冻结的 `maxOutputTokens` 与模板预算的较小值。蓝图提取、分集正文、单集重写、正式集正文生成与分镜生成的模板预算为 32,768 tokens。蓝图角色审计、分集大纲、长稿片段事实、长稿连续大纲、蓝图更新、主体发现、主体视觉卡、主体字段整理、分镜返工和工作簿补词的预算为 16,384 tokens。规划时从窗口扣除系统与共享输入的估算、单次有效输出预算及 1024 tokens 余量。有修复的模板须为首轮和修复各预留一份有效输出预算。

剧本确认依次提取蓝图、生成全量大纲、为每集生成正文。冻结蓝图前用完整原稿查漏角色，新增角色需有包含名字的原文证据，已提取的蓝图成员继续保留。失败或未知的审计沿同一任务结算。确认沿用当前有效设定，自动集数由模型按剧情拆集。按集号验证连续大纲，以固定上限 4 并发执行每集正文。每集请求复用相同系统提示、已解析的项目风格、冻结蓝图和完整原稿，末条请求包含本集大纲及上一集的摘要与集尾停点。完稿后优先按标题复用已有条目 ID，其余按顺序复用可用 ID。模型须有 `contextWindow`，缺失为 409 MODEL_CONTEXT_WINDOW_REQUIRED。出站前核对原文及修复预算。

确认的完整原文超出所选窗口时，受理前冻结覆盖全稿的片段。每片同时满足模型提示预算与 256 KiB UTF-8 上限。逐片提取事实与名册时，新增主体须提供包含原名的本片段连续原文。汇总去重后不超过 54 项时，模型只返回 `scriptDesign`，保留全部已核验主体。超过 54 项时，模型还须在 `subjects` 中精选最多 54 个核心主体。每项仅含 `kind` 和 `name`，须精确匹配同一条已核验记录，不得重复。服务端沿用原记录的定位和描述。刷新蓝图时，精选名单还须与已有分集引用的主体合并去重，合计最多 54 项。

原稿有连续分集标题、目标集数匹配且未指示重写时，若每集正文均在 256 KiB 以内，沿用原有标题和正文，首个标题前的原文计入第一集。任一集超限或不满足上述条件时，按模型给出的连续片段范围分集，不跳过或重叠，原文逐字保留。指定集数时，若原片段组合无法满足单集字节上限，分片计划会在完整码点之间补充分界。重新分集的当前正文超预算时复用分片与连续覆盖模式，使用现行已修改的分集正文，沿用冻结蓝图，并按新目标分集。放不下最小片段与修复预算时受理返回 409 MODEL_CONTEXT_BUDGET_INSUFFICIENT。

执行沿用无会话 PromptRuntime、`maxRetries=0` 和每次结构化调用的一次校验修复预算。每次出站前按已冻结的精确型号复核目录和 chat 路由。队列首个调用、各步骤与分块、主体查漏和补词及修复尝试均适用。目录型号缺失、型号下架、chat 路由停用、路由缺失或适配未就绪分别以 `MODEL_NOT_FOUND`、`MODEL_HIDDEN`、`MODEL_ROUTE_DISABLED`、`ADAPTER_PENDING` 结算 `failed`。失效后的尝试零出站，已出站的并行调用继续收敛。预算调整后继续使用受理时冻结的设置。

大纲与单集正文均校验严格 JSON，只接受各层约定的字段。大纲仅返回 `episodes` 根字段，各集从 1 连续编号，有指定集数时须恰好命中。大纲不含 `text`，单集正文须含非空 `text`。生成标题原始值最多 400 UTF-8 字节，去除首尾空白后为 1–100 字。长稿大纲另含严格递增的 `endPart`，最后一集结束于原稿最后一个片段。按 `partBytes` 校验每集连续片段的总字节数，超过 256 KiB 时要求修复分界。任务结算时复核完整结构，超限按 `STRUCTURE_OUTPUT_TOO_LARGE` 失败，不写入工作区。分集修复输入最多携带 20 条诊断，给出字段或数组索引、具体修改要求及适用的蓝图候选名称。

首轮及修复轮的结果均未通过校验时，在各自已有的 `structured` 和 `structured-repair` 观测附加 `validationIssues`，每轮最多 10 条 `{path,code,message}`。诊断采用固定字段和消息，未知路径分量及额外字段名以 `*` 显示。两轮观测照常保留 HTTP 状态、用量和终止原因。服务日志记录任务 ID、action、阶段和同样脱敏的摘要。附加摘要写入失败时，任务仍按已确定的校验结果结算，保留原出站观测。主体校验可一次向修复模型指出多个主体的字段错误，包含主体序号、名称及具体修改要求。引文先匹配连续原文，未命中时才折叠换行与连续空白，保持标点和完整名称边界。

分镜生成与返工的字段诊断见[智能分镜](#post-apiv1drama-episodesepisodeidstoryboardgenerations)。分集生成的诊断码按具体错误记录。

- `STRUCTURE_OBJECT_INVALID` 表示根值或分集条目不是对象，`STRUCTURE_EPISODES_INVALID` 表示集数或分集数组无效。
- `STRUCTURE_FIELD_REQUIRED` 或 `STRUCTURE_FIELD_UNEXPECTED` 表示字段缺失或多余，`STRUCTURE_EPISODE_NUMBER_INVALID` 表示集号与条目位置不符。
- `STRUCTURE_TITLE_INVALID`、`STRUCTURE_TEXT_INVALID`、`STRUCTURE_PLOT_POINTS_INVALID` 或 `STRUCTURE_CLIFFHANGER_INVALID` 分别对应标题、正文、要点或钩子不满足要求。
- `STRUCTURE_SUBJECT_LIST_INVALID` 表示主体列表类型错误，`STRUCTURE_SUBJECT_UNKNOWN` 或 `STRUCTURE_SUBJECT_DUPLICATE` 表示数组成员与同类蓝图名称不匹配或重复。
- `STRUCTURE_END_PART_INVALID` 表示长稿结束片段编号越界、未递增、单集覆盖的片段合计超过 256 KiB 或最后一集未覆盖原稿末尾。JSON 解析错误保留 `INVALID_JSON`。

任一次调用输出截断以 `MODEL_OUTPUT_TRUNCATED` 结束该调用，出站未知沿原任务结算。蓝图或大纲无法完成时结束任务。有任何一集确定失败时停止启动新集，等已启动的集保存观测及成功的逐集正文，部分结果保留在任务内。模型调用或校验导致的分集失败返回 `SCRIPT_DAG_EPISODES_INCOMPLETE`，出站资格失效使用前述具体错误码。仅存在不确定出站时结算 unknown。意外执行异常优先交由 worker 按 unknown/EXECUTION_INTERRUPTED 结算。

worker 在独立连接持有每任务 advisory lock，以防并发执行；数据库事务不跨模型调用。进程丢失后已 running 的任务置 unknown/EXECUTION_INTERRUPTED，不再出站，pending 的任务可继续。成功结算短事务重新核对工作区 baseRevision 与项目状态；一致则写新结构和不可变修订，否则 conflicted，output 保留且不覆盖当前稿。归档项目不再启动 pending 任务；已运行结果不覆盖归档项目。GET 不触发执行或重发。

`ScriptRevision={id,revision,source,text,stage,structure,restoredFrom,createdAt}`；列表省略正文、结构和对话设定，详情额外返回 dialogueSettings。本期写入来源为 manual、dialogue、confirm、publish、upload、xlsx_import；恢复通过 restoredFrom 追溯原修订、保留原 source，绝不修改旧修订。

## GET /api/v1/drama-projects/{id}/script

身份：项目所有者，归档可读。

输入：项目 ID，无查询参数。

成功：200 Script。

错误：见本域共同约定。

副作用：只读，不启动模型或媒体任务。

## PUT /api/v1/drama-projects/{id}/script/text

身份：active 项目所有者。

输入：`{requestId,baseRevision,text}`，text 可空，按整篇剧本规则规范化后最多 300,000 个 Unicode 码点。完整 JSON 请求体最多 4 MiB。

成功：200 工作区 `{stage,text,revision,conversationId}`，追加 manual 修订；已在 dialogue 则保持，否则进入 draft。

错误：整篇超限返回 `413 SCRIPT_TOO_LARGE`，请求体超限返回 `413 BODY_TOO_LARGE`，已发布返回 `409 SCRIPT_PUBLISHED`。其余见共同约定。

副作用：清空当前结构草稿、保留最后发布快照和已有分集；不调用模型，不新增媒体历史。

### D2b 导入原件与结果

先经 [通用资产直传](assets.md#post-apiv1assetsuploads)取得并完成本人原件，导入 JSON 仅携带 `{requestId,baseRevision,assetId}`。`baseRevision` 对应工作区，JSON 正文使用本域 2 MiB 上限。也可用已持有同一原件的复制项目。首次导入后其他项目不能用同一 `assetId` 作为直传导入输入，直到它通过复制取得完整业务持有。

`ScriptSource={id,assetId,kind,summary,createdAt,filename,contentType,size}`。`kind` 为 `upload` 或 `xlsx_import`，`size` 为原件字节数，`summary` 分别为 `{textBytes}` 或 `{episodeCount,shotCount}`。源文件持有与导入修订在同一事务保存。私有原件通过 `POST /api/v1/assets/resolve` 传入 `{assetIds:[assetId],dramaProjectId}`，从返回单项的 `downloadUrl` 下载。归档及有效副本都可重签。成功的同参重放返回原结果且无需再读对象。

读取只接受 ready 的普通直传原件。剧本文档原件最多 10 MiB，超出时提示「剧本文件超过 10 MB，请减小文件后重新上传。」分镜表格原件最多 16 MiB。解压或解码累计最多 32 MiB。读取核对已登记长度，通过固定私有对象的当前 ETag 条件读取并按长度终止。格式、内容或版本不符分别返回 `400 IMPORT_INVALID`、`409 REVISION_CONFLICT`。原件或展开超过上限为 `413 IMPORT_TOO_LARGE`，原件未 ready、已被 GC 认领、他人原件或仅由其他项目持有为 `404 ASSET_NOT_FOUND`；原件长度或读前 ETag 变化为 `409 ASSET_SIZE_MISMATCH/ASSET_SOURCE_CHANGED`。资产读取暂不可用返回 `503 ASSET_STORAGE_UNAVAILABLE`。

## POST /api/v1/drama-projects/{id}/script/sources

身份：active 项目所有者。

输入：共同导入参数。支持 UTF-8 `.txt`（`text/plain`）和 `.md/.markdown`（`text/plain`、`text/markdown` 或 `text/x-markdown`）、`.docx`（OOXML Word MIME）、`.pdf`（`application/pdf`）的可提取文本。按整篇剧本规则规范化后最多 300,000 个 Unicode 码点。

成功：201 `{stage,text,revision,conversationId,source}`。

错误：空正文、无文本层或不支持的文档返回 `400 IMPORT_INVALID`。上传旧版 `.doc` 时提示先转换为 `.docx`。正文超限返回 `413 SCRIPT_TOO_LARGE`。已发布状态须先 reopen，否则返回 `409 SCRIPT_PUBLISHED`。其余见导入原件与本域共同约定。

副作用：同事务写入 `upload` 修订和 `SCRIPT_SOURCE` 持有。以手工整稿相同的规则存正文和阶段，清空当前草稿并保留已发布结构及分集。

## POST /api/v1/drama-projects/{id}/storyboard-imports

身份：active 项目所有者。

输入：共同导入参数，原件为 OOXML 工作簿 MIME 的 `.xlsx` 分镜模板。工作簿须包含 1–200 张有镜头的分集工作表，无集号的分集按有效表顺序分配编号。前 60 行择优识别标准名称或别名表头，允许前置说明、重排列及自定义列，画面描述必填。说明页及仅有歧义标题的工作表跳过。镜号为表内唯一正整数，空镜号按行分配未占用的编号。景别、运镜、角度、构图使用闭集枚举，时长允许 4–15 的整数，文本可加 `s` 或 `秒`，单位前允许空格。缺省为中景、固定机位、平视拍摄、中心构图、5 秒。台词可用“角色：台词”，无说话人的文本按旁白处理。公式读取工作簿已保存的结果。

成功：201 `{stage:'published',text,revision,conversationId,source,episodes}`。`episodes` 依工作表顺序返回 `{episodeId,episodeNumber,title,storyboardSetId,version,shotCount}`。

错误：未改动的模板占位行整行跳过，工作簿无有效表、无效表头、半填行残留占位词、重复集号、未知枚举、公式缺结果或无效内容返回 `400 IMPORT_INVALID`。合并超过 200 个发布条目返回 `409 STRUCTURE_EPISODE_LIMIT`，结构超过既有字节预算返回 `413 IMPORT_TOO_LARGE`。其余见导入原件与本域共同约定。

副作用：按集号沿用匹配分集 ID 及其既有有效结构 `itemId`，更新标题及由镜头描述和对白组成的分集正文。未导入分集继续保留，未被替换且仍有正式分集的已发布条目按原顺序附在导入条目之后。同事务发布结构、追加 `xlsx_import` 修订并为每个导入分集写入与该集关联的当前分镜。首个版本为 1，再导入创建新的当前版本并保留旧版。分集推进到 `storyboarded`，后续阶段与项目整稿原样保留。

原件读取和解析在写事务外执行，提交前再核对工作区和资产，任一持久化失败即回滚。上传及 Excel 导入均只使用文件内容和项目数据，不调用模型、生成任务或 U1 历史。

## POST /api/v1/drama-projects/{id}/script/confirm

身份：active 项目所有者。

输入：`{requestId,baseRevision,modelRef,episodeCount?,episodeDurationSeconds?,instruction?}`；modelRef 非空最多 512 字，episodeCount 为 1–200 整数或 null，episodeDurationSeconds 为 1–3600 整数或 null，instruction 最多 3000 字。提供 null 将该项设为自动，省略则沿用已采纳的设置。确认成功后保存实际采用的两项设置。

成功：202 Task（首次 pending）；成功结算后进入 structured，追加 confirm 修订。

错误：空正文 409 SCRIPT_REQUIRED；预算/模型资格错误在出站前返回；未配置任务端口 503 DRAMA_TASK_UNAVAILABLE；其余见共同约定及任务约定。

副作用：受理持久任务，由 worker 使用现有 BYOK 无会话 PromptRuntime 执行，不写 U1 历史。

## GET /api/v1/drama-projects/{id}/script/structure

身份：项目所有者，归档可读。

输入：项目 ID，无查询参数。

成功：200 `{revision,data,publishedRevision,publishedData}`，data 为当前非空结构草稿。

错误：没有有效当前结构为 409 STRUCTURE_REQUIRED；其余见共同约定。

副作用：只读。仅有发布快照、当前结构已清空时通过 GET script 查看 publishedData。

## PATCH /api/v1/drama-projects/{id}/script/structure

身份：active 项目所有者。

输入：`{requestId,baseRevision,operations}`，operations 为 1–100 个按顺序执行的闭集操作：`{op:'add',item,index}`（0 起始位置）、`{op:'update',itemId,changes}`（至少一项）、`{op:'remove',itemId}`、`{op:'reorder',itemIds}`（当前完整互异 ID 排列）。add 省略的 keyPlotPoints、characters、scenes、props 使用空数组，cliffhanger 使用空字符串。幂等请求比对使用完成缺省值后的输入。update 可选修改 title、summary、text、keyPlotPoints、characters、scenes、props、cliffhanger。手工编辑允许 `keyPlotPoints` 为 0–3 条，每条非空且最多 30 个 Unicode 码点，`cliffhanger` 最多 80 个 Unicode 码点并允许空字符串。条目引用的主体名称沿用 300 UTF-8 字节上限。其余字段上限同 ScriptStructure。

成功：200 `{stage,text,revision,conversationId,structure}`，structure 为更新后的 Structure，追加 manual 修订。已发布的纯蓝图编辑保持 published，其他成功编辑进入 structured。

错误：404 STRUCTURE_ITEM_NOT_FOUND；409 STRUCTURE_REQUIRED/STRUCTURE_ITEM_CONFLICT/STRUCTURE_ORDER_CONFLICT/STRUCTURE_EPISODE_LIMIT/SCRIPT_PUBLISHED；编辑后的完整结构超出大小限额为 413 STRUCTURE_TOO_LARGE，不写入工作区或修订；其余见共同约定。

副作用：在 published 阶段，所有操作均为 `updateDesign`、`addSubject`、`updateSubject` 或 `removeSubject` 时，当前结构和发布快照在同一事务内更新，`publishedData` 与 `data` 一致，`publishedRevision` 与新修订号一致。只要包含 `add`、`update`、`remove` 或 `reorder`，整批返回 409 SCRIPT_PUBLISHED。其他阶段只修改当前草稿。均不改正式分集、集号、分镜版本、镜头或资产持有，不调用模型。

蓝图可在同一 operations 列表里编辑。updateDesign 的 changes 接受四项剧本设计中的一个或多个字段。addSubject 的 subject 包含 kind、name、displayRole、description。updateSubject 用 kind 和旧 name 定位，changes 可改名称、角色定位或描述。removeSubject 接收 kind 和 name。改名与删除同步当前分集的同类主体引用；分集的 ID、正文和顺序保留。重名返回 409 STRUCTURE_SUBJECT_CONFLICT，找不到条目返回 404 STRUCTURE_SUBJECT_NOT_FOUND。

## POST /api/v1/drama-projects/{id}/script/structure/blueprint/extractions

身份：已有当前草稿的 active 项目所有者。

输入：{requestId,baseRevision,modelRef,instruction?}。

成功：202 Task，action 为 script_blueprint_refresh。

错误：无当前结构返回 409 STRUCTURE_REQUIRED，工作区版本不匹配返回 409 REVISION_CONFLICT，模型与预算错误同 confirm。

受理时按现行分集正文和当前蓝图核算单次请求预算。能容纳时单轮提取，不追加角色查漏。超出窗口则在出站前冻结覆盖全文的片段边界，逐段提取事实与有原文证据的主体，按首次出现顺序合并同类同名主体，再按预算压缩片段事实并结合本轮指令汇总设计。合并后超过 54 项时沿用长稿确认的主体精选规则。该路径不生成大纲和分集正文，沿用既有主体数量、设计长度和占位词校验。

副作用：允许在 published 阶段直接提交。成功结算时只更新四项设计与名册，保留仍被引用的主体、分集条目及当前阶段。已发布时在同一事务内同步 `data`、`publishedData` 及两者的修订号，不改正式分集、集号、分镜版本和镜头。任务失败或版本冲突不覆盖工作区，已导入的分镜表仍可使用。

## POST /api/v1/drama-projects/{id}/script/structure/resplit

身份：active 项目所有者。

输入：同 confirm，必须已有有效当前结构，reopen 后可使用保留的结构。按当前结构顺序使用分集标题、剧情点、摘要及现行正文，保留编排页的人工修订。

成功：202 Task，templateVersion=`drama.script_resplit@v1`；成功结算生成新结构修订并进入 structured。优先按标题、其次按顺序沿用已有 itemId，新增分集分配新 ID。

错误：409 STRUCTURE_REQUIRED；其余同 confirm。

副作用：复用当前 scriptDesign 和 subjects 作为冻结蓝图，直接按重分集指令及集数、时长目标执行大纲和正文两阶段。现有发布分集和媒体历史继续保留。

## POST /api/v1/drama-projects/{id}/script/structure/items/{itemId}/regenerate

身份：active 项目所有者。

输入：同 confirm；itemId 为当前结构的稳定条目 ID，任务使用该条目的正文且只重写该条目，集数固定 1。

成功：202 Task，templateVersion=`drama.episode_regenerate@v1`；成功结算更新指定条目并保留其他条目、整体设定和主体提纲。

错误：404 STRUCTURE_ITEM_NOT_FOUND、409 STRUCTURE_REQUIRED；其余同 confirm。

副作用：仅执行单集改写，保留正式分集和媒体历史。

## POST /api/v1/drama-projects/{id}/script/structure/publish

身份：active 项目所有者。

输入：`{requestId,baseRevision,impactPolicy:'preserve_downstream'|'archive_removed'}`。

成功：201 工作区，进入 published，追加 publish 修订；发布快照与 revision 同事务保存。

错误：非 structured 或缺结构为 409 STRUCTURE_REQUIRED；preserve_downstream 下删除已有持有或状态已超 scripted 的分集为 409 STRUCTURE_DOWNSTREAM_CONFLICT；其余见共同约定。

副作用：按 itemId 原地更新正式分集标题/摘要/正文和顺序，保留相同 itemId 的分集 ID 与下游关联，draft 至少推进至 scripted，不倒退后续状态。移除的旧分集（含 itemId=null 手工分集）在 preserve_downstream 无下游时删除；archive_removed 明确删除其分集并通过既有资产库引用接缝释放该集全部位置持有，不动其他集或 U1 历史。下游保护依据分集进度和已保存持有。显式移除分集时按库内关联删除该集的主体出现关系和分镜版本及镜头，项目级源文件与主体记录继续保留。

## POST /api/v1/drama-projects/{id}/script/reopen

身份：active 项目所有者。

输入：`{requestId,baseRevision}`。

成功：201 工作区，进入 dialogue，追加 manual 修订。

错误：见共同约定。

副作用：保留正文、当前结构、发布快照与正式分集；不自动创建对话或调用模型。

## GET /api/v1/drama-projects/{id}/script/revisions

身份：项目所有者，归档可读。

输入：项目 ID，无查询参数。

成功：200 `{items}`，按 revision 倒序的修订摘要。

错误：见共同约定。

副作用：只读。

## GET /api/v1/drama-projects/{id}/script/revisions/{revisionId}

身份：项目所有者，归档可读。

输入：项目与修订 ID，无查询参数。

成功：200 ScriptRevision。

错误：他人、不存在或不属于此项目的修订为 404 SCRIPT_REVISION_NOT_FOUND；其余见共同约定。

副作用：只读，不返回其他项目正文。

## POST /api/v1/drama-projects/{id}/script/restore

身份：active 项目所有者。

输入：`{requestId,baseRevision,revisionId}`。

成功：201 工作区，复制指定修订内容为新的 revision；结构非空则进入 structured，否则 dialogue。

错误：404 SCRIPT_REVISION_NOT_FOUND；其余见共同约定。

副作用：保留原修订及其 source、记录 restoredFrom；不直接重发布、删除或回滚正式分集，也不回滚最后发布快照。

## GET /api/v1/drama-projects/{id}/tasks/{taskId}

身份：项目及任务所有者，归档可读。

输入：项目与任务 ID，无查询参数。

成功：200 Task，含 succeeded/conflicted 时的 output 和 settledRevision。

错误：任务不存在、不属于本人或此项目为 404 DRAMA_TASK_NOT_FOUND；其余见共同约定。

副作用：只读，不刷新供应商目录或重发 unknown 任务。

## POST /api/v1/drama-episodes/{episodeId}/script/generations

身份：active 项目所有者，指定正式分集当前正文为空。

输入：{requestId,baseRevision,modelRef,instruction?,episodeDurationSeconds?}。baseRevision 使用正式分集 revision。相同请求 ID 和参数回放原任务。

成功：202 Task，action 为 episode_script_generate。用既有项目任务 GET 查结果或重新读取分集。

错误：非空正式集 409 EPISODE_SCRIPT_EXISTS；所有权、版本、准入、预算及未知出站沿现行任务协议。

副作用：worker 使用冻结的项目名、解析风格、创作模式、画幅、语言、集标题、摘要和本轮要求。成功结算更新本集正文，draft 推进到 scripted。生成期间正式集或项目修订变化时结算 conflicted，保留候选正文。

## POST /api/v1/drama-projects/{id}/tasks/{taskId}/episode-recovery

身份：active 项目所有者。

输入：{requestId,baseRevision}，工作区当前修订及原任务 baseRevision 必须一致。相同请求 ID 同参数返回首次受理结果。

成功：202 原 Task。

错误：仍有未知出站、任务已恢复一次或无逐集检查点时返回 409 SCRIPT_EPISODE_RECOVERY_UNAVAILABLE。其余见共同约定。

副作用：对符合条件的失败任务启用一次恢复，复用冻态模型、蓝图和大纲，仅继续确定失败或未启动的分集。

GET Task 的 scriptProgress 可能包含 completedEpisodeNumbers、failedEpisodeNumbers、unknownEpisodeNumbers 与 canRecover。已完成分集的正文保留至最终结算。重启留下的在途分集列入未知，原任务仍按执行中断结算。

## POST /api/v1/drama-projects/{id}/script/dialogue

身份：active 项目所有者。

输入：`{modelRef?}`，仅新建会话使用；已有绑定时返回原会话，不换模。

成功：201 `{conversationId,purpose:'drama-script'}`；首次绑定设置工作区 dialogue 并增加 revision，复用不增加 revision。

错误：503 CONVERSATION_UNAVAILABLE；新建时快照超过 64 KiB 为 413 CONVERSATION_CONTEXT_TOO_LARGE，未创建会话或绑定；其他模型/对话错误沿现有对话契约。

副作用：创建或复用剧本会话。项目锁串行绑定。每轮快照沿用 scriptSummary、worldbuilding、characters 三键，包含项目名、创作模式、语言、画幅、解析后的风格、设定、修订号及当前有效正文。当前结构正文优先。结构条目与其发布时的正文相同时，采用正式分集的现行正文。无当前结构时依次采用整稿和正式分集。完整快照按序列化后的 64 KiB UTF-8 限额检查。全稿放不下时，分集或分场改稿提供可唯一定位的目标正文，续写提供最后一集或稿尾，讨论提供大纲。需要全稿或无法取得足够目标上下文的写作请求会在出站前返回 413 CONVERSATION_CONTEXT_TOO_LARGE。主体使用已保存的项目主体，主体库为空时使用结构名册。预置风格提供目录名称与核心说明，自定义风格提供本人风格名和 Profile。

消息、SSE、取消及换模沿用[对话 API](conversations.md)。原生用户消息可首行附加「【目标集数：3集；单集时长：60秒】」后换行写用户原文。每项可用「自动」。旧客户端可只传一项或只提交原文。根据本轮请求提供整稿、续写、分集或分场改稿、整稿重写、讨论的范围提示。会话仅开放剧本协作。DeepSeek 的 OneLink Chat Completions 路由以 `system` 发送系统提示，在未选档时明确关闭思考，显式选档时启用思考并传递所选档位。对话出站预算采用同一轮次规则，无会话结构化任务使用各模板的预算。[OneLink 集成](../integrations/onelink.md)

快照按当前结构条目顺序展示。已发布顺序仍匹配时按稳定 itemId 取正式集号，包括 Excel 的跳号与逆序。

## POST /api/v1/drama-projects/{id}/script/adoptions

身份：active 项目所有者，并且输入会话必须是该工作区绑定会话。

输入：`{requestId,baseRevision,conversationId,turnRequestId}`，turnRequestId 沿对话的 1–80 位字母/数字/下划线/连字符规则。

成功：201 工作区及 applied。applied=true 对应一条 dialogue 修订。讨论、范围不明、响应未交付所需正文、重复结果或输出截断返回 applied=false，并保留当前正文、设定与 revision。max-tokens 仍带 truncation。

错误：409 SCRIPT_CONVERSATION_MISMATCH/SCRIPT_PUBLISHED；指定请求非 completed 为 409 CONVERSATION_TURN_NOT_COMPLETED，无持久输入关联为 409 CONVERSATION_TURN_CORRELATION_MISSING；原生日志中该轮缺失、未成功结束或无非空正文为 409 CONVERSATION_TURN_UNAVAILABLE；合并后的整篇正文规范化后超过 300,000 个 Unicode 码点返回 `413 SCRIPT_TOO_LARGE`，更新后的结构中任一单集正文超过 256 KiB 或整体结构超限返回 `413 STRUCTURE_TOO_LARGE`。归属或请求不存在沿对话 404，读取端口不可用为 503 CONVERSATION_TURN_UNAVAILABLE。

副作用：校验 owner、purpose、completed receipt 和持久 input_message_id。使用该原生用户消息判断写入范围，并读取同轮持久、非 interrupted 的助手正文。首稿和明确重写整稿要求连续集号、非空正文及指定集数。自动集数的整稿重写须覆盖至少现有集数，明确指定了更少的集数时可合并。整稿操作须直接指向全稿，例如「重写整稿，改成一集」或「把全剧压成一集」。撤回、冲突和无法确定全稿范围的追加要求保留为对话。续写从已有最大集号加一，仅追加新正文并跳过重复正文。局改须唯一定位指定集或场，保留其他集正文、条目 ID 与顺序。采纳与重放保持原有工作区锁和幂等事务。写入不调用模型、不新增 U1 历史，正式分集仍由发布更新。

单集时长随设置传给模型。采纳保留正文中各场的原始时长表述。对话达到输出上限时，原回执带 `truncation.reason='max-tokens'`，已输出的文字保留在对话历史。用户可发送一条新消息明确要求续写。

### D3 主体、提示词与图片任务

`Subject={id,projectId,kind,name,description,attributes,displayPrompt,generationMode,voiceRef,materialId,revision,primaryCandidateId,primaryAssetId}`。列表、详情、创建、修改和复制均返回 `primaryAssetId: string | null`，取定稿候选的资产 ID，未定稿（含新建）为 null。复制时定稿候选 ID 更新，资产 ID 沿用原值。此字段与参考图接口的主参考独立。kind 为 `character | scene | prop`；name 非空、最多 100 字，同项目同 kind/name 唯一；description/displayPrompt 默认空、各最多 3000 字。attributes 为最多 32 项的字符串字典，键非空且最多 50 字、值最多 1000 字。generationMode 默认为 single，可选 three_view。voiceRef/materialId 默认 null，仅 character 可绑定；绑定分别通过本人可用音色和本人 active 素材查询，绝不触发配音或认证请求。服务端 artStyle/constraint 不在公共 Subject、Task.output、Candidate 或 U1 历史中出现。

`Candidate={id,subjectId,assetId,source,displayPrompt,taskId,outputIndex,createdAt,generation}`；source 为 generated/edited/project_upload/library_selected。参考图独立成表，不自动变成候选或定稿。所有媒体仅存 assetId、不存 URL。主体写入修改 revision，媒体与引用写入同事务；候选移除不删除历史，删除主图候选仅清空主图。删除主体释放主体媒体位置并把已有上下文历史标为 sourceDeleted，迟到成功结果不重新创建主体或候选。

D3 文本 action 为 subject_extract/subject_fields。新提取任务记 `drama.subject_extract@v3`，冻结模型、已解析的项目风格、所选分集原文、已审名册、按 itemId 对应的出场表以及已有主体和别名。历史未出站任务保留原模板版本记录，读取原冻结片段并使用当前两阶段执行链。旧快照未保存已有卡时，按冻结的主体 ID 和版本读取同版卡。整项字段整理使用 `drama.subject_fields@v1`，场景描述单栏使用 `drama.subject_fields@v2`。编辑栏属性使用角色 `role, appearance, personality, age, gender, background`、场景 `sceneType, timeSetting, atmosphere`、道具 `importance`，总计最多 32 项。

主体发现 `drama.subject_discover@v1` 先用本集出场表、已有主体名称和可唯一定位的已确认别名扫描原文。超出主体名称存储上限的名册项记日志并过滤。匹配忽略空白及间隔号，折叠 ASCII 大小写，检查字母数字词界和嵌套在较长已知名中的短名。已有同类主体共享折叠键时按逐字证据确认归属。证据取完整命中所在的原文句或行，每条最多 240 字。发现按分集最多 4 路并发，超长分集按出站预算预先切块并按顺序处理，前块核实的新主体可承接后块别名。发现输入把按 kind 分组且省略空组的名称清单和本集正文放在同一条消息。模型先核对本集待确认的规范名，再核对其余项目名称。matched 和 aliases 优先按 kind 和规范名归位。省略 kind 或填错合法 kind 时，仅归入全部候选名称中逐字唯一且可承接该条目的规范名。跨类型同名须写明正确的 kind。简称、称谓或组合主体的指代必须逐字摘录本集单段连续原文并归回规范名。已本地核实的出场无需再次提交。补充指代作为本集证据，新增名称与实际指代折叠一致时才压制本集各片段中的重复新增。持久别名须在同一条连续原文中分别完整出现规范名和别名，两处不重叠，按别名在原文中的实际拼写裁定归属。相同拼写只归属一个同类主体。

跨集按主体身份合并并保留各集原文证据，合并后的主体总数不受 54 项限制。单集手工绑定、剧本蓝图和批量生图的显式 ID 列表仍分别遵守各自的 54 项上限。

提取成功时，完整主体及分集出场事实在同一事务中写入。`subject_extract` 的 `Task.output` 是小于 512 KiB 的 JSON 回执，优先按顺序保留主体行（`kind/name/description/attributes/displayPrompt/episodeIds`），剩余空间按主体保留可选的 `evidence` 与原句。若主体行本身超出预算，回执仅含可容纳的完整前缀。回执大小不改变任务结算和实际落库数量。完成后刷新主体列表读取全量主体，按主体详情的 `appearances` 查看各集证据。

已有非空描述和可编辑提示的主体复用原卡。其余主体按冻结模型窗口顺序装批，每批最多 8 个，单主体仍超预算时以 `MODEL_CONTEXT_BUDGET_INSUFFICIENT` 结算。`drama.subject_cards@v1` 最多 4 路并发。输入包括项目风格摘要、闭合主体引用、已有描述与属性，以及按规范名、已归属别名和已核实指代摘取的本集剧本原句。摘录去重并跨集轮询，每集先取一段，再补到每集最多四段，单段最多 200 字，每主体最多 600 字。角色和道具的短对白排在动作和描写之后。场次头可接续首段相邻描写，跳过紧邻一行出场人物信息，遇下一场即停，描写最多 180 字。画卡摘录仅用于模型输入，持久证据沿用发现阶段原句。模型按主体引用返回描述、属性和 80–250 字静态可编辑提示。服务端依据存储和生图预算裁剪提示，接受简短的有效提示，填入该主体的固定一致性约束，由现有图片编译器提供项目风格。描述缺失时沿用已有或已审描述，仍无依据则留空。缺少有效提示时沿用已有提示，无已有提示则留空。合并后的视觉字段写入本轮各出场的事实，各集继续保留自己的证据。

发现与视觉卡均为无会话 PromptRuntime 调用，温度 0.2。顶层须为合法 JSON 对象。发现的三个数组可省略，出现时必须为数组，视觉卡必须返回 `items` 数组。数组内无效条目记入脱敏结构化日志，有效条目及已核实的出场保留。首轮正常结束但顶层或数组结构无效时以温度 0.1 执行一次修复，仍无效结算为 `MODEL_OUTPUT_INVALID`。截断结算为 `MODEL_OUTPUT_TRUNCATED`，首轮截断直接结算。等在途调用及观测落地后才结算；失败与未知均保留已有出场，未知出站保留原任务。首次出站前运行时拒绝受理才重新排队。落库核对项目、工作区、源分集和主体版本，过期结果结算 `conflicted`。

全局模型字段按集序取最早有值的事实，以后续事实补空。重新提取所选分集时，新增、保留或撤下的出场都会触发全局模型字段重算。已失去全部依据的模型字段会清除。人工改名、手工设值、清空、删除属性键，以及缺少来源记录的非空设定均继续保留。其它集的关系及证据保留。

图片 action 为 subject_image/subject_edit，使用既有图片应用服务。私有生图提示按美术风格、主体事实、一致性约束、图生图保留句、版式及负向规避的顺序，用中文句号拼接。有风格库条目时，采用 coreDna 和该主体类型的风格说明，以每段前 16 字匹配去重。角色三视图为横向四栏，左侧主视图及右侧正、侧、背全身辅视图均为白底。场景多角度为四栏无人空镜，道具为白底孤立物。用户可编辑提示及生成历史仍使用独立的 displayPrompt，图片编辑历史固定为 null。普通 `/compute/images` 不接受内部可信历史元数据。主体和镜头生图沿用[图片准入规则](compute.md#post-apiv1computeimages)，根据模型能力选择参考图操作，并在路由要求异步且调用方省略 `async` 时补齐。即使供应商通过编辑端点接收参考图，结果仍登记为生成候选，历史保留用户展示词。

**主体和分镜生图受理规则**

- 先按 `requestId` 检查重放。同一请求直接返回原受理结果。新请求完成目标选择后，只有非空目标集才读取一次当前模型快照。执行时仍按图片服务的实际准入和资产检查结算。
- 单主体、单镜按实际参考图数检查生成或编辑能力及张数上限。批量主体和整集按零张参考图预检公共参数，某个目标的图片超限在该项结算，不阻断其他目标。
- 预检与执行共用路由的异步、尺寸、比例、质量、背景、审核、输出格式、压缩和用户参数规则。省略尺寸时可按比例补入路由的默认分辨率档位，OpenAI 分辨率矩阵支持 `1:1` 时可补齐省略的比例。显式 `n` 必须是 1 到 `maxN` 的整数，`allowExplicitN=false` 时仅允许显式传 1 并在出站时省略。非法参数返回 400 `IMAGE_INPUT_INVALID`，参考图能力不足或超限返回 409 `IMAGE_OPERATION_UNSUPPORTED`。模型或供应商不可用时透出原错误码。
- 单主体、批量主体、单镜和整集生图都按路由 `maxN` 受理多张候选。方舟模型与通用 `/api/v1/compute/images` 一样，按 `n` 次独立单图请求生成，每个目标按原输出索引追加成功的候选。

图片受理冻结主体版本、参考图、参数和每主体内部请求 ID，DRAMA_TASK 保存逐主体进度。出站标记先持久化，重启继续观察已受理的图片请求。缺少原受理回执时标为 unknown。对已知 jobId 使用现有 compute 恢复后，原任务按输出索引挂接新完成的图片；这同样适用于原生异步查询曾失败的子项。恢复只观察原生任务，无自动恢复或第二次生成。批量结算保留其他已成功的候选。版本过期或主体删除时保持 conflicted，已删除主体的迟到历史标记 sourceDeleted。项目复制只复制主体当前定稿候选和参考图，主体单独复制复制现有候选/参考集合，均不新增历史。

## GET /api/v1/drama-projects/{id}/subjects

身份：项目所有者，归档可读。

输入：可选 `kind=character|scene|prop`、`episodeId`，只接受单值查询参数。

成功：200 `{items:Subject[]}`，按 kind/name/id 有序。

错误：400 BODY_INVALID/QUERY_INVALID；404 PROJECT_NOT_FOUND；其余见共同约定。

副作用：只读，无模型或媒体操作。

## POST /api/v1/drama-projects/{id}/subjects

身份：active 项目所有者。

输入：`{requestId,kind,name,description?,attributes?,displayPrompt?,generationMode?,voiceRef?,materialId?}`。

成功：201 Subject，同作用域同输入重放原结果。

错误：409 SUBJECT_NAME_CONFLICT；角色绑定不可用或非角色绑定见 D3 约定；其余见共同约定。

副作用：创建主体，不创建候选、历史、TTS 或认证任务。

## GET /api/v1/drama-subjects/{subjectId}

身份：主体所在项目所有者，归档可读。

输入：主体 ID，无查询参数。

成功：200 `{...Subject,references:[{assetId,primary}],episodeIds,appearances}`，参考图按保存顺序，分集 ID 有序。appearances 给出已有逐字取证的 `{episodeId,episodeRevision,facts:[{evidence,description,attributes,displayPrompt}]}`，episodeRevision 为取证时正式分集 revision，evidence 为原文摘录数组。手动维护且无抽取原件的链接只出现在 episodeIds。

错误：404 SUBJECT_NOT_FOUND；其余见共同约定。

副作用：只读，不签 URL。

## PATCH /api/v1/drama-subjects/{subjectId}

身份：active 项目所有者。

输入：`{baseRevision,...至少一个可编辑字段}`，可编辑 name/description/attributes/displayPrompt/generationMode/voiceRef/materialId；不接受 kind 或私有提示词字段。

成功：200 Subject，revision 加 1；显式 null 解绑外部绑定。

错误：409 REVISION_CONFLICT/SUBJECT_NAME_CONFLICT/CHARACTER_BINDING_REQUIRED/MATERIAL_NOT_ACTIVE/VOICE_UNAVAILABLE；404 VOICE_NOT_FOUND/MATERIAL_NOT_FOUND；503 MATERIAL_UNAVAILABLE/VOICE_UNAVAILABLE；其余见共同约定。

副作用：仅更新配置列和主体属性；不发生成、TTS 或素材认证请求，不回写已有媒体。

## DELETE /api/v1/drama-subjects/{subjectId}

身份：active 项目所有者。

输入：JSON `{baseRevision}`。

成功：200 `{id,deleted:true}`。

错误：404 SUBJECT_NOT_FOUND；409 REVISION_CONFLICT/PROJECT_ARCHIVED；其余见共同约定。

副作用：在同一事务内，先将本项目所有分集当前及可恢复版本的分镜文本（含导演信息、创作表单提示和对白）中该主体的 `@[UUID]` 替换为删除时的名称，不加 `@`，UUID 匹配忽略大小写。同步移除对应的 `subjectIds` 项和对白 `subjectId`，其余主体、手工参考、来源行、镜头候选、音频绑定与历史生成快照保留。仅变更的镜头和受影响的分镜集各递增一次 revision。随后删除主体、主体候选、参考及分集出现关系，释放对应当前业务引用。关联 U1 历史标 sourceDeleted，不回收历史，不影响其他项目。在途已发生成只观察原请求。

## POST /api/v1/drama-subjects/{subjectId}/copies

身份：active 项目所有者。

输入：`{requestId,baseRevision,name?}`，name 最多 100 字，缺省追加“ 副本”（为满足上限截短源名）。

成功：201 新 Subject，新主体/候选 ID、revision=1，保留原主图对应的新候选 ID。

错误：409 SUBJECT_NAME_CONFLICT/REVISION_CONFLICT/REQUEST_CONFLICT；其余见共同约定。

副作用：复制字段、绑定、候选和独立参考集合。保留候选的图片生成快照，`taskId` 和 `outputIndex` 置 null。新主体独立持有候选、当前参考图和快照参考图，不复制任务身份、出现关系或 U1 历史，不物理复制对象。

## PUT /api/v1/drama-episodes/{episodeId}/subjects

身份：active 项目所有者。

输入：`{baseRevision,subjectIds}`，完整替换集合，最多 54 个不重复、同项目主体 ID，可空。

成功：200 `{episodeId,subjectIds,revision}`，分集 revision 加 1。

错误：404 SUBJECT_NOT_FOUND/EPISODE_NOT_FOUND；409 REVISION_CONFLICT；其余见共同约定。

副作用：仅替换本集出现关系，不移动主体、候选或参考图。

## POST /api/v1/drama-projects/{id}/script/extract-subjects

身份：active 项目所有者。

输入：`{requestId,sourceRevision,episodeIds,modelRef}`；sourceRevision 是 Script 工作区 revision，episodeIds 为 1–200 个不同的本项目分集。

成功：202 Task，action=subject_extract。用现有项目 tasks 接口查询。任务成功后，`output` 按主体给出当前名称和事实字段，并返回 `episodeIds` 和 `evidence:[{episodeId,quotes}]`，quotes 为所选分集原文摘录。

错误：409 SCRIPT_REQUIRED/REVISION_CONFLICT/MODEL_CONTEXT_WINDOW_REQUIRED/MODEL_CONTEXT_BUDGET_INSUFFICIENT；其余见共同约定及供应商契约。

副作用：冻结正式正文与上述名册信息；成功按规范名或已确认别名合并，更新所选分集的出现关系及其原文证据，scripted 推进 extracted，不回退后续状态。失败、未知、冲突不改主体或分集；纯文本不入媒体历史。

## POST /api/v1/drama-subjects/{subjectId}/extract-fields

身份：active 项目所有者。

输入：`{requestId,baseRevision,modelRef,field?,episodeId?}`，baseRevision 为 Subject revision。省略 field 时整理整项，场景可用 `field: 'description'` 只抽取描述。此时可用 episodeId 指定关联分集，省略时取集号最早且含正式正文的关联分集。

成功：202 Task，action=subject_fields。成功落库时主体 revision 加 1。整项更新 description、attributes 和三段提示词，场景单栏仅更新 description，可经 GET Subject 读取。

错误：404 EPISODE_NOT_FOUND（指定分集未绑定该场景）；409 REVISION_CONFLICT/SCENE_SUBJECT_REQUIRED/SCRIPT_REQUIRED/MODEL_CONTEXT_WINDOW_REQUIRED/MODEL_CONTEXT_BUDGET_INSUFFICIENT；其余见共同约定。所选正文无法提供场景梗概时任务失败为 SCENE_DESCRIPTION_NOT_FOUND。

副作用：整项结合已有数据与绑定分集梳理类型属性。场景单栏从所选正文摘写物理空间、所处时段、关键陈设、氛围与戏剧作用，保留其它编辑栏。两种任务都保留类型、名称、音色、认证素材、定稿、参考图及出现关系，不新增媒体历史。

## GET /api/v1/drama-subjects/{subjectId}/candidates

身份：项目所有者，归档可读。

输入：主体 ID，无查询参数。

成功：200 `{revision,primaryCandidateId,items:Candidate[]}`，按创建时间/ID 有序。

错误：404 SUBJECT_NOT_FOUND；其余见共同约定。

副作用：只读。`generation.references` 仅返回资产 ID 和业务用途（角色及可选名称）。使用 [资产解析](assets.md#post-apiv1assetsresolve) 传 `dramaProjectId` 和 `assetIds` 重签。候选不含 URL、`providerPrompt`、私有风格词、负向词、凭据、内部路由或执行命令。

### 主体和镜头候选的图片生成快照

`Candidate` 和 `ShotCandidate` 的 `createdAt: string` 是本条候选的创建时间（UTC ISO 8601）。新生图候选（`source=generated`）及其副本的 `generation` 为 `CandidateGenerationSnapshot`，新分镜视频候选见[视频生成快照](#镜头候选的视频生成快照)。`project_upload`、`library_selected`、`edited` 及没有快照的历史记录均返回 null。复制后 `createdAt` 取新候选创建时间，快照的 `completedAt` 保持原值。

`CandidateGenerationSnapshot` 仅包含下表字段。

| 字段             | 类型                           | 取值                                                                                                                                      |
| ---------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `modelRef`       | string                         | 实际执行的图片模型引用。                                                                                                                  |
| `modelName`      | string                         | 准入时冻结。OneLink 依次取个人展示名（保留显式空串）、目录标签、原始模型 ID。自定义模型取非空展示名或原始模型 ID。场景绑定取原始模型 ID。 |
| `ratio`          | string 或 null                 | 图片准入生效的 `aspect_ratio`，未生效或路由不使用时为 null。                                                                              |
| `resolution`     | string 或 null                 | 图片准入生效的 `size`，未生效时为 null。比例和分辨率均不从输出像素反推。                                                                  |
| `generationMode` | 可选，`single` 或 `three_view` | 主体取本次指定模式，省略输入时取受理时的主体模式。分镜快照省略该字段。                                                                    |
| `completedAt`    | string                         | 按任务和原始输出序号取原图资产的 `mio_assets.created_at`（UTC ISO 8601，毫秒精度）。同一事务写入的图片时间相同，生成历史也取该时间。      |
| `references`     | 数组                           | 按实际模型入参顺序排列的 `{assetId,role,name?}`，各字段均为字符串。同一 assetId 仅保留首次出现的用途。未使用参考图时返回 `[]`。           |

模型改名、移除或删除生成历史均不改变已有快照。部分成功和恢复出图按实际输出的原始序号记录完成时间。

主体按实际 `imageAssetIds` 顺序记录，`role` 为 `reference_image`，省略 `name`。镜头的主体定稿图记录受理时的 `role`（`character`、`scene` 或 `prop`）和主体名 `name`。草稿中实际使用的图片记录 `role=reference_image`，将用途文字去除首尾空白后作为 `name`，为空则省略。

## POST /api/v1/drama-subjects/{subjectId}/candidates

身份：active 项目所有者。

输入：`{requestId,baseRevision,assetId,source:'project_upload'|'library_selected'}`。

成功：201 `{...Candidate,revision}`，displayPrompt/taskId/outputIndex 为 null。

错误：404 ASSET_NOT_FOUND（非本人、非 ready、非图片或已被 GC 认领亦如此）；409 REVISION_CONFLICT/REQUEST_CONFLICT；其余见共同约定。

副作用：登记一个候选并同步主体全量引用；项目直传交接引导持有，不加入个人库或生成历史。

## DELETE /api/v1/drama-subjects/{subjectId}/candidates/{candidateId}

身份：active 项目所有者。

输入：JSON `{baseRevision}`。

成功：200 `{id,deleted:true,revision}`。

错误：404 SUBJECT_NOT_FOUND/CANDIDATE_NOT_FOUND；409 REVISION_CONFLICT；其余见共同约定。

副作用：只解绑该候选；若是主图则清空主图，不晋升其他候选。保留独立参考图、其他持有与 U1 历史，不新增回收批次。

## PUT /api/v1/drama-subjects/{subjectId}/primary

身份：active 项目所有者。

输入：`{baseRevision,candidateId}`，候选须属于本主体。

成功：200 `{id,primaryCandidateId,revision}`。

错误：404 CANDIDATE_NOT_FOUND；409 REVISION_CONFLICT；其余见共同约定。

副作用：唯一互斥主图选择，替换原选择，不生成媒体或历史。

## DELETE /api/v1/drama-subjects/{subjectId}/primary

身份：active 项目所有者。

输入：JSON `{baseRevision}`。

成功：200 `{id,primaryCandidateId:null,revision}`。

错误：409 REVISION_CONFLICT；其余见共同约定。

副作用：仅清空定稿位，保留候选和引用。

## PUT /api/v1/drama-subjects/{subjectId}/references

身份：active 项目所有者。

输入：`{baseRevision,assetIds,primaryAssetId?}`；最多 54 个不重复图片 ID，可空；主参考为 null 或集合成员。

成功：200 `{id,assetIds,primaryAssetId,revision}`。

错误：400 BODY_INVALID；404 ASSET_NOT_FOUND；409 REVISION_CONFLICT；其余见共同约定。

副作用：按传入顺序完整替换独立参考图集合并同事务同步引用，不增删候选、主图或生成历史。实际模型参考图数量上限仍由所选图片路由准入裁决。

## POST /api/v1/drama-subjects/{subjectId}/generations

身份：active 项目所有者，图片服务已启用。

输入：`{requestId,baseRevision,modelRef,generationMode?,parameters?}`；parameters 沿图片契约支持 async/n/background/moderation/quality/size/aspect_ratio/output_format/output_compression/user，maskAssetId 仅用于模型编辑；prompt/operation/参考图由服务器编译，客户端不可覆盖。

成功：202 Task，action=subject_image；output 为 null 或逐主体 `{subjectId,jobId,status,candidateIds,errorCode,errorMessage?}[]`。

错误：400 IMAGE_INPUT_INVALID、409 IMAGE_OPERATION_UNSUPPORTED/REVISION_CONFLICT/REQUEST_CONFLICT、503 IMAGE_UNAVAILABLE。受理前执行主体和分镜生图的公共预检。执行失败在子项保留底座错误码，其余见共同约定。

副作用：编译六层私有提示词并提交原模型，输出追加候选和 U1 同源历史，不自动定稿。风格层使用目录风格或非空项目自定义风格；只有项目自定义风格为空白时才回退主体私有风格。生成 displayPrompt 保留受理快照；过期不覆盖主体。参数、参考图、模型和私有词不从 Task 返回。

## POST /api/v1/drama-projects/{id}/subject-generations

身份：active 项目所有者，图片服务已启用。

输入：单主体生成的公共字段，baseRevision 为 Project revision；可选 subjectIds（最多 54 个不同本项目主体，省略为全部）、onlyWithoutPrimary（默认 false）。

成功：202 Task，按冻结的 kind/name/id 顺序逐项受理/结算；空选择成功且零出站。

错误：404 SUBJECT_NOT_FOUND。非空批次的模型参数与张数限制同单主体生成，目标自身的参考图能力在执行时逐项检查。

副作用：onlyWithoutPrimary 在受理时过滤有定稿主体；单项失败/冲突/未知不抹掉其他成功项，不重发未知生成，不自动定稿。

## POST /api/v1/drama-subjects/{subjectId}/candidate-edits

身份：active 项目所有者。

输入：公共 `{requestId,baseRevision,candidateId,mode}`。mode=uploaded 时另传 assetId（已完成 COS 直传的本人图片）；mode=model 时传 `{instruction,parameters?}` 和普通选模所需的 `modelRef`。instruction 非空且最多 8000 字。

图片 model 默认使用 edit。省略 `operation` 且传 `parameters.maskAssetId` 时使用[平台局部涂抹重绘](../providers.md#局部涂抹重绘)，蒙版须为本人 PNG 资产，`modelRef` 须省略，传 null 同样返回 400 `BODY_INVALID`。普通无蒙版编辑须传 `modelRef`。

成功：uploaded 为 201 `{...Candidate,revision}`；model 为 202 Task（action=subject_edit）。

场景任务返回对应的 `sceneKey` 和 `modelRef:null`。本人账号未配置返回 404 `PROVIDER_NOT_CONFIGURED`。账号禁用、凭据被拒、场景未启用或无合格模型分别返回 409 `PROVIDER_DISABLED`、`PROVIDER_AUTH_REJECTED`、`SCENE_NOT_ENABLED`、`SCENE_MODEL_UNAVAILABLE`。这些状态在写入新任务之前核对。已受理请求按同一 `requestId` 重放。

`mode:"model"` 与 `operation:"smart_upscale"` 以本主体候选为唯一参考图，返回 `sceneKey:"image.smart_upscale"` 和 `modelRef:null`。提交 `instruction`、必填 `parameters.size`（`2K`、`3K` 或 `4K`）和可选 `parameters.aspect_ratio`。传入 `modelRef`（含 null）、蒙版、几何参数或异步选项返回 400 `BODY_INVALID`。任务写入前核对场景可用性，已受理请求沿同一场景身份重放。当前参数无兼容候选时，任务项记录 `IMAGE_OPERATION_UNSUPPORTED`。[智能超清](../providers.md#智能超清)

`mode:"model"` 与 `operation:"outpaint"` 使用本主体 `candidateId` 所指图片作为唯一原图，返回 `sceneKey:"image.outpaint"` 和 `modelRef:null`。提交 `instruction` 和 `parameters: {geometry}`，`geometry` 中的 `left,top,right,bottom` 为非负安全整数像素，至少一边大于零。传入 `modelRef`（含 null）或其他参数返回 400 `BODY_INVALID`。[扩图](../providers.md#扩图)

错误：400 `BODY_INVALID`、404 `CANDIDATE_NOT_FOUND` 或 `ASSET_NOT_FOUND`、409 `REVISION_CONFLICT` 或 `REQUEST_CONFLICT`、503 `IMAGE_UNAVAILABLE`。已受理任务的图片执行错误沿原图片底座记录到任务项。

副作用：保留源候选和定稿，追加 edited 新候选。每次成功只登记一份 U1 历史，displayPrompt 固定 null，私有编辑指令留在执行快照。两个模式共用请求作用域，异模式同 requestId 冲突。

## GET /api/v1/drama-subjects/{subjectId}/generation-history

身份：项目所有者，归档可读。

输入：可选 limit=1..100（默认 20）、不透明 cursor；固定 mediaType=image，不接受其他查询键。

成功：200 统一资产库的 `{items,nextCursor}`，仅此主体上下文的 active 历史，字段、预览与排序沿 U1。

错误：400 QUERY_INVALID；404 SUBJECT_NOT_FOUND；503 ASSET_LIBRARY_UNAVAILABLE；其余见共同约定。

副作用：归属校验后直接调用统一资产库 contextHistory，不自建历史表、去重或墓碑；重签与单文件下载继续走 `POST /api/v1/assets/resolve`，不新增 downloads 接口。

### D4 分镜版本和镜头约定

每集至多一个当前版本。版本编号按本集生成顺序递增，恢复旧版保留其版本编号。当前版本 revision 在镜头内容实际改变、重拆、导入和切换时递增，切换也会推进被恢复镜头的 revision。首次人工添加、导入和生成时省略相应的 baseRevision 或 baseSetRevision。已有当前版本时必须提交其 revision，漏带或过期为 409 REVISION_CONFLICT。重放已提交请求仍返回原回执。

`StoryboardSet={id,projectId,episodeId,sourceId,version,revision,isCurrent,createdAt}`。新版本保存来源与有序数据，`episodeId` 始终为本集。`Shot` 包含 `id,projectId,episodeId,setId,shotNumber,sortOrder,revision,description,framing,cameraMotion,angle,composition,lighting,ambientSound,dialogues,durationSeconds,imagePrompt,videoPrompt,subjectIds,creationForm,finalImageCandidateId,finalVideoCandidateId`，以及导演卡 `shotGoal,emotionalTone,soundEffects,bgmMood`。读取视图额外给出 `finalImageAssetId,finalVideoAssetId,audioClips`。无定稿时相应 ID 为 null。`sortOrder` 从 0 开始，排序与正整数镜号独立。

| 字段              | 允许值                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `framing`         | 全景、中景、近景、特写                                                                                                         |
| `cameraMotion`    | 固定机位、跟拍镜头、环绕镜头、缓推镜头、缓拉镜头、左摇镜头、右摇镜头、左移镜头、右移镜头、上升镜头、下降镜头                   |
| `angle`           | 平视拍摄、仰视拍摄、俯视拍摄、左侧45度拍摄、右侧45度拍摄、正面视角拍摄、背面视角拍摄、侧面视角拍摄、过肩镜头拍摄、主观镜头拍摄 |
| `composition`     | 三分法构图、中心构图、前景构图、对角线构图、对称构图、框架构图、三角形构图、留白构图、引导线构图                               |
| `durationSeconds` | 4 到 15 的整数                                                                                                                 |

导演卡的镜头目标、情绪变化和配乐情绪为字符串，缺省为空串。`soundEffects` 为有序数组，元素为非空字符串，缺省为 `[]`。四项一起写入 `mio_drama_shots.director_meta`，数据库默认 `{}` 读取为相同空值。

`dialogues` 为有序 `{speaker,text,subjectId?,voiceRef?,emotion?,speed?}[]`。emotion 为最多 100 字符的情感文本，speed 为 0.5–2.0 的数字，两项可以独立省略。主体提及以 `@[<subjectId>]` 存储，分镜文本、导演卡及对白中的显式提及与项目主体列表一起维护。`creationForm={videoFramePrompt,imagePromptOverride?,videoPromptOverride?,firstFrameAssetId,lastFrameAssetId,references}`，首尾帧分别为图片 ID 或 null，references 是有序 `{assetId,mediaType:'image'|'audio'|'video',role?}[]`。两类手工总词可独立编辑，传 null 清除。首尾帧专用词用 null 表示未设置，允许保存空字符串。U1 同事务校验并同步首尾帧和非主体参考资产的持有。所有可恢复版本各自持有保存的媒体。

`ShotCandidate={id,shotId,assetId,mediaType,source,displayPrompt,taskId,outputIndex,createdAt,generation}`。来源为 `generated|edited|project_upload|library_selected`，镜头定稿按 assetId 查阅，不保存签名 URL。图片和视频候选可同时保留，定稿时二选一。存量或迁移产生的双定稿仍可读，下一次成功设置定稿时只保留所选类型。`ShotAudioClip={id,shotId,assetId,taskId,outputIndex,dialogueIndex,voiceRef,transcript,durationMs,speed,dialogueSpeed}`。生成与编辑/采纳由 U1 单点登记和签发，历史回收、删除候选与删除镜头的副作用各按本域约定生效。

## GET /api/v1/drama-episodes/{episodeId}/storyboard

身份：分集所属项目所有者，归档可读。

输入：分集路径，无查询参数。

成功：200 `{set,shots}`，分镜按 sortOrder 排序。配音按对白行返回，同一行内按生成任务时间由新到旧。尚无版本时为 `{set:null,shots:[]}`。

错误：404 EPISODE_NOT_FOUND。

副作用：读取同一数据库快照的版本、镜头、当前定稿和配音。

## GET /api/v1/drama-episodes/{episodeId}/storyboard/versions

身份：分集所属项目所有者，归档可读。

输入：分集路径，无查询参数。

成功：200 `{items:StoryboardSet[]}`，版本号倒序。

错误：404 EPISODE_NOT_FOUND。

副作用：只读取保留版本。

## GET /api/v1/drama-episodes/{episodeId}/storyboard/versions/{setId}

身份：分集所属项目所有者，归档可读。

输入：分集 ID 与保留的版本 ID，无查询参数。

成功：200 `{set,shots}`，使用与当前分镜相同的 `ShotView` 和镜头顺序。媒体仍通过已有项目上下文签发。

错误：其它所有者、不属于本分集或不存在的版本返回 404 `STORYBOARD_VERSION_NOT_FOUND`。

副作用：只读，无分镜更新或生成。

## POST /api/v1/drama-episodes/{episodeId}/storyboard/versions/{setId}/restore

身份：active 项目所有者。

输入：`{requestId,baseSetRevision}`，目标 setId 须属于该集。

成功：201 恢复后的 StoryboardSet。

错误：404 STORYBOARD_VERSION_NOT_FOUND、409 REVISION_CONFLICT。

副作用：切换当前版本，保持当前和历史各自的媒体持有。恢复已为当前版本时读回同一版本。

## POST /api/v1/drama-episodes/{episodeId}/storyboard/imports

身份：active 项目所有者。

输入：`{requestId,baseSetRevision?,assetId}`，本人普通直传并已完成的 XLSX，须恰有一张有效分集表。沿项目导入的格式、文件和展开上限。

成功：201 `{set,source}`，新版本成为当前版本。

错误：400 IMPORT_INVALID、404 ASSET_NOT_FOUND、409 REVISION_CONFLICT、413 IMPORT_TOO_LARGE。

副作用：提交记录单集来源、持有及新镜头，已完成的分集标题和剧本文本继续使用原值。源资产采用单集业务持有。

项目与单集导入建立镜头的只读 `sourceRow={sheetNumber,sheetName,headerRow,rowNumber}`，与当前分镜版本的 `sourceId` 一起定位原件。镜头按原表行序入库，角色、场景、道具列纳入项目级导入的分集正文。用户复制出的单个镜头没有独立的原表行。

## POST /api/v1/drama-episodes/{episodeId}/shots

身份：active 项目所有者。

输入：`{requestId,baseRevision?,...ShotFields}`。镜号、景别、运镜、角度、构图、时长必填。其余文本或草稿槽允许空值。

成功：201 Shot 和更新后的 `setRevision`。首镜与新当前版本同时提交。

错误：400 BODY_INVALID、404 SUBJECT_NOT_FOUND/ASSET_NOT_FOUND、409 REVISION_CONFLICT/SHOT_NUMBER_CONFLICT。

副作用：追加有序镜头。首次创建使分集到达 storyboarded，已推进的阶段保持。

## PATCH /api/v1/drama-shots/{shotId}

身份：active 项目当前分镜所有者。

输入：`{requestId,baseRevision,...至少一个 ShotFields}`，baseRevision 须匹配当前镜头 revision。提交 creationForm 时，未提供的可选总词沿用原值，显式传 null 清除。

成功：200 返回 Shot 与当前分镜的 `setRevision`。归一化后 18 个持久字段均相同时，两项 revision 均保持原值。对象键序不影响判等，数组顺序、显式 null 与未设置的差异会影响判等。

错误：400 BODY_INVALID/SHOT_REFERENCE_INVALID、404 SHOT_NOT_FOUND/SUBJECT_NOT_FOUND/ASSET_NOT_FOUND/VOICE_NOT_FOUND、409 REVISION_CONFLICT/STORYBOARD_NOT_CURRENT/SHOT_NUMBER_CONFLICT/VOICE_UNAVAILABLE。

副作用：新请求先校验镜头版本、主体引用和新增的对白音色。本人已保存的同一说话人、主体和官方音色绑定可按原数量保留，即使该官方音色已下架也可改文字、删句或清除。未接管、私有和自定义音色保留原有校验。项目旁白与角色默认音色原样保留时同理。复制项目、角色、镜头或新指定音色均须重新校验。内容未变时只登记请求回执，重放仍返回原结果。内容有变时在同一事务更新字段、主体引用和相关草稿槽持有，镜头与当前分镜的 revision 各加 1。候选和历史保留。

## DELETE /api/v1/drama-shots/{shotId}

身份：active 项目当前分镜所有者。

输入：`{baseRevision}`，镜头修订。

成功：200 `{id,deleted:true,setRevision}`。

错误：404 SHOT_NOT_FOUND、409 REVISION_CONFLICT/STORYBOARD_NOT_CURRENT。

副作用：解除该镜头的有效业务持有，标记 U1 镜头同源历史的 sourceDeleted，移除镜头并更新当前排序。

## POST /api/v1/drama-shots/{shotId}/copies

身份：active 项目当前分镜所有者。

输入：`{requestId,baseRevision}`，镜头修订。

成功：201 新 Shot 与 `setRevision`。

错误：404 SHOT_NOT_FOUND、409 REVISION_CONFLICT/STORYBOARD_NOT_CURRENT。

副作用：在原镜之后插入新镜头，分配未用镜号，复制导演卡、当前定稿、配音及草稿槽并建立独立持有。定稿候选保留图片或视频生成快照，`taskId` 和 `outputIndex` 置 null。新镜头独立持有快照引用的本地资产。复用原资产，不拷贝物理文件或生成历史。

## PUT /api/v1/drama-episodes/{episodeId}/storyboard/order

身份：active 项目所有者。

输入：`{requestId,baseRevision,shotIds}`，baseRevision 对应当前分镜版本，shotIds 是该版本全部镜头 ID 的排列。

成功：200 `{set,shots}`。

错误：400 BODY_INVALID、409 REVISION_CONFLICT/STORYBOARD_ORDER_CONFLICT。

副作用：仅改变顺序与当前版本 revision。

## POST /api/v1/drama-episodes/{episodeId}/storyboard/generations

身份：active 项目所有者。

输入：`{requestId,modelRef,baseSetRevision?,instruction?,source?:'workbook'}`。省略 source 时需要分集正文。显式 `source:'workbook'` 需要当前工作簿版本和对应 `baseSetRevision`。

成功：202 Task。正文生成完成后返回新分镜版本、镜头及 `output.totalDurationSeconds`，为本次生成镜头的时长之和。

错误：409 SCRIPT_REQUIRED/REVISION_CONFLICT、503 DRAMA_TASK_UNAVAILABLE。

副作用：受理冻结分集、当前 set、主体、风格核心 DNA、所选模型及 `drama.storyboard_generate@v1`。生成温度为 0.3，按预算分块，严格校验封闭字段和主体引用。每镜必须且只能包含 `description`、`lighting`、`ambientSound`、`imagePrompt`、`videoPrompt`、`shotGoal`、`emotionalTone`、`bgmMood`、`framing`、`cameraMotion`、`angle`、`composition`、`durationSeconds`、`dialogues`、`soundEffects`。旧镜号仅供参考，模型不得输出 `shotNumber`、`id`、`subjectIds` 或 `subjectRefs`。

基于分集正文的分镜生成和选镜返工要求 `imagePrompt` 聚焦中文画面定格事实，包括动作、主体引用、空间布局、人物外观表情及前中后景的物件位置。景别、运镜、机位角度、构图、光影和情绪各写入导演卡对应字段，项目核心画风由生图时统一注入。

每项文本上限为 256 KiB（UTF-8），主体代号还原为 ID 后同样受限。去掉主体引用后，画面描述与光影各须含至少一个 Unicode 文字或数字，图像词和视频词再去掉空白后各须至少 15 个字符。画面、光源与运镜的细节由导演提示引导。`shotGoal` 去掉首尾空白后须非空。`ambientSound` 为单个中文字符串，多种声音用逗号或顿号串联。无环境声或配乐时对应字段填 `""`，无对白或动作声时对应数组填 `[]`。`soundEffects` 为有序字符串数组。每条对白仅 `subjectRef` 允许 `null`，无明确要求时省略 `emotion` 和 `speed`。

每个生成分块跨镜收集最多 20 条诊断，按 `path`、`code`、`message` 指出具体错误。原输出与诊断均封装为素材，温度 0.1 至多修复一次。修复后结构仍不合法时任务以 `MODEL_OUTPUT_INVALID` 失败，两轮观测各保留至多 10 条脱敏摘要。返工只提交需要修改的字段，优先校验已确认的范围，允许在该范围内显式清空，仍须满足主体保留与镜头参数要求。

- `STORYBOARD_FIELD_REQUIRED` 指出生成镜头缺失的必填键及填值要求，`STORYBOARD_FIELD_UNEXPECTED` 要求删除多余键，其路径末段在日志与观测中显示为 `*`。
- `STORYBOARD_FIELD_TYPE_INVALID` 在修复材料中标明期望与实际 JSON 类型，含对白数组下标和出错字段。枚举、取值范围或文本内容不合法沿用 `STORYBOARD_OUTPUT_INVALID`，未知主体提及沿用 `UNKNOWN_REF_CODE`。

单块按输出顺序的实际镜号验收逐镜要求。多块先在块内校验单镜时长和可直接判断的全局参数，再合并连续编号并按整集镜号校验逐镜要求。指定镜头的同字段要求覆盖全局参数，有此类覆盖的字段在合并后裁决。镜数和总时长按整集验收。硬要求未满足时任务 failed，errorCode 为 STORYBOARD_REQUIREMENTS_UNMET。全部通过才创建新分镜版本，原版本保留。

导演上下文包括项目名、集号和随主体代号冻结的描述、属性及设定。正文生成沿用已校对的主体名称与别名，以本集提取事实补充上下文，并保留人工编辑的主体字段。镜头引用存回规范主体 ID，下游素材沿该 ID 查找定稿。项目风格和主体连续性事实分别传入。当前 set 存在时，整集重做还读取该版本各镜的镜号、画面、景别、运镜、角度、构图和时长，沿同一预算规划。

正式分集依据其结构项 ID 读取发布修订的 `episodeDurationSeconds`，作为整集时长规划参考。草稿设置的更改随下次发布生效。显式镜头指令优先，每个分块只规划各自覆盖的剧情。输出时长为分镜阶段的规划结果，成片时长由编辑工程的实际轨道决定。工作簿补词沿用原表行秒数。

全项目主体代号固定。预算有余时可带完整主体设定，需收缩时优先保留剧本、指令、既有镜头提及或已关联本集的主体事实。选镜返工以目标镜头为范围，工作簿补词以原行匹配的主体为范围。

工作簿模式从当前 set 的 `sourceId` 验证所属原件与原表行，并将其冻结给 `drama.storyboard_workbook@v1`。工作表名开头的显式集号支持 `07_城门`、`07城门`、`07` 等写法。原表已填写的角色、场景和道具列按分隔项与各自类型的规范名或唯一别名精确匹配。未填写的列从画面和对白按完整名称或唯一别名识别，排除较长已知名称内的短名。旧已导入镜头按原件及镜号、画面、对白和拍摄参数匹配唯一工作表，成功时回填 `sourceRow`。缺少工作簿版本返回 `409 STORYBOARD_WORKBOOK_REQUIRED`，无法逐行核对返回 `409 STORYBOARD_WORKBOOK_ROW_CONFLICT`。每批最多 12 行，校验工作表及行号恰覆盖一遍，生成英文图像词和中文视频词。单批已完整输出但校验失败时修复一次。任何一次输出达到上限，任务以 `failed` 和 `MODEL_OUTPUT_TRUNCATED` 结算。修复输出仍未通过校验时，以 `failed` 和 `MODEL_OUTPUT_INVALID` 结算。失败保留原分镜和提示词。未知出站沿原任务结算规则保留。成功在当前版本更新提示词、主体引用和匹配对白的说话人 ID，保持原镜 ID、顺序、画面、对白原文和时长。导入和打开工作簿分镜从此处独立。

## POST /api/v1/drama-episodes/{episodeId}/storyboard/rework

身份：active 项目所有者。

输入：`{requestId,baseSetRevision,modelRef,mode:'analyze'|'execute',instruction,targetShotIds?,analysisTaskId?}`，可限定当前版本中的目标镜头。确认方案时以 `mode:'execute'` 提交成功分析的 `Task.id`。分析须来自同一所有者、项目和分集，对应同一当前版本及修订，且无需继续澄清。显式选择有效的分析目标子集，省略 `targetShotIds` 执行分析中全部目标。省略 `analysisTaskId` 时沿用直接返工。

任务模板为 `drama.storyboard_rework@v1`，按 analyze/execute 模式使用相应创作规范，温度为 0.2，修复温度为 0.1。

成功：202 Task，analyze 返回目标镜头、字段与需澄清状态，execute 成功后返回变更与当前版本 revision。

错误：409 REVISION_CONFLICT/STORYBOARD_REQUIRED/STORYBOARD_REWORK_ANALYSIS_CONFLICT/STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST/STORYBOARD_REWORK_FIELD_SCOPE_VIOLATION。已知必留提及丢失或确认字段越界经一次修复仍无效时，POST、同请求重放及任务 GET 返回一致的冲突码。

副作用：analyze 只给出方案。确认后的 execute 按每镜分析结果约束字段赋值和清空，省略的字段及未选镜头原样保留。execute 按生成质量门禁检查本次修改的文本，保留必留主体提及。逐镜硬参数检查选定范围，镜数和总时长计入未选及未改镜头，按整集结果验收。硬要求未满足时沿生成端的失败规则处理。版本和分集仍匹配时，同事务更新目标镜头。短时间内尚未结算时以同一 taskId 查询，任务继续单次执行。

## POST /api/v1/drama-shots/candidates/batch

身份：当前登录用户，按镜头归属读取，保留版本及归档可读。

输入：仅接受 `{shotIds:string[]}`，无查询参数。数组非空，每项为小写 UUID v4，去重后最多 100 个。

成功：200 `{shots:Record<string,{revision:number,finalImageCandidateId:string|null,finalVideoCandidateId:string|null,items:ShotCandidate[]}>}`。以镜头 ID 为键，每镜候选按创建时间、ID 升序排列，与单镜 GET 一致。本人无候选的镜头保留 `items:[]`。不存在或属于其他账号的镜头一律省略，全部省略时返回 `{"shots":{}}`。

错误：空数组、元素非法、额外字段或去重后超限返回 400 BODY_INVALID。查询参数返回 400 QUERY_INVALID。

副作用：在同一只读快照内批量查询本人镜头和候选，不修改定稿或修订号。

## GET /api/v1/drama-shots/{shotId}/candidates

身份：项目所有者，保留版本及归档可读。

输入：镜头路径，无查询参数。

成功：200 `{revision,finalImageCandidateId,finalVideoCandidateId,items:ShotCandidate[]}`，候选按创建时间排序。

错误：404 SHOT_NOT_FOUND。

副作用：只读候选与定稿位。`createdAt` 与 `generation` 见[图片生成快照](#主体和镜头候选的图片生成快照)和[视频生成快照](#镜头候选的视频生成快照)。分镜省略 `generationMode`，参考资产按资产 ID 重签。

## POST /api/v1/drama-shots/{shotId}/candidates

身份：active 项目当前分镜所有者。

输入：`{requestId,baseRevision,assetId,mediaType,source}`，mediaType 是 image 或 video，source 为 project_upload 或 library_selected。

成功：201 ShotCandidate 和镜头 revision。

错误：404 ASSET_NOT_FOUND/SHOT_NOT_FOUND、409 REVISION_CONFLICT/STORYBOARD_NOT_CURRENT。

副作用：登记已 ready 资产及其确切位置。项目直传交接引导持有，选材不新增生成历史。

## DELETE /api/v1/drama-shots/{shotId}/candidates/{candidateId}

身份：active 项目当前分镜所有者。

输入：`{baseRevision}`，镜头修订。

成功：200 `{id,deleted:true,revision}`。

错误：404 CANDIDATE_NOT_FOUND、409 REVISION_CONFLICT/STORYBOARD_NOT_CURRENT。

副作用：移除候选并同步持有；若该候选被定稿，只清空对应媒体位置。

## PUT /api/v1/drama-shots/{shotId}/final

身份：active 项目当前分镜所有者。

输入：`{requestId,baseRevision,mediaType,candidateId}`，mediaType 为 image 或 video。

成功：200 `{shotId,mediaType,candidateId,revision}`。

错误：404 SHOT_NOT_FOUND/CANDIDATE_NOT_FOUND、409 REVISION_CONFLICT/STORYBOARD_NOT_CURRENT/REQUEST_CONFLICT。

副作用：候选必须属于本镜头且类型与 `mediaType` 一致，否则返回 `404 CANDIDATE_NOT_FOUND`，原定稿不变。设置定稿时同时清空另一类型的定稿，保留所有候选。跨类型切换可直接 PUT，镜头和当前分镜的 revision 各加 1。

同一用户对同一镜头的 PUT 和 DELETE 共用 `requestId` 作用域。相同请求重放原响应，不再次写入。复用该 ID 改变方法或参数（包括 `mediaType`、`candidateId` 或 `baseRevision`）返回 `409 REQUEST_CONFLICT`。

## DELETE /api/v1/drama-shots/{shotId}/final

身份：active 项目当前分镜所有者。

输入：`{requestId,baseRevision,mediaType}`，mediaType 为 image 或 video。

成功：200 `{shotId,mediaType,candidateId:null,revision}`。

错误：404 SHOT_NOT_FOUND、409 REVISION_CONFLICT/STORYBOARD_NOT_CURRENT/REQUEST_CONFLICT。

副作用：只取消 `mediaType` 指定的定稿，另一类型的定稿及所有候选保持不变。与 PUT 共用上述幂等规则。

## POST /api/v1/drama-shots/{shotId}/image-generations

身份：active 项目当前分镜所有者。

输入：`{requestId,baseRevision,modelRef,parameters?,promptOverride?}`，受理时严格校验镜头 revision，图片参数沿现有路由校验。

成功：202 Task。生成成功后追加镜头图像候选。

错误：400 SHOT_REFERENCE_INVALID/IMAGE_INPUT_INVALID、404 SHOT_NOT_FOUND/SUBJECT_NOT_FOUND、409 REVISION_CONFLICT/IMAGE_OPERATION_UNSUPPORTED、503 IMAGE_UNAVAILABLE。模型参数与张数限制见主体和分镜生图受理规则。

**画面正文和引用**

- 本次 `promptOverride` 去除首尾空白后优先，其次使用已保存的非空 `creationForm.imagePromptOverride`。手工总词完整决定正文，不追加导演卡。只按正文实际提及的本项目主体取定稿图，可提及本镜未绑定的主体。纯文本总词仅保留显式图片。
- 无手工总词时，优先取非空 `imagePrompt`，否则取非空 `description`。随后统一拼接受理时的景别、运镜、角度、构图及非空的光影和情绪。先按主正文、光影、情绪的提及顺序取定稿图，再按 `subjectIds` 补齐。
- 分镜写入、图片和视频共用 `@[主体 ID]` 的识别规则，括号内不跨行、不含方括号。生图时，非小写 UUIDv4 返回 400 `SHOT_REFERENCE_INVALID`，主体不属于本项目返回 404 `SUBJECT_NOT_FOUND`。
- 主体图之后依次取 `creationForm.references` 中 `mediaType=image` 的图片。按 `assetId` 保留首次出现的位置，超限不截断。上一镜尾帧和本镜草稿首尾帧都不会自动带入。正文有定稿图的提及展开为“主体名（参考图1）”等，无图时只写主体名。仅对未在正文标注的剩余图片追加用途说明，例如“参考图2用于色调。”
- 画风使用目录 `coreDna` 或项目自定义风格。合并空白、忽略大小写后，正文包含画风开头 16 个字符时跳过追加。分镜统一使用目录的 `negativePrompt`，有内容时在末尾写入负向规避。无人场景的 `sceneNegativePrompt` 仅用于主体库场景设定图。

副作用：受理时冻结实际提示词和参考图。候选与历史的 `displayPrompt` 取本次生效的手工总词或 `imagePrompt`，将其中的 `@[主体 UUID]` 固化为当时的 `@主体名`。后续改名不改变显示词，私有入模词不进入历史。对已知 jobId 使用现有 compute 恢复后，原任务可挂接异步查询失败子项的新输出。生图和图片编辑受理后只追加候选，修改草稿、切换定稿或并发新增候选均不阻止追加。仅项目归档、镜头删除或原分镜集不再是当前版本时发生版本冲突（`conflicted / REVISION_CONFLICT`）。新增候选推进镜头和分镜的 revision，保留当前草稿及定稿。已删除镜头的迟到历史标记 sourceDeleted。恢复期间仅观察原生任务。

## POST /api/v1/drama-episodes/{episodeId}/image-generations

身份：active 项目所有者。

输入：`{requestId,baseRevision,modelRef,parameters?,promptOverride?,onlyWithoutFinalImage?}`，baseRevision 对应当前分镜。

成功：202 Task，结果按镜头出具。

错误：400 SHOT_REFERENCE_INVALID/IMAGE_INPUT_INVALID、404 EPISODE_NOT_FOUND/SUBJECT_NOT_FOUND、409 REVISION_CONFLICT/IMAGE_OPERATION_UNSUPPORTED、503 IMAGE_UNAVAILABLE。非空整集请求预检公共参数和张数。

副作用：按当前镜头顺序批量冻结。`onlyWithoutFinalImage: true` 只选择图片和视频均未定稿的镜头。正文、引用、生产者、历史和恢复规则同单镜。参考图超限仅影响对应镜头，其他镜头继续执行。恢复一个子项时，其他已结算镜头的候选和结果保持原样。

## POST /api/v1/drama-shots/{shotId}/audio-generations

身份：active 项目当前分镜所有者。

输入：`{requestId,baseRevision,modelRef,parameters?}`，镜头 revision，parameters 可含 speed、volume、pitch、format。

成功：202 Task，成功生成按对白顺序的音频片段。`shot_audio` 按对白下标挂接，受理、提交配音前和挂接时都严格校验镜头 revision。在途修改对白等导致镜头 revision 改变时，任务以 `conflicted / REVISION_CONFLICT` 结算，不挂接过期片段。

错误：404 SHOT_NOT_FOUND、409 REVISION_CONFLICT、409 SHOT_VOICE_REQUIRED（未绑定音色）、409 SHOT_VOICE_MODEL_MISMATCH（本人已绑定的音色无法用于所选模型）、503 AUDIO_UNAVAILABLE。错配时 `error.message` 提示镜头号和角色名或旁白。音色不存在或不属于本人仍返回 404 VOICE_NOT_FOUND。模型、策略和服务不可用等错误沿用音频服务契约。

副作用：已受理的相同请求优先回放。新请求按对白顺序冻结本句显式 `voiceRef`，其次为项目旁白或对应角色音色。显式音色须通过本人可用音色核对，可用 null 清除覆盖。整镜共用一个 `modelRef`，受理前按不同音色核验与该模型的兼容性。任一句错配则整镜拒绝，不创建任务或提交生成。提交语速采用本次显式 `parameters.speed`、本句 `speed`、所选模型默认值的优先顺序。音频片段保存实际语速 `speed` 和计划时的句级语速 `dialogueSpeed`，旧片段缺值返回 null。各句通过现有音频生产者提交与登记历史。受理后供应商执行失败仍保留成功片段和逐句回执。

## POST /api/v1/drama-episodes/{episodeId}/audio-generations

身份：active 项目所有者。

输入：`{requestId,baseRevision,modelRef,parameters?}`，baseRevision 对应当前分镜。

成功：202 Task，结果按镜头和对白位置出具。

错误：404 EPISODE_NOT_FOUND、409 REVISION_CONFLICT、409 SHOT_VOICE_REQUIRED、409 SHOT_VOICE_MODEL_MISMATCH、503 AUDIO_UNAVAILABLE。音色错误提示和其他音频服务错误同单镜配音。

副作用：整集共用一个 `modelRef`。按镜头顺序冻结本批次全部对白及音色，跨镜去重核验。任一镜头的音色错配则整集拒绝，不创建任务或提交生成。受理后复用单镜执行、逐句回执和同源历史。单镜和整集以漫剧任务受理为界。此后下架不阻断已冻结但尚未提交的后续句，账号权限、凭据、模型及取消规则仍生效。结果未知先查原请求回执，重新发起按当前资格校验。

## DELETE /api/v1/drama-shots/{shotId}/audios/{clipId}

身份：active 项目当前分镜所有者。

输入：`{baseRevision}`，镜头修订。

成功：200 `{id,deleted:true,revision}`。

错误：404 SHOT_AUDIO_NOT_FOUND、409 REVISION_CONFLICT/STORYBOARD_NOT_CURRENT。

副作用：解绑该音频片段的位置持有，已登记生成历史仍可查询。

## POST /api/v1/drama-shots/{shotId}/candidate-edits

身份：active 项目当前分镜所有者。

输入：`{requestId,baseRevision,candidateId,mode,...}`。图片 uploaded 提供 `assetId`，图片 model 提供 `instruction,parameters?` 和普通选模所需的 `modelRef`。视频 trim 提供 `startSeconds,endSeconds`。裁剪窗口须有正长度，起点可为 0，通用媒体 Worker 根据原片实际时长进一步校验。

图片 model 默认使用 edit。省略 `operation` 且传 `parameters.maskAssetId` 时使用[平台局部涂抹重绘](../providers.md#局部涂抹重绘)，蒙版须为本人 PNG 资产，`modelRef` 须省略，传 null 同样返回 400 `BODY_INVALID`。普通无蒙版编辑须传 `modelRef`。场景的同步准入错误、Task 字段和重放沿用[主体候选编辑](#post-apiv1drama-subjectssubjectidcandidate-edits)。

图片扩图提交 `mode:"model"`、`operation:"outpaint"`、`instruction` 和 `parameters: {geometry}`。使用本镜头 `candidateId` 所指图片作为唯一原图，`modelRef` 须省略。参数边界、场景预检及重放沿用[主体候选编辑](#post-apiv1drama-subjectssubjectidcandidate-edits)。

图片智能超清提交 `mode:"model"`、`operation:"smart_upscale"`、`instruction`、必填 `parameters.size` 和可选 `parameters.aspect_ratio`。使用本镜头候选为唯一参考图，字段限制、场景预检与重放沿用主体候选编辑。[主体候选编辑](#post-apiv1drama-subjectssubjectidcandidate-edits)

视频编辑的 `candidateId` 须为本镜视频候选，`baseRevision` 为本镜修订。去字幕 `mode:"subtitle_remove"` 仍须提供 `modelRef` 与 `expectedCapabilitiesVersion`。使用支持 1080p 和 `audio_setting=origin` 的 HappyHorse `video_edit`，原片画面时长须为 3–15 秒。可传 `region:{x,y,width,height}`。各值为 0 至 1，宽高必须为正，框须完整位于画面内，供应商优先处理框内区域。

视频智能超清只接受 `{requestId,baseRevision,candidateId,mode:"upscale",resolution:"1080p"|"4k"}`。传入 `modelRef`、`expectedCapabilitiesVersion`（含 null）、`sceneKey` 或其他未知字段均返回 400 `BODY_INVALID`。服务端按档位解析场景，Task 返回 `modelRef:null` 和对应的 `sceneKey`。首个就绪模型不支持目标清晰度或视频超清能力时返回 409 `SCENE_MODEL_CAPABILITY_MISMATCH` 和具体档位提示，不跳过该模型使用备选。

| 目标  | 场景                        | 已达目标，禁止提交        |
| ----- | --------------------------- | ------------------------- |
| 1080P | `video.smart_upscale_1080p` | 短边 ≥ 1080 或长边 ≥ 1920 |
| 4K    | `video.smart_upscale_4k`    | 短边 ≥ 2160 或长边 ≥ 3840 |

超清与工作台共用[视频任务](compute.md#post-apiv1computevideos)。两档均先探测原片有效画面流、显示尺寸与画面时长。原片无效、声明的时长档位无法覆盖原片或已达目标时，任务分别记录 `VIDEO_UPSCALE_SOURCE_INVALID`、`VIDEO_UPSCALE_DURATION_UNSUPPORTED` 或 `VIDEO_UPSCALE_ALREADY_AT_TARGET`，不向供应商提交。

优先使用路由声明的 `video_edit`，其次为 `video_ref`。仅按声明填画幅与时长，优先自适应画幅和覆盖原片的最小合法整数秒档。仅最长合法档允许 0.01 秒测量尾差。路由支持原生保声时直接采用有效 MP4，否则探测中间片，有声源回封原声，静音源按需裁短。降级后按实际路由重新确定处理方式。成片无效或后处理失败分别记录 `VIDEO_UPSCALE_OUTPUT_INVALID`、`VIDEO_UPSCALE_POSTPROCESS_FAILED`。仅最终成品追加为新候选，保留原候选和定稿。

成功：uploaded 返回 201 候选，model、trim、去字幕与超清返回 202 Task。裁剪 action 为 `shot_video_trim`，成功 output 为 `{assetId,candidateId}`。去字幕与超清 action 为 `shot_video`，同既有分镜视频任务从项目任务 GET 读取，成功的 `output[0].candidateIds` 为本镜新候选。

错误：400 BODY_INVALID、404 CANDIDATE_NOT_FOUND/ASSET_NOT_FOUND、409 REVISION_CONFLICT、503 IMAGE_UNAVAILABLE/COMPUTE_UNAVAILABLE/VIDEO_UNAVAILABLE。去字幕仍可返回 409 SHOT_VIDEO_EDIT_ROUTE_UNSUPPORTED/VIDEO_CAPABILITIES_STALE。去字幕源片探测与实际时长错误在已受理任务中返回 `SHOT_VIDEO_EDIT_SOURCE_INVALID` 或 `SHOT_VIDEO_EDIT_DURATION_UNSUPPORTED`。

副作用：编辑结果成为新候选，保留原候选及定稿。只在镜头上下文登记最终可用文件的编辑历史，displayPrompt 为 null。重复 requestId 复用同一任务，供应商回执未知时查询原请求，继续使用原任务身份。

## GET /api/v1/drama-shots/{shotId}/generation-history

身份：镜头所属项目所有者，归档可读。

输入：可选 `mediaType=image|video|audio`、`limit`、`cursor`。

成功：200 `{items,nextCursor}`，按现有 U1 顺序读回镜头上下文。

错误：400 QUERY_INVALID、404 SHOT_NOT_FOUND、503 ASSET_LIBRARY_UNAVAILABLE。

副作用：通过 U1 同源历史签发，无独立历史表。

### D5 视频与媒体编辑

普通视频任务使用现有 [视频能力与任务](./compute.md#get-apiv1computevideo-capabilitiesmodelref)，客户端读取能力版本后才能提交。每个目标冻结当前镜头、草稿槽、主体/场景定稿、口播输入和所选能力版本。生成结果只追加视频候选。通过 `PUT /final` 选定视频时清空图片定稿，改选图片时清空视频定稿。总览随当前版本和定稿更新，未选类型的资产 ID 为 null。

### 镜头候选的视频生成快照

新生成的分镜视频及其定稿副本在 `generation` 返回 `{mediaType:"video",modelRef,modelName,mode,ratio,resolution,durationSeconds,generateAudio,completedAt,references}`。模型名取分镜任务受理时的本人目录展示名。模式与参数取本次请求，未指定的比例、分辨率、时长或声音开关返回 null。原生视频任务的 `completedAt` 为生成完成时间（UTC ISO 8601），与候选创建时间 `createdAt` 独立。模型改名、参考变化或复制不改快照，旧任务未保存公开输入时不推断补写。

`references` 按受理顺序列出 `{assetId,mediaType,role,name?}`，认证素材以本地 `materialId` 替代 `assetId`。首尾帧分别为 `first_frame`、`last_frame`。主体沿用 `character | scene | prop` 与当时名称。手动参考按类型取 `reference_image | reference_video | reference_audio`，自定义用途作为 `name`。全能多参的同一资产可保留多项用途，实际提交槽和持有按身份去重，未使用参考时返回 `[]`。公开引用在自动配音和音色短样本加入前冻结，不包含内部样本、私有提示、上游标识或 URL。将内部短音频当作手动参考提交时按 ASSET_NOT_FOUND 拒绝。

普通参考可用 `dramaProjectId` 和 `assetIds` 调用[资产解析](assets.md#post-apiv1assetsresolve)。认证素材沿用任务期保护，快照中的 `materialId` 不建立资产持有，不参与资产解析。

## POST /api/v1/drama-shots/{shotId}/video-generations

身份：active 项目当前分镜所有者。

输入：`{requestId,baseRevision,modelRef,expectedCapabilitiesVersion,parameters,promptOverride?}`。受理时严格校验 baseRevision 与镜头 revision，包括上游素材核验后写入任务前的复核。parameters 至少含 mode，支持 `text_to_video | first_frame | last_frame | start_end | reference_subjects | full`，以及 `ratio,resolution,durationSeconds,generateAudio,audioType,audioSetting,watermark,offPeak` 的可选标量。durationSeconds 若传入须为 4–15 整数秒，可选参数另依所选能力版本校验。非空的本次 `promptOverride` 优先，总词用作正文并继续携带实际引用及台词要求。首帧、尾帧或首尾帧模式使用独立的 `creationForm.videoFramePrompt`，为 null 时沿用 `videoPrompt`，显式空串和原先已存空串保持空帧词。其它模式优先已保存的 `creationForm.videoPromptOverride`，未设置时使用 `videoPrompt`。

成功：202 Task，action 为 shot_video。output 按目标镜头给出 `{shotId,jobId,status,candidateIds,errorCode,errorMessage?}`，成功输出追加为视频候选并推进镜头与分镜的 revision，保留当前草稿和定稿。

错误：400 BODY_INVALID/VIDEO_MODE_UNSUPPORTED/VIDEO_INPUT_INVALID、404 SHOT_NOT_FOUND/MATERIAL_NOT_FOUND、409 REVISION_CONFLICT/SHOT_VIDEO_FRAME_REQUIRED/SHOT_VIDEO_REFERENCES_REQUIRED/VIDEO_CAPABILITIES_STALE/MATERIAL_NOT_ACTIVE。认证核验暂不可用时返回对应上游错误，503 VIDEO_UNAVAILABLE 表示视频服务未挂载。

副作用：首帧、尾帧、首尾帧模式冻结相应草稿槽。全能多参在支持认证素材的所选路由验证本地 materialId 和上游状态，受理时保护在途素材。私有入模提示以中文自然句和「台词与旁白」「配音要求」拼接。全能多参且路由支持参考音频时，使用与当前台词和音色匹配的音频片段，按实际提交的音频引用顺序编号，相同资产复用编号。无匹配引用、语速或情感时分别省略该项。接口及原生历史保留用户可见显示词和已登记业务 ID。历史由原生视频生产者登记。原生任务部分成功后显式恢复时，按原始索引只追加新登记的输出，已删除的候选不会恢复。受理后修改镜头或并发新增候选不影响追加。仅项目归档、镜头删除或原分镜集不再是当前版本时发生版本冲突（`conflicted / REVISION_CONFLICT`）。已删除镜头的迟到历史标为 sourceDeleted。

下架或原生成型号不再可用后，匹配镜头、句序、原文、当前实际音色引用及语速且资产可用的历史片段仍可供视频和剪映导出复用。下架或当前账号已无可用型号的音色不再提供新短样本引用。新任务按实际选用的样本复核权限、版本及持有，预检期间失效则返回 409 `REVISION_CONFLICT` 并要求重新发起。

全能多参先按用户选取顺序接入手工素材，再补同镜匹配音色、文本及语速的逐句配音。漏句可复用已接入的同音色配音，或使用本人活跃音色已就绪且由该音色持有的短样本。复用与短样本标为「参考音频N音色」，台词沿本镜对白。每个资产只提交一次。手工音频占用音频和素材名额。Seedance 2.0 和 2.5 的自动参考均接收实测 2–15 秒的 MP3 或 WAV，音频数、总素材数和视觉要求取自路由。Seedance 2.0 的自动配音与短样本合计至多 15 秒。当前 Seedance 2.5 路由允许 10 条音频、16 条素材。开启声音且仍有自动音频容量时，若本人活跃音色缺少合规样本，单镜返回 409 `SHOT_VIDEO_VOICE_SAMPLE_REQUIRED`，整集只标记该镜头失败。关闭声音时跳过自动音频查找和台词提示。其他模式沿自身能力。

## POST /api/v1/drama-episodes/{episodeId}/video-generations

身份：active 项目所有者。

输入：单镜字段加可选 `onlyWithoutFinalVideo`，baseRevision 对应当前分镜版本。

成功：202 Task，按当前镜头顺序返回结果。`onlyWithoutFinalVideo: true` 仅跳过已有视频定稿的镜头，只有图片定稿的镜头仍参与生成。某镜缺帧或参考时，该目标返回 failed，其余目标继续受理。

错误：404 EPISODE_NOT_FOUND、409 REVISION_CONFLICT/STORYBOARD_REQUIRED，其余沿单镜生成。

副作用：同一请求冻结所有目标，复用单镜原生生产者与历史。

## POST /api/v1/drama-shots/{shotId}/frames

身份：active 项目当前分镜所有者。

输入：`{requestId,baseRevision,candidateId,target}`。受理时严格校验镜头 revision。candidateId 指向该镜的视频候选。target 只接受 `{position:'first'|'last'}` 或 `{timestampSeconds}`，时间戳为非负有限秒数，0 合法。

成功：202 `{jobId,state,target,assetId,candidateId,revision,errorCode}`。初始 assetId、candidateId、revision 为空，最新状态通过帧 GET 查询。

错误：400 BODY_INVALID、404 CANDIDATE_NOT_FOUND/SHOT_NOT_FOUND、409 REVISION_CONFLICT、503 COMPUTE_UNAVAILABLE。源时长以媒体 Worker 探测为准，超出源窗口的任务返回 failed 和 INPUT_INVALID。

副作用：抽帧与视频裁剪受理后，修改镜头或并发新增候选不阻止出站和追加。仅项目归档、镜头删除或原分镜集不再是当前版本时发生版本冲突（`conflicted / REVISION_CONFLICT`）。新增候选推进镜头与分镜的 revision。原生媒体服务复用 frames.extract 首尾或指定时间模式。成功时只将选定图片登记为该镜的候选并在同一镜头上下文登记一条 displayPrompt 为 null 的历史。返回的 assetId 可显式 PATCH 到下一镜 creationForm 的首尾帧或参考槽，已有镜头草稿和定稿位照常由各自写入口管理。

## GET /api/v1/drama-shots/{shotId}/frames/{jobId}

身份：创建该帧任务的项目所有者。

输入：镜头 ID、帧任务 ID，无查询参数。

成功：200，同帧 POST 视图。成功的 assetId 可用 `POST /api/v1/assets/resolve` 携带 dramaProjectId 重新签发。发生上述版本冲突时，任务保留状态供原所有者查看，已发布历史按 U1 处理。

错误：404 FRAME_JOB_NOT_FOUND。

副作用：只读数据库任务状态。

### D6 剪辑、成片与剪映 ZIP

## POST /api/v1/drama-episodes/{episodeId}/start-edit

身份：活动项目与分集所有者。

输入：`{requestId,baseRevision}`，revision 对应分集。

成功：200 Episode，首次推进为 `editing`；分集已为 `editing` 或 `edited` 时返回当前 Episode。

错误：当前分镜无镜头或分集未到 `storyboarded` 为 409 `STORYBOARD_REQUIRED`，首次推进时旧 revision 为 409 `REVISION_CONFLICT`。

副作用：有当前镜头时幂等推进剪辑状态，首次推进增加分集 revision。

## GET /api/v1/drama-episodes/{episodeId}/compositions

身份：项目与分集所有者，归档仍可读。

输入：分集 ID，无查询参数。

成功：200 `{items:Composition[]}`，按创建时间和 ID 倒序。

错误：分集不存在或归属不符时为 404 `EPISODE_NOT_FOUND`。

副作用：只读草稿列表。

## POST /api/v1/drama-episodes/{episodeId}/compositions

身份：活动项目与分集所有者。

输入：`{requestId,name,resolution?,aspectRatio?}`。缺省分辨率为 `1080p`，画幅沿用项目。

成功：201 Composition，revision 为 1，允许空草稿。

错误：分集尚未进入剪辑时为 409 `EDITING_REQUIRED`；项目归档时为 409 `PROJECT_ARCHIVED`。

副作用：创建工程草稿。

## GET /api/v1/drama-compositions/{compositionId}

身份：项目与工程所有者，归档仍可读。

输入：工程 ID，无查询参数。

成功：200 Composition。字段为 `{id,projectId,episodeId,revision,name,resolution,aspectRatio,timeline,libraryAssetIds,trackSettings,subtitleStyle,createdAt,updatedAt}`。

错误：工程不存在或归属不符时为 404 `COMPOSITION_NOT_FOUND`。

副作用：只读当前草稿。

## PATCH /api/v1/drama-compositions/{compositionId}

身份：活动项目与工程所有者。

输入：`requestId,baseRevision` 加至少一个草稿字段。数组赋值替换整个数组。

- `name` 最长 100 字符，显式空字符串可保存。`resolution` 为 `720p | 1080p | 4k`，`aspectRatio` 为 `16:9 | 9:16 | 1:1 | auto`。
- `timeline` 最多 256 项，`libraryAssetIds` 最多 4,096 个不重复的本人 ready 媒体 ID。轨道设置项为 `{kind:'video'|'audio'|'subtitle',index,hidden?,locked?,volume?,isMain?,excludeGaps?}`，每种轨道 0..5。图像在视频轨。可省略的布尔字段 `isMain` 和 `excludeGaps` 保存编辑器的主轨及磁吸设置，GET 原样返回显式 false。渲染与剪映导出使用已保存的片段时间位置。
- 每项包含 `kind:'video'|'image'|'audio'|'subtitle'`、`track`、`startSeconds`、`durationSeconds` 和可选 `hidden`，时间以秒计。音视频及图像项接受 `assetId,sourceStartSeconds?,speed?,volume?,muted?`，倍速为 0.5..4，音量为 0..2。视频及图像支持 `visualTransform:{x,y,scale,rotation,fit,width?,height?}`，fit 为 `contain | cover | manual`，manual 要求宽高。字幕支持 `text`、可选 `style`，草稿的 `subtitleStyle` 为其默认值，也可保存 null。
- 分离原声时，同一 PATCH 将视频项设为 `hasAudio:false`，并在独立音频轨项中引用同一视频 `assetId`。渲染与 ZIP 使用同一草稿映射，视频项的本体音轨标记静音，音频项读取真实原声。0 秒、零音量和显式 false 原样保存。
- 音频素材的片段可保存 `useSourceEnd:true`，从保存的 `sourceStartSeconds`（缺省为 0）播放到实测首条音频流末尾。此时保存的 `durationSeconds` 是编辑器估时。普通渲染和剪映工程按实际源窗口及倍速计算时长，时间轴的起点保持原值。左裁与拆分后的右片可继承该标记，右裁与显式设定源终点时清除。已有无标记片段按保存的源窗口校验。
- 字幕项及工程默认样式支持 `positionX`、`positionY` 和 `textAlign`，使用计算服务相同的左上原点、字幕盒中心与框内对齐。显式 0 原样保存。可选 `fontFamily` 保存编辑器显示名，`serif` 和 `Noto Serif CJK SC` 使用 Noto Serif，其余显示名使用 Noto Sans。可选 `outlineOn:false` 在渲染与剪映输出时关闭描边，保存的 `outline` 宽度仍可在重新启用时使用。字幕项样式逐字段覆盖工程默认样式。[通用媒体计算](compute.md#post-apiv1computemedia)

成功：200 更新后的 Composition。

错误：revision 冲突为 409 `REVISION_CONFLICT`，媒体不可用或归属不符时为 404 `ASSET_NOT_FOUND`。

副作用：更新草稿及 revision，同事务更新工程时间轴和素材箱的资产持有，归档继续保护保存值。

## DELETE /api/v1/drama-compositions/{compositionId}

身份：活动项目与工程所有者。

输入：`{requestId,baseRevision}`。

成功：200 `{id,deleted:true}`。

错误：工程不存在为 404 `COMPOSITION_NOT_FOUND`，revision 冲突为 409 `REVISION_CONFLICT`。

副作用：释放草稿自己的引用。该分集仍可查询历史渲染及其资产，已登记历史标记来源删除。

## POST /api/v1/drama-compositions/{compositionId}/copies

身份：活动项目与工程所有者。

输入：`{requestId,baseRevision,name?}`。

成功：201 独立 Composition，revision 从 1 开始。

错误：源 revision 冲突为 409 `REVISION_CONFLICT`。

副作用：复制草稿与素材持有。项目复制同样搬运各分集当前工程草稿及素材持有，成片与导出历史继续属于原项目。

## POST /api/v1/drama-projects/{id}/media-waveforms

身份：有实际有效媒体持有的项目所有者。归档后仅允许重放已受理的请求。

输入：`{requestId,assetId}`，资产为 ready 音频或带声音的视频。

成功：`{jobId,assetId,state,errorCode,peaks,durationSeconds}`。同一请求优先读取原任务的最新状态，处理中为 202，成功、失败或取消为 200。仅成功时返回峰值及时长。

请求尚无对应原生任务时，按同一所有者、资产 ID 和当前原件键 `raw_key` 查找已成功的业务波形任务。命中时直接以 200 返回最早一条的 `jobId`、峰值和时长（按 `created_at`、`id` 升序），不再派发计算。进行中、失败或取消的任务不供新请求复用。

错误：持有或资产不可用为 404 `ASSET_NOT_FOUND`，归档项目新请求为 409 `PROJECT_ARCHIVED`，同一请求改用其他资产为 409 `REQUEST_CONFLICT`，媒体计算不可用为 503 `COMPUTE_UNAVAILABLE`。

副作用：复用既有 `audio.waveform` 原生命令和同次探测数据，只生成数据。音视频预览走带 `dramaProjectId` 的资产 resolve。

## POST /api/v1/drama-compositions/{compositionId}/renders

身份：活动项目以及工程的所有者。

输入：`{requestId,baseRevision}`。

成功：202 渲染记录，结构同渲染 GET；同 requestId 重放沿用原渲染版本。

错误：时间线超过 256 项时，在创建渲染记录前返回 400 `COMPOSITION_TIMELINE_LIMIT`。无媒体为 409 `COMPOSITION_MEDIA_REQUIRED`，超过 64 个唯一原生输入为 400 `COMPOSITION_INPUT_LIMIT`；revision 冲突为 409 `REVISION_CONFLICT`，媒体计算不可用为 503 `COMPUTE_UNAVAILABLE`。

副作用：冻结草稿时间轴、轨道、画幅和唯一引用，复用原生 `composition.render`。成功版本各保存一项独立视频资产及一条工程上下文的 U1 历史。项目 overview 按完成时间倒序展示。

## GET /api/v1/drama-compositions/{compositionId}/renders/{renderId}

身份：工程所属分集与项目的所有者。归档项目仍可读。

输入：工程 ID 和渲染 ID，无查询参数。

成功：200 `{id,compositionId,projectId,episodeId,baseRevision,version,requestId,state,assetId,errorCode,createdAt,completedAt}`。state 为 `pending | running | succeeded | failed | conflicted | unknown`。

错误：渲染不属于所给工程或分集已被删除时为 404 `COMPOSITION_RENDER_NOT_FOUND`。

副作用：只读渲染记录。原分集仍存在时，草稿删除之后仍可查询原来版本。

## POST /api/v1/drama-episodes/{episodeId}/jianying-exports

身份：活动项目与分集所有者。

输入：`{requestId,compositionId?,baseRevision?,format?:'jypack'}`。工程须在本分集，若传 revision 则必须匹配所选草稿或当前分镜版本。指定工程时按保存的时间线、素材和字幕导出。省略工程时按当前镜头顺序优先使用定稿视频、其次定稿图，每句只采用与当前原文、有效音色和语速匹配的最新配音。单有配音也能导出。直出的视频段取镜头配置与实际占用时长的较短值。

成功：202 导出记录，结构同导出 GET。省略 format 时为既有目录 ZIP，含 `draft_content.json`、`draft_meta_info.json` 和 `Resources/`，沿用 `version=360000`、`new_version="114.0.0"`。`format:'jypack'` 使用旧端原生布局和版本，外 ZIP 内含 `.jypack`、`字幕.srt`、`分镜清单.csv`、`导入说明.txt`。内层原生包带相同内容的 `draft_content.json` 和 `draft_info.json`、元信息、`draft_settings`、`Timelines/` 以及相对路径 `materials/` 的实际原件。分镜直出以实际片段占用为字幕时间，清单保留原镜号和画面。编辑工程的 SRT 来自可见字幕轨。外包最多 128 MiB，两个主 JSON 合计最多 2 MiB，时间线最多 4,096 项。

指定工程时，两种格式均沿用 [成片渲染](compute.md#通用媒体处理) 的视频尾差规则。源窗口须包含真实画面，起点在视频流结束前，按倍速换算的源终点最多超出视频流末尾 150 毫秒（含），且同一文件的实测音频流末尾和容器时长均须覆盖该终点。成片延展末帧，工程包保留原件、倍速和时间线位置，分离原声仍按实际音频流范围校验。

错误：无实际媒体为 409 `JIANYING_MEDIA_REQUIRED`，声明的大小下界超过容量会在探测原件前返回 413 `JIANYING_EXPORT_TOO_LARGE`。工程超出上述允许范围会终止为 `JIANYING_SOURCE_WINDOW_INVALID`，无法验证媒体或所需音轨为 `JIANYING_ASSET_UNAVAILABLE`。

副作用：冻结当前选择，通过同一 owner、原件键和 ETag 的内部原生探测核对媒体几何、各主流时间范围与音轨。已有相符的逐流探测结果可复用。成功时通过 `DRAMA_EXPORT` 持有 ZIP。探测与 ZIP 均不登记 U1。随分集删除的未发布对象走共享 GC。另一个显式新导出可重新探测未确认的原件，同一导出保留原任务身份。

## GET /api/v1/drama-episodes/{episodeId}/jianying-exports/{exportId}

身份：导出所属分集与项目的所有者，归档仍可读取保存的导出。

输入：分集 ID 与导出 ID，无查询参数。

成功：200 `{id,projectId,episodeId,source,format,compositionId,requestId,state,assetId,filename,errorCode,createdAt,completedAt}`。source 为 `storyboard | composition`，format 为 `directory | jypack`，state 为 `pending | running | succeeded | failed | conflicted | unknown`。成功后可通过 `POST /api/v1/assets/resolve` 携带 `{dramaProjectId,assetIds:[assetId]}` 获取 `assets[0].downloadUrl`。

错误：其它项目、分集、owner 或已删除任务返回 404 `JIANYING_EXPORT_NOT_FOUND`。

副作用：查询 `unknown` 时异步观察已发出任务的原件探测状态或同一对象回执。特定剪映客户端版本的导入兼容性单独核对。

## GET /api/projects

身份：仅在 `MIO_LEGACY_PROJECTS_ENABLED=true` 且已启用认证时装载。要求有效 Mio Cookie，若携带 Authorization 必须与同一会话的访问标记匹配。当前只列本人所有的迁移项目。

输入：可选 `search` 对名称及描述执行 ILIKE，`project_type` 精确匹配。默认 limit 为 50，范围 1 至 200，offset 默认为 0。

成功：200，返回项目数组，按更新时间和 UUID 倒序。画布及漫剧的名称、归属、归档状态和时间取自新库，展示字段使用同库 `mio_legacy_project_metadata` 的同所有者、同类型记录。无来源记录的内部收纳项目不展示。封面与缩略图仅在配置演练目录并存在有效摘要时返回同源路径，其他情况返回 null。

错误：分页无效返回 400，未认证返回 401，来源不允许返回 403，查询失败返回 503。

副作用：只读，禁止缓存，不读取旧库。

## GET /api/projects/{id}

身份：同上，按服务端会话身份核对项目所有者。

输入：项目 UUID。

成功：200，返回与列表元素相同的单个项目。时间以北京时间显示到秒。

错误：项目不存在、已归档或不属于本人返回 404，其余沿用列表约定。

副作用：只读，不变更最近访问时间。

## GET /api/projects/{id}/cover/{variant}

身份：同项目详情。浏览器直接加载图片时使用同源会话 Cookie。

输入：项目 UUID，variant 为 original 或 thumbnail。

成功：200，返回核对 SHA-256 后的 PNG、JPEG 或 AVIF。只从受控的 `MIO_REHEARSAL_MEDIA_ROOT` 读取按摘要命名的演练副本，前端不传文件名。

错误：无会话为 401。越权、归档、无绑定或未配置演练目录为 404。文件不可读、摘要不符或类型无法确认时为 503。

副作用：只读，禁止缓存及跨站嵌入。此演练入口不承担正式 COS 迁移。

## GET /api/projects/{id}/episodes

身份：同旧项目详情，按当前会话核对项目和分集所有者。

输入：原项目 UUID。

成功：200，按分集序号和 UUID 升序返回原正式分集。正文、标题、摘要、状态来自新库。通过旧分集元数据保留创建及更新时间和原空值语义，未归属分镜及成片的内部恢复分集不在列表中。

错误：无有效会话为 401，项目不可见为 404，存储不可用为 503。

副作用：只读，不更改分集及项目状态。

## POST /api/projects/{id}/episodes/{episodeId}/start-edit

身份：本人会话，要求受信 Origin、有效项目和该项目下的原正式分集。

输入：项目及分集 UUID，Content-Type 为 application/json，请求体为 `{}`。

成功：200，返回与旧分集列表相同的分集详情。已经处于 editing 或 edited 的分集保持原状态。

错误：身份无效为 401，来源不受信为 403，项目或分集不可见为 404，请求体格式或字段错误为 400，缺少可见当前分镜时返回 409 `EPISODE_STORYBOARD_REQUIRED`。

副作用：首次开始剪辑时核对当前分镜、分镜集和兼容记录的归属及版本。存在可见分镜时，在同一事务中把该分集状态推进到 editing、修订号加一并更新兼容时间。重复请求不重复推进，不创建草稿。旧版允许此前仍为 extracted 等状态的分集按此规则进入剪辑。

## GET /api/projects/{id}/compositions

身份：旧项目本人会话，按项目及成片归属筛选。

输入：项目 UUID，可选 `episode_id`。空字符串与不传一致，旧草稿占位符返回空数组。

成功：200，按创建时间和 ID 倒序返回原成片工程数组，保留旧轨道、字幕、素材 ID 及空分集。名称和画幅取自当前成片，旧编辑字段绑定同一修订。

错误：身份无效为 401，项目或指定正式分集不可见为 404。原生修订已变化且没有对应旧编辑字段时返回 409，防止加载过期时间线。

副作用：只读，不启动渲染。

## PATCH /api/projects/{id}/compositions/{compositionId}

身份：本人会话和受信来源。先读取旧版草稿列表，浏览器随请求提交该会话及草稿路径下的 HttpOnly 修订标记。

输入：JSON 以 name、resolution、aspect_ratio、timeline、library_asset_ids、track_settings、subtitle_style 更新已有草稿。省略或 null 保持原值，空列表明确清空。旧轨道和素材 ID 保留供旧版重开。旧版原始比例 `aspect_ratio: "original"` 对应原生 `aspectRatio: "auto"`，列表和保存响应均返回 `original`。

旧版保存最多允许 256 项。已迁入的超长草稿可保留或缩短至当前已保存的长度以内，缩短后按新长度和 256 中较大者限量。每项仍按原生规则校验。此例外仅适用于旧版草稿保存，原生接口与渲染限制保持不变。

成功：200，返回同列表中的单个草稿视图。使用旧版协议时同一浏览器的标签页共享最近读取的修订标记。

错误：无有效会话返回 401，来源不受信返回 403，工程不可见返回 404，未绑定正式分集、未解锁、版本过期或素材不匹配返回 409，输入格式错误返回 400。

副作用：在同一事务写入原生草稿、旧版编辑字段和媒体持有，更新修订及时间。旧版时间线保留转场和锁定标记，不自动渲染。

## GET /api/projects/{id}/compositions/{compositionId}/output

身份：同成片列表，要求同账号同项目的成功导出和可用视频。

输入：项目与成片 UUID。支持单段字节 Range。

成功：200 返回完整 MP4，206 返回指定字节及 Content-Range。演练使用经 SHA-256 校验的私有副本。

错误：身份无效为 401，不可见或无结果为 404，版本冲突为 409，范围不可满足为 416，校验失败为 503。

副作用：只读，禁止缓存和跨站嵌入。

### 旧剪辑素材演练

启用旧项目接口时，GET `/api/assets/{assetId}` 按原个人资产 ID 返回剪辑所用名称、类型、项目、时长等展示信息和同源 file_url。只导入未删除、所有者一致且文件已核对的个人素材。多个旧 ID 可指向同一文件，分别核对归属。有关联项目时须为本人可用项目。旧地址、存储键及摘要不返回。

GET `/api/assets/{assetId}/file` 每次重新校验会话、归属、文件状态、大小、类型和完整 SHA-256，支持单段 Range。完整响应为 200，分段为 206，越界为 416。未登录为 401，不可见为 404，文件校验失败为 503。两个入口均只读，禁止缓存。图片可用原图显示，视频海报、音频波形与衍生文件尚未迁入。

### 旧站分镜列表演练

GET /api/projects/{id}/storyboards 只读返回本人有效项目在迁移时的当前分镜，按原排序值、镜头号、创建时间、ID 升序排列。limit 默认 100，最大 200，offset 默认 0。episode_id 使用旧分集 ID，草稿占位符返回空数组，未归属分镜保留 null。include_gen_params 默认关闭，仅显式开启才返回已审查的参数。分镜或版本与原生记录不再一致时返回 409 STORYBOARD_MIGRATION_PENDING。候选媒体和定稿需分别核对，不能从最近一次生成地址推断定稿。

GET /api/projects/{id}/storyboards/{storyboardId}/media-candidates 在旧站演练中读取本人的当前分镜候选，定稿优先，再按创建时间倒序和 ID 升序。定稿仅取候选记录的 is_finalized。下载走 GET /api/projects/{id}/storyboards/{storyboardId}/media-candidates/{candidateId}/download，核对项目、分镜、版本、候选和本人归属后支持完整与单段文件读取。项目专属素材仅使用该入口，通用素材接口和自由画布不能读取。个人素材仍可通过本人素材接口预览。无权访问或项目不匹配返回 404。旧站仅存图片地址且缺失视频资产的记录，经单独核验后保留原 ID、顺序、来源及定稿标志，url 和 download_url 为空串，metadata.availability 为 unavailable，不提供素材 ID，不替换定稿。版本改变、未完成核验、候选数不符或已绑定的素材不可读时返回 409 STORYBOARD_MEDIA_MIGRATION_PENDING。只有已核验且无候选的分镜返回空数组。此接口不创建候选、不触发派生或生成。

旧剪辑页通过 GET /api/assets 回查缺少资产 ID 的分镜定稿。演练入口要求 scope=project、category=storyboard、project_id 和 asset_type（image、video 或 audio），只读取本人有效项目内可用的分镜候选，排除个人素材与已删除文件。按素材 ID 去重后返回 list、total、has_more、next_cursor，采用 offset 分页，limit 默认 100，最大 200。下载地址仍按项目、分镜和候选校验。

旧剪辑演练通过 GET /api/assets/{id}/waveform 和 GET /api/assets/{id}/composition-preview 读取已核验文件的离线探测结果。按本人会话、项目和候选归属检查，文件摘要、大小及类型须与探测记录匹配。图片的波形状态为 unsupported，无音轨视频为 no_audio，音频不支持构图预览。视频使用已核验的 MP4 原件作为预览，图片返回原图，项目素材沿用分镜下载授权。演练路径为同源会话地址，过期字段为 null，每次读取重新鉴权。缺少探测资料返回 503，不在请求中执行解码。
