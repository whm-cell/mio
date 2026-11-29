# 漫剧 D1 / D2a HTTP 契约

[API 导航](index.md)；分期需求见[漫剧工作流 PRD](../tasks/drama-workflow/prd.md)。本页描述 D1 与 D2a 接口；文档/Excel 导入、D3–D6 和生产验收不在本轮范围内。

## 本域共同约定

漫剧与资产同库不同表，使用 `MIO_ASSETS_DATABASE_URL`。配置认证与私有资产后，先显式执行 `pnpm assets:migrate --apply`，再 `pnpm drama:migrate --apply`（本地可用 `pnpm migrate:dev drama --apply`）。迁移以幂等建表/索引安装本域九张表；启动不建表、不改表、不联网，只发现项目表并检查本域列与销户写入触发器。未安装项目表时不注册漫剧路由；安装不完整则启动失败。D2a 任务需配置现有 BYOK 供应商与 PromptRuntime；对话另需既有对话配置及 `pnpm conversations:migrate --apply`，以安装请求与原生输入消息的持久关联。没有额外开关、连接地址或 Canvas 依赖。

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

副作用：事务冻结项目、工作区正文、当前/已发布结构与分集快照，生成新项目/分集 ID，按稳定位置为新项目建立独立资产持有。后台本地短事务创建结构并结算 succeeded，重启可恢复；不复制会话、任务队列、修订历史或物理对象，不新增 U1 历史。结构的 itemId 保留，目标结构 revision 从 1 开始；dialogue 工作区复制为 draft。已经受理的 B1 复制快照没有结构字段，继续按其原快照完成。正在 editing 的分集降至 storyboarded，排除在途编辑执行。D1 的真实媒体字段只有封面；九类位置复制/分集重映射接缝已预留，下游业务表随相应批次接入。若源项目先封存，操作为 failed/PROJECT_ARCHIVED，并释放此次目标预留持有。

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

稳定位置相对于项目：`cover`；其余为 `[episode/<episodeId>/]<kind>/<id>`，kind 为 `source | subject | shot-candidate | creation-form | shot-audio | composition | render | export`。主体候选/参考、composition 时间线/素材箱各使用不同稳定 id；旧可恢复分镜版本使用各自 id，不覆盖旧持有。业务事务只调用共享资产库引用原语，不自行核验对象大小、记账、去重或物理 GC。归档持续保留全部持有。

