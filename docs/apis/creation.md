# 创作工作台会话

[HTTP API 导航](index.md) · [资产与回收站](assets.md) · [图片与视频任务](compute.md) · [配音任务](audio.md)

## 本域共同约定

服务启用生成能力时挂载会话路由。部署前在资产库执行 `pnpm assets:migrate --apply`，再沿用图片、视频和配音的现行迁移。媒体计算需先升级全部 Compute Worker，再开放服务端编辑提交。会话和轮次随资产迁移安装，启动只读核对结构与销户写入围栏。已有工作台历史仍由资产库提供，不自动生成会话。

各接口使用本人登录 Cookie。写请求须携带精确匹配的 Origin 和 `Content-Type: application/json`。字段名使用 camelCase，标识符采用小写 UUID v4。请求体多余字段返回 400，重复或未知查询参数返回 `400 QUERY_INVALID`。响应均设 `Cache-Control: no-store`。错误格式为 `{error:{code,message,requestId}}`，其中服务端请求号与响应头 `X-Request-Id` 相同。未登录返回 401，Origin 不符或写请求缺少 Origin 返回 403，写请求媒体类型错误返回 415。未知路由返回 404，方法错误返回 405。

- `Session` 含 `{id,title,titleCustomized,sessionType,businessDate,lastAcceptedAt,createdAt}`。时间戳为 UTC 字符串，普通会话为 `normal` 和 `null`，每日专用会话为 `daily_edit` 和上海自然日 `YYYY-MM-DD`。
- `titleCustomized` 是布尔值。新会话默认 `false`。迁移前已有的会话无法区分是否曾经改名，统一保留原名并设为 `true`。只有 `normal` 且 `titleCustomized=false` 的会话会自动更新标题。
- `Turn` 含 `{id,sessionId,sequence,requestId,mediaType,taskKind,taskId,state,expectedCount,input,cards,createdAt}`。序号从 1 开始。任务状态沿用各生成服务的 `accepted`、`queued`、`submitted`、`processing`、`materializing`、`completed`、`ready`、`partial`、`failed`、`cancelled`、`unknown` 或 `materialization_failed`。生成服务派发时的 `rejected` 在此显示为 `failed`，保留错误码。
- `input` 为准入时生效的公开参数。输入参考按原顺序放入 `input.references`，每项携带 `assetId` 或 `materialId`，按实际媒体保留 `mediaType` 和 `role`。主体参考保留主体名称 `name`。首尾帧的角色分别为 `first_frame` 和 `last_frame`。读取时同批签出可用的 `thumbnailUrl`，图片缺少缩略图时使用原图，视频使用封面。重新编辑时可按 [turnId 重签](assets.md#post-apiv1assetsresolve)。
- `cards` 按 `index` 从 0 排到 `expectedCount - 1`。槽位数以轮次受理时的记录为准，图片使用准入张数，配音与视频各为 1。卡片基础字段为 `{id,index,type,status}`，`id` 由轮次 ID 和索引组成，`type` 与 `mediaType` 同为 `image`、`video` 或 `audio`。
- 同一账号、生产方、任务和输出索引的活动历史返回 `status="ready"`、`historyId`、`assetId`、`previewUrl`、`originalUrl`，按媒体和已有元数据补充 `posterUrl`、`thumbnailUrl`、`videoUrl`、`audioUrl`、`width`、`height`、`durationSeconds`。回收或彻底删除时只保留基础字段，`status="deleted"`。恢复历史只会让仍可见轮次中的原槽位重新可见。
- 会话卡片预览沿用原有效期。仅[创作日志原件下载](notifications.md#get-apiv1notificationsiddownloads)按需签发 86400 秒链接，不持久化签名 URL。短期凭据对实际有效期的限制见 [COS 约定](../integrations/cos.md)。
- 没有历史的槽位按底层结果返回 `errorCode` 和 `recoverable`。任务确定失败且有公开原因时，失败卡片附带 `errorMessage`。处理中、结果未知和部分成功的空槽均不带任务说明。轮次为 `partial` 时，未产出历史的槽位标为 `failed`。配音任务已就绪但历史尚未写入时，轮次和卡片均为 `materializing`，资产事件投递前仍计入在途。其余空槽沿用任务状态。查询、重放和刷新均不派发生成。

## GET /api/v1/creation/sessions

身份：当前用户。

输入：可选 `cursor`、`limit`（1 至 100）。默认首页 20 条，续页 10 条。游标须原样传回。

成功：200 `{items:Session[],nextCursor:string|null,total:number}`。按 `lastAcceptedAt`、`id` 倒序，仅统计本人未删除的会话。末页游标为 null。

错误：非法或跨账号游标、非法分页参数返回 `400 QUERY_INVALID`。

副作用：只读。

## PATCH /api/v1/creation/sessions/{id}

身份：本人未删除的会话。

输入：仅 `{title}`。去除首尾空白后须为 1 至 80 个 Unicode 码点。

成功：200 返回更新后的 Session。

错误：标题非法返回 `400 BODY_INVALID`。会话不存在、无权或已删除返回 `404 SESSION_NOT_FOUND`。

副作用：覆盖标题并永久设为 `titleCustomized=true`，保留原 `lastAcceptedAt`。提交与原名相同的标题也会锁定。之后仍可手动改名，不能通过清空标题恢复自动更新。

## DELETE /api/v1/creation/sessions/{id}

身份：本人未删除的会话。

输入：JSON 空对象 `{}`。

成功：200 `{id}`。

错误：会话不存在、无权或已删除返回 `404 SESSION_NOT_FOUND`。有在途、待确认的任务或尚未关联任务的配音轮次时，返回 `409 SESSION_HAS_ACTIVE_TASKS`。

副作用：删除前按原请求号核对本会话中尚未关联任务的配音轮次，回填已受理的任务。再与追加、删除轮次共用会话行锁，仅复查未删轮次的在途和未关联任务。已删轮次的底层任务即使恢复执行也不阻止删除会话。允许删除时，在同一事务中标记删除并释放所有轮次的输入持有。生成历史、回收站记录和个人库副本保留。

## GET /api/v1/creation/sessions/{id}/turns

身份：本人未删除的会话。

输入：可选 `cursor`、`limit`（1 至 100，默认 10）。

成功：200 `{items:Turn[],nextCursor:string|null}`。先排除已删轮次，再按 `sequence` 倒序取页。序号允许有空缺，原游标仍可续查更小的序号，即使游标所在轮次已删。末页游标为 null，删空后返回 `{items:[],nextCursor:null}`。

错误：非法或跨会话游标返回 `400 QUERY_INVALID`。会话不存在、无权或已删除返回 `404 SESSION_NOT_FOUND`。

副作用：同页批量读取任务、历史和参考预览。已受理但未关联的配音按原请求号对账回填，同时按下方提交规则更新会话标题和受理时间。

## GET /api/v1/creation/turns/{id}

身份：本人未删除会话中的轮次。

输入：路径中的轮次 ID，无查询参数。

成功：200 返回最新完整 Turn。

错误：轮次不存在、无权、轮次或会话已删除均返回 `404 TURN_NOT_FOUND`。

副作用：按当前历史签出媒体。配音对账与轮次列表相同。

## DELETE /api/v1/creation/turns/{id}

身份：本人创作会话中的单个轮次（一个批次）。未登录返回 `401 UNAUTHORIZED`。

输入：路径为轮次 ID，仅接受 JSON 空对象 `{}`，无查询参数。非法 UUID v4 返回 `404 NOT_FOUND`，携带查询参数返回 `400 QUERY_INVALID`，正文缺失、非对象或含字段返回 `400 BODY_INVALID`。Origin、方法和媒体类型沿用本域共同约定。

成功：200 `{deleted:true,turnId,session}`。回执中的 `turnId` 为目标轮次 ID，`session` 为当前完整的 `{id,title,titleCustomized,sessionType,businessDate,createdAt,lastAcceptedAt}`。会话仍在时，本人重复删除也返回成功和最新会话摘要。

错误：轮次不存在或不属于本人返回 `404 TURN_NOT_FOUND`。所属会话已删返回 `409 SESSION_DELETED`，优先于轮次已删的幂等成功。仅目标轮次在途或待确认时返回 `409 TURN_ACTIVE`，其他轮次仍在执行不影响本次删除。

| 任务种类         | 允许删除的底层状态                                                                                       |
| ---------------- | -------------------------------------------------------------------------------------------------------- |
| `local`          | 已原子受理的本地编辑                                                                                     |
| `image`、`video` | `completed`、`partial`、`failed`、`rejected`、`materialization_failed`，以及支持取消的任务的 `cancelled` |
| `compute.media`  | `succeeded`、`failed`、`cancelled`                                                                       |
| `audio`          | `failed`、`cancelled` 或资产事件已投递的 `ready`                                                         |

副作用：未关联任务的配音先按该轮次的原请求号单独对账，按原受理规则回填。仍未关联、处于 `materializing`（包括已有错误码）或已就绪但资产事件未投递时仍拒绝删除。事务内先锁会话再锁目标轮次，永久标记轮次已删，仅释放该轮次的 `creation_turn_input` 持有。删除本身不改变标题、手动命名标记或最后受理时间。删空后会话保留，继续提交沿用原序号递增。

已删轮次无法恢复，也不能再用该 `turnId` [重签输入](assets.md#post-apiv1assetsresolve)，对应资产逐项返回 `available:false`。保留其他轮次及已受理的二次编辑、生成历史、回收站记录和个人库副本。删除不操作底层任务、媒体对象或积分，无其他有效持有的输入沿既有 GC 规则回收。

## GET /api/v1/creation/turns/active

身份：当前用户。

输入：可选 `watchTurnIds`，逗号分隔的 1 至 50 个轮次 ID。

成功：200 `{items:Turn[],nextCursor:null}`。返回本人未删会话中所有可见的在途或待确认轮次，合并可见的关注轮次。关注轮次即使刚刚结束也返回最新快照，每轮只返回一次。已删轮次即使出现在 `watchTurnIds` 中或底层任务恢复执行也不会返回。

错误：非法 ID、空列表或超过 50 项返回 `400 QUERY_INVALID`。

副作用：读取最新进度，配音对账与轮次列表相同。

## GET /api/v1/creation/turns/by-request/{requestId}

身份：当前用户。

输入：路径中的客户端提交请求号，无查询参数。

成功：200 `{requestId,session,turn}`。还没有供应商库受理记录的配音占位返回 `taskId:null`、`state:"unknown"`，卡片为 `recoverable:false`。`input` 保留已解析的模型、音色、文本、标准模式和参数。找到同一轮次的受理记录后，按任务回填标识与生效参数。分段配音占位、查回和回填都保留原始有序 `segments` 及直接连接的 `text`。

错误：本人已受理请求所属会话已删除时优先返回 `409 SESSION_DELETED`，应终止待确认流程。仅轮次已删、未受理或其他账号的请求号返回 `404 TURN_NOT_FOUND`。

副作用：仅当配音占位尚未关联且供应商库已有同账号、请求号和轮次的受理凭据时，补齐任务 ID 与规整输入，按提交规则更新会话标题和受理时间。

## POST /api/v1/creation/turns

身份：当前用户。一次只能向本人一个会话提交一轮。

输入：仅 `{requestId,sessionId?,kind,input}`。生成请求不传 `sessionId` 新建普通会话，编辑请求按以下来源定位。请求号仅放在外层。

| kind             | input                                                                                                                                                                                                                                                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image.generate` | `{modelRef,parameters}` 或 `{sceneKey,parameters}`。普通生图采用 `prompt` 及可选的 `aspectRatio`、`size`、`n`、`imageAssetIds`。多机位以模型、源图和视角提示词提交。仅支持 `image.smart_upscale` 和 `image.outpaint` 两种场景，遵循[图片准入规则](compute.md#post-apiv1computeimages)，比例字段统一为 `aspectRatio`。 |
| `video.generate` | `{modelRef,expectedCapabilitiesVersion,parameters}`，模式、首尾帧、参考资产、认证素材等见[视频准入规则](compute.md#post-apiv1computevideos)。                                                                                                                                                                         |
| `audio.generate` | `{modelRef,voiceRef,text,mode:"standard",parameters?}`。分段时用 `segments` 替换 `text`，同一音色、MP3，禁止全局 emotion。语速、音调、音量、格式及音色效果见[配音准入规则](audio.md#post-apiv1audiojobs)。                                                                                                            |
| `media.edit`     | 仅 `{operation,source,parameters}`，每次编辑一件，详见下表。                                                                                                                                                                                                                                                          |

成功：202 `{requestId,session,turn}`。同一账号及请求号、相同提交内容可回放仍可见的原会话和轮次，标题、状态和媒体按读取时更新。

普通会话自动命名时，每次受理带非空文案的轮次都用新文案更新标题。取用户提交的图片或视频提示词、配音文本，或扩图和局部重绘中显式填写的提示词。去除首尾空白、将连续空白折叠为一个空格，再取前 30 个 Unicode 码点。无词编辑、空白提示词和服务端补充的内部指令均保留现有标题。仅新建普通会话无文案时使用媒体类型与 UTC 时间。每日专用会话始终保留当日标题或手动设置的标题。

配音占位及前置拒绝不改变已有会话标题。成功关联任务时使用已受理的配音文本。同批关联或迟到补录按会话内的 `sequence` 比较，只有最新已受理轮次可以更新自动标题。已手动改名的会话始终保留用户设置。

错误：非法正文返回 400。本人原请求所属会话已删优先返回 `409 SESSION_DELETED`。仅轮次已删时，原 `requestId` 即使同参重放也返回 `409 IDEMPOTENCY_CONFLICT`，不重新派发、扣费或恢复轮次。异参复用请求号，或同号直连图像、视频任务已受理且没有对应会话轮次时，也返回 `409 IDEMPOTENCY_CONFLICT`。显式指定不可见的会话或提交查回时会话已删除，返回 `409 SESSION_DELETED`。本人未删除会话已满 100 个时新建返回 `409 SESSION_LIMIT_REACHED`。模型、资产、音色、认证素材和并发限额沿用各生成服务的业务错误。

副作用：图像和视频在资产库同一事务内锁定会话、分配序号、写入任务与轮次，接管直接引用的本人输入资产。配音先在资产库占位，再以原请求号在供应商库受理，最后关联轮次。前置 4xx 拒绝时清除占位及因此产生的空会话。中断后以原请求号查回，不重复派发。分段配音占用一个任务，按相邻同情绪合并后的请求数计费，最多三笔，发布一张卡片。同号改变分段顺序、边界、情绪或参数返回 409 IDEMPOTENCY_CONFLICT。三类任务均按工作台来源登记已有生成历史。

### 二次编辑的来源和归属

所有来源都要求本人、资产一致且媒体类型与操作相符。无权、不存在、已回收或卡片不匹配返回 `404 ASSET_NOT_FOUND`。以本人匹配的 `creation_turn` 卡片发起新编辑时，原会话已删优先返回 `409 SESSION_DELETED`，仅来源轮次已删返回 `404 ASSET_NOT_FOUND`。受理时在会话锁内复查来源轮次。多余字段、错误的会话参数或未列操作返回 `400 BODY_INVALID`。

| source                                            | 顶层 sessionId | 目标                                              |
| ------------------------------------------------- | -------------- | ------------------------------------------------- |
| `{type:"creation_turn",turnId,cardIndex,assetId}` | 必填           | 本人未删会话中未删轮次的活动历史卡，索引从 0 开始 |
| `{type:"generation_history",historyId,assetId}`   | 禁止           | 活动历史，归入当天专用会话                        |
| `{type:"library_item",itemId,assetId}`            | 禁止           | 活动个人文件，归入当天专用会话                    |

以数据库首次受理时的 `Asia/Shanghai` 自然日分配专用会话，按账号串行分配轮次。默认标题「二次编辑 · M月D日」可以修改，同名普通会话不参与匹配。总数已达 100 个未删会话时仍可追加，只有需要新建时拒绝。跨日完成或重放沿用原会话。删除后旧请求不再恢复，当天新请求可重新建会话。

| operation                  | parameters                                                                                                                              | 输出媒体和任务种类    |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `image.upscale`            | `{size}` 取 `2K`、`3K`、`4K`                                                                                                            | image / image         |
| `image.outpaint`           | `{geometry:{left,right,top,bottom},prompt?}`，非负像素整数，至少一边为正，总面积不超过原图 3 倍。仅扩图可省略或留空文案，内部指令不回显 | image / image         |
| `image.inpaint`            | `{maskAssetId,prompt}`，非空文案                                                                                                        | image / image         |
| `image.erase`              | 仅 `{maskAssetId}`，取本人就绪 PNG 蒙版的 UUIDv4。传入提示词、模型、`maskMode` 或其他字段返回 `400 BODY_INVALID`                        | image / image         |
| `image.crop`、`image.flip` | `{resultAssetId}`，本人已确认的独立直传 PNG，与原图不同且仅可认领一次                                                                   | image / local         |
| `video.frame_extract`      | `{timestamp}`，单个非负秒数，不超过 3600 且小于实际视频时长。JPEG 宽为源显示宽与 1920 的较小值                                          | image / compute.media |
| `video.trim`               | `{startSeconds,endSeconds}`，从 0 起，结束晚于开始且不超过 3600 秒，区间不超过 600 秒                                                   | video / compute.media |
| `video.upscale`            | `{resolution}` 取 `1080p` 或 `4k`，复用对应超清场景                                                                                     | video / video         |
| `video.subtitle_remove`    | `{region?:{x,y,width,height}}`，归一化正面积矩形须在画面内。优先处理框选区域，框外字幕可能一并清除                                      | video / video         |
| `audio.trim`               | `{startSeconds,endSeconds}`，0.1 秒步长，非负起点且终点更大                                                                             | audio / compute.media |
| `audio.speed`              | `{speed,preservePitch?:true}`，0.5 至 3，最多两位小数，不能为 1。两项音频编辑均限 600 秒以内源音频，输出 MP3                            | audio / compute.media |

局部重绘和消除笔共用 `image.inpaint` 场景，均要求本人就绪的 PNG 蒙版，转正后与原图尺寸一致且有透明度低于 128 的像素。两者都由 OneLink 的 `chat.vision_understand` 结合原图和标记预览识别目标。局部重绘额外传入用户文案。两者均只用原图和冻结指令进行语义编辑，内部指令不进入会话标题、轮次输入或历史。未配置 OneLink 返回 `404 PROVIDER_NOT_CONFIGURED`，仅有自定义供应商返回 `409 SCENE_CUSTOM_PROVIDER_UNSUPPORTED`。视觉场景未启用或无合格模型时返回 409 和场景错误码，不创建轮次或图片任务。受理后无法识别目标时，卡片以 `IMAGE_INPUT_INVALID` 提示重新涂抹后重试，不提交生图。

已知时长越界返回 `400 MEDIA_INPUT_INVALID`。缺少时长时由 Worker 探测原件并拒绝越界任务。图片内容校验失败返回 `400 IMAGE_INPUT_INVALID`，直传来源或对象不符返回 `409 UPLOAD_ORIGIN_REQUIRED` 或 `409 ASSET_SOURCE_CHANGED`。动态场景和超清沿用模型能力及原视频限制。

轮次的 `mediaType` 表示输出类型，`taskKind` 决定进度与历史归属。编辑的 `input` 保留操作、来源、参数与可重签的 `references`。每项仅登记一个工作台编辑结果，`displayPrompt` 为空，局部重绘保留用户原始文案。原件和蒙版由轮次持有，有效工作台历史另持有输入引用。删除会话释放输入持有，保留历史与个人文件。

- `local` 在同一事务内认领上传、写轮次和历史，返回 202、`state="completed"`、`taskId=null`。按轮次 ID 对应历史，不阻塞删除。
- `compute.media` 的任务与轮次同库原子受理。accepted、queued 原样返回，running 和 cancel_requested 映射为 processing，reconciling 为 unknown，以上均阻止删除。succeeded 为 completed，failed 和 cancelled 原样返回。计算与本地编辑卡片均为 `recoverable:false`，没有额外的落库等待态。