九张本域表均注册永久销户 INSERT/UPDATE 屏障；清理运行时发现 drama 域，按有界批次删除任务、不可变修订、结构、操作/请求、分集、工作区、项目和本人风格，并以同事务 receipt 记录 remaining。父项目仅在子表清空后删除，避免级联绕过批次上限。在 drama 清空后才进入共享持有释放与物理 GC；不能只安装触发器而遗留业务正文。账号清理不扩展任何远端供应商删除授权。参见[永久注销](../auth.md#永久注销与清理)。

### D2a 结构、任务与修订约定

本期实现 `mio_drama_tasks`、`mio_drama_script_revisions`、`mio_drama_structures`。所有 D2a 写操作除创建/复用对话外均携带 `requestId` 和工作区 `baseRevision`，不使用 Project 或 Episode 的 revision。同作用域同输入重放首次响应，任务的最新状态另由 GET 查询。

`Script={stage,text,revision,conversationId,structure,sources,activeTasks}`，stage 为 `draft | dialogue | structured | published`；sources 本期固定空数组，activeTasks 仅含 pending/running 的 `{id,state}`。`structure` 为 null 或 `{revision,data,publishedRevision,publishedData}`；data 是当前结构草稿（可空），publishedData 是最后发布快照（可空），两者分别保留 revision。手改整稿、采纳对话及恢复纯文本修订会清空当前结构而保留发布快照；旧分集不随之删除。正文 UTF-8 最多 256 KiB，超限 413 BODY_TOO_LARGE；published 阶段修改整稿、结构、生成或采纳前须先 reopen，否则 409 SCRIPT_PUBLISHED。

`Structure={schema:'mio.drama.structure.v1',worldbuilding,scriptDesign,subjects,items}`，结构整体最多 1 MiB；worldbuilding/scriptDesign 各最多 64 KiB。subjects 最多 54 项，每项 `{kind:'character'|'scene'|'prop',name,description}`，name 非空且最多 300 UTF-8 字节，description 最多 16 KiB。items 为 1–10 个有序 `{itemId,title,summary,text}`，itemId 为稳定 UUIDv4，标题非空最多 100 字、摘要最多 3000 字、正文最多 256 KiB。模型只输出冻结 `RefTable` 中 E01 等短代号，解析时一次性还原 itemId；重复、缺失、错序、非法类型及额外字段不填默认值。

`Task={id,projectId,requestId,baseRevision,action,itemId,state,modelRef,templateVersion,output,observations,errorCode,settledRevision}`。action 为 `script_confirm | script_resplit | episode_regenerate`；state 为 `pending | running | succeeded | failed | conflicted | unknown`。不返回入模上下文、路由快照或凭证；数据库仅保留加密凭证信封和去除 apiKey 的路由快照。observations 是现有 PromptRuntime 的出站观测摘要，不包含正文/思考/私有提示词。

任务在短事务中受理并冻结输入、所选 modelRef、ChatRuntimeSnapshot 与 `drama.<action>@v1`。选中路由必须声明 contextWindow，缺失为 409 MODEL_CONTEXT_WINDOW_REQUIRED；固定上下文及输出预算本身放不下为 409 MODEL_CONTEXT_BUDGET_INSUFFICIENT。episodeCount 省略时沿用当前集数，尚无结构时默认 3；regenerate 固定 1 集。仅在出站前用 estimateTokens 按集/场/段落切块，超长段落按 Unicode 码点确定性二分，所有块使用同一冻结模型和分集引用。各块经无会话 executeStructuredPrompt，maxRetries=0，不设置 reasoningEffort；stop 输出校验失败仅修复一次，max-tokens 不修复，未知不重发。不捕获失败后改为分块或换模。多块按原顺序拼接正文/摘要及设定，同 kind/name 主体确定性合并；合并超过结构限额时 failed。

worker 在独立连接持有每任务 advisory lock，以防并发执行；数据库事务不跨模型调用。进程丢失后已 running 的任务置 unknown/EXECUTION_INTERRUPTED，不再出站，pending 可继续。成功结算短事务重新核对工作区 baseRevision 与项目状态；一致则写新结构和不可变修订，否则 conflicted，output 保留且不覆盖当前稿。归档项目不再启动 pending 任务；已运行结果不覆盖归档项目。GET 不触发执行或重发。

`ScriptRevision={id,revision,source,text,stage,structure,restoredFrom,createdAt}`；列表不返回 text/structure，详情返回完整内容。manual、dialogue、confirm、publish 是本期写入来源；恢复通过 restoredFrom 追溯原修订、保留原 source，绝不修改旧修订。

## GET /api/v1/drama-projects/{id}/script

身份：项目所有者，归档可读。

输入：项目 ID，无查询参数。

成功：200 Script。

错误：见本域共同约定。

副作用：只读，不启动模型或媒体任务。

## PUT /api/v1/drama-projects/{id}/script/text

身份：active 项目所有者。

输入：`{requestId,baseRevision,text}`，text 可空，最多 256 KiB。

成功：200 工作区 `{stage,text,revision,conversationId}`，追加 manual 修订；已在 dialogue 则保持，否则进入 draft。

错误：409 SCRIPT_PUBLISHED；其余见共同约定。

副作用：清空当前结构草稿、保留最后发布快照和已有分集；不调用模型，不新增媒体历史。

## POST /api/v1/drama-projects/{id}/script/confirm

身份：active 项目所有者。

输入：`{requestId,baseRevision,modelRef,episodeCount?,episodeDurationSeconds?,instruction?}`；modelRef 非空最多 512 字，episodeCount 为 1–10 整数，episodeDurationSeconds 为 1–3600 整数，instruction 最多 3000 字。未指定时长为 null，不猜测路由/时长。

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

输入：`{requestId,baseRevision,operations}`，operations 为 1–100 个按顺序执行的闭集操作：`{op:'add',item,index}`（0 起始位置）、`{op:'update',itemId,changes:{title?,summary?,text?}}`（至少一项）、`{op:'remove',itemId}`、`{op:'reorder',itemIds}`（当前完整互异 ID 排列）。字段上限同 Structure。

成功：200 `{stage,text,revision,conversationId,structure}`，structure 为更新后的 Structure，进入 structured 并追加 manual 修订。

错误：404 STRUCTURE_ITEM_NOT_FOUND；409 STRUCTURE_REQUIRED/STRUCTURE_ITEM_CONFLICT/STRUCTURE_ORDER_CONFLICT/STRUCTURE_EPISODE_LIMIT/SCRIPT_PUBLISHED；编辑后的完整结构超出大小限额为 413 STRUCTURE_TOO_LARGE，不写入工作区或修订；其余见共同约定。

副作用：事务性修改草稿，不修改已发布分集或资产持有，不调用模型。

## POST /api/v1/drama-projects/{id}/script/structure/resplit

身份：active 项目所有者。

输入：同 confirm，必须已有有效当前结构；reopen 后可使用保留的结构。

成功：202 Task，templateVersion=`drama.script_resplit@v1`；成功结算生成新结构修订并进入 structured。沿用已有位置的 itemId，增加的分集分配新 ID。

错误：409 STRUCTURE_REQUIRED；其余同 confirm。

副作用：复用同一任务流水线，不隐式发布、不新增媒体历史。

## POST /api/v1/drama-projects/{id}/script/structure/items/{itemId}/regenerate

身份：active 项目所有者。

输入：同 confirm；itemId 为当前结构的稳定条目 ID，任务只重写该条目，集数固定 1。

成功：202 Task，templateVersion=`drama.episode_regenerate@v1`；成功结算更新指定条目并保留其他条目、整体设定和主体提纲。

错误：404 STRUCTURE_ITEM_NOT_FOUND、409 STRUCTURE_REQUIRED；其余同 confirm。

副作用：复用同一任务流水线，不隐式修改正式分集或媒体历史。

## POST /api/v1/drama-projects/{id}/script/structure/publish

身份：active 项目所有者。

输入：`{requestId,baseRevision,impactPolicy:'preserve_downstream'|'archive_removed'}`。

成功：201 工作区，进入 published，追加 publish 修订；发布快照与 revision 同事务保存。

错误：非 structured 或缺结构为 409 STRUCTURE_REQUIRED；preserve_downstream 下删除已有持有或状态已超 scripted 的分集为 409 STRUCTURE_DOWNSTREAM_CONFLICT；其余见共同约定。

副作用：按 itemId 原地更新正式分集标题/摘要/正文和顺序，保留相同 itemId 的分集 ID 与下游关联，draft 至少推进至 scripted，不倒退后续状态。移除的旧分集（含 itemId=null 手工分集）在 preserve_downstream 无下游时删除；archive_removed 明确删除其分集并通过既有资产库引用接缝释放该集全部位置持有，不动其他集或 U1 历史。D3–D6 实体尚未实现，本期下游保护依据 D1 分集状态和九类显式持有接缝，不声称已实现后续实体的归档流程。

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

## POST /api/v1/drama-projects/{id}/script/dialogue

身份：active 项目所有者。

输入：`{modelRef?}`，仅新建会话使用；已有绑定时返回原会话，不换模。

成功：201 `{conversationId,purpose:'drama-script'}`；首次绑定设置工作区 dialogue 并增加 revision，复用不增加 revision。

错误：503 CONVERSATION_UNAVAILABLE；新建时快照超过 64 KiB 为 413 CONVERSATION_CONTEXT_TOO_LARGE，未创建会话或绑定；其他模型/对话错误沿现有对话契约。

副作用：仅创建/复用 ConversationService 会话，不生成正文、不写修订或媒体历史。项目锁串行绑定。每轮消息由对话服务读取本轮项目快照，固定三键：scriptSummary 为 `{scriptDesign,episodes:[{itemId,episodeNumber,title,summary}]}` 的确定性 JSON 字符串；worldbuilding 为 `{visualStyle,creationMode,aspectRatio,setting}` 的确定性 JSON 字符串；characters 为按当前结构顺序的 `{kind,name,description}` JSON 字符串数组。没有有效结构时使用正式分集大纲、空设定/主体提纲。统一由现有对话边界序列化并按 64 KiB UTF-8 上限拒绝，不截断。消息、SSE、取消与换模继续走[对话 API](conversations.md)。

## POST /api/v1/drama-projects/{id}/script/adoptions

身份：active 项目所有者，并且输入会话必须是该工作区绑定会话。

输入：`{requestId,baseRevision,conversationId,turnRequestId}`，turnRequestId 沿对话的 1–80 位字母/数字/下划线/连字符规则。

成功：201 工作区，追加 dialogue 修订；若原轮次为 max-tokens，响应保留 truncation 标记，不伪装完整稿。

错误：409 SCRIPT_CONVERSATION_MISMATCH/SCRIPT_PUBLISHED；指定请求非 completed 为 409 CONVERSATION_TURN_NOT_COMPLETED，无持久输入关联为 409 CONVERSATION_TURN_CORRELATION_MISSING；原生日志中该轮缺失、未成功结束或无非空正文为 409 CONVERSATION_TURN_UNAVAILABLE；正文超过 256 KiB 为 413 SCRIPT_TOO_LARGE；归属/请求不存在沿对话 404，读取端口不可用为 503 CONVERSATION_TURN_UNAVAILABLE。

副作用：通过 ConversationService 校验 owner、purpose 与 completed receipt，按持久 input_message_id 定位该原生轮次，仅采纳已持久、非 interrupted 的 assistant text；不采纳工具、thinking、流式 attempt、替代副本或其他轮次，不用“最新助手消息”或输入文本猜测。旧请求缺关联明确拒绝。采纳和新修订落盘同一工作区锁与幂等事务，清空当前结构、保留最后发布快照与分集；不调用模型或新增 U1 媒体历史。
