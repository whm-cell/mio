# 创作工作台会话

[HTTP API 导航](index.md) · [资产与回收站](assets.md) · [图片与视频任务](compute.md) · [配音任务](audio.md)

## 本域共同约定

服务启用生成能力时挂载会话路由。部署前在资产库执行 `pnpm assets:migrate --apply`，再沿用图片、视频和配音的现行迁移。会话和轮次随资产迁移安装，启动只读核对结构与销户写入围栏。已有工作台历史仍由资产库提供，不自动生成会话。

各接口使用本人登录 Cookie。写请求须携带精确匹配的 Origin 和 `Content-Type: application/json`。字段名使用 camelCase，标识符采用小写 UUID v4。请求体多余字段返回 400，重复或未知查询参数返回 `400 QUERY_INVALID`。响应均设 `Cache-Control: no-store`。错误格式为 `{error:{code,message,requestId}}`，其中服务端请求号与响应头 `X-Request-Id` 相同。未登录返回 401，Origin 不符或写请求缺少 Origin 返回 403，写请求媒体类型错误返回 415。未知路由返回 404，方法错误返回 405。

- `Session` 含 `{id,title,lastAcceptedAt,createdAt}`，时间为 UTC 字符串。
- `Turn` 含 `{id,sessionId,sequence,requestId,mediaType,taskId,state,expectedCount,input,cards,createdAt}`。序号从 1 开始。任务状态沿用各生成服务的 `accepted`、`queued`、`submitted`、`processing`、`materializing`、`completed`、`ready`、`partial`、`failed`、`cancelled`、`unknown` 或 `materialization_failed`。生成服务派发时的 `rejected` 在此显示为 `failed`，保留错误码。
- `input` 为准入时生效的公开参数。输入参考按原顺序放入 `input.references`，每项携带 `assetId` 或 `materialId`，按实际媒体保留 `mediaType` 和 `role`。主体参考保留主体名称 `name`。首尾帧的角色分别为 `first_frame` 和 `last_frame`。读取时同批签出可用的 `thumbnailUrl`，图片缺少缩略图时使用原图，视频使用封面。重新编辑时可按 [turnId 重签](assets.md#post-apiv1assetsresolve)。
- `cards` 按 `index` 从 0 排到 `expectedCount - 1`。槽位数以轮次受理时的记录为准，图片使用准入张数，配音与视频各为 1。卡片基础字段为 `{id,index,type,status}`，`id` 由轮次 ID 和索引组成，`type` 与 `mediaType` 同为 `image`、`video` 或 `audio`。
- 同一账号、生产方、任务和输出索引的活动历史返回 `status="ready"`、`historyId`、`assetId`、`previewUrl`、`originalUrl`，按媒体和已有元数据补充 `posterUrl`、`thumbnailUrl`、`videoUrl`、`audioUrl`、`width`、`height`、`durationSeconds`。回收或彻底删除时只保留基础字段，`status="deleted"`。恢复后原槽位重新可见。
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

副作用：覆盖标题，保留原 `lastAcceptedAt`。

## DELETE /api/v1/creation/sessions/{id}

身份：本人未删除的会话。

输入：JSON 空对象 `{}`。

成功：200 `{id}`。

错误：会话不存在、无权或已删除返回 `404 SESSION_NOT_FOUND`。有在途、待确认的任务或尚未关联任务的配音轮次时，返回 `409 SESSION_HAS_ACTIVE_TASKS`。

副作用：删除前按原请求号核对本会话中尚未关联任务的配音轮次，回填已受理的任务。再与追加轮次共用会话行锁，复查在途和未关联任务。允许删除时，在同一事务中标记删除并释放所有轮次的输入持有。生成历史、回收站记录和个人库副本保留。

## GET /api/v1/creation/sessions/{id}/turns

身份：本人未删除的会话。

输入：可选 `cursor`、`limit`（1 至 100，默认 10）。

成功：200 `{items:Turn[],nextCursor:string|null}`。按 `sequence` 倒序向前翻页。末页游标为 null。

错误：非法或跨会话游标返回 `400 QUERY_INVALID`。会话不存在、无权或已删除返回 `404 SESSION_NOT_FOUND`。

副作用：同页批量读取任务、历史和参考预览。已受理但未关联的配音按原请求号对账回填。

## GET /api/v1/creation/turns/{id}

身份：本人未删除会话中的轮次。

输入：路径中的轮次 ID，无查询参数。

成功：200 返回最新完整 Turn。

错误：轮次不存在、无权或会话已删除返回 `404 TURN_NOT_FOUND`。

副作用：按当前历史签出媒体。配音对账与轮次列表相同。

## GET /api/v1/creation/turns/active

身份：当前用户。

输入：可选 `watchTurnIds`，逗号分隔的 1 至 50 个轮次 ID。

成功：200 `{items:Turn[],nextCursor:null}`。返回本人未删会话中所有在途或待确认轮次，合并可见的关注轮次。关注轮次即使刚刚结束也返回最新快照，每轮只返回一次。

错误：非法 ID、空列表或超过 50 项返回 `400 QUERY_INVALID`。

副作用：读取最新进度，配音对账与轮次列表相同。

## GET /api/v1/creation/turns/by-request/{requestId}

身份：当前用户。

输入：路径中的客户端提交请求号，无查询参数。

成功：200 `{requestId,session,turn}`。还没有供应商库受理记录的配音占位返回 `taskId:null`、`state:"unknown"`，卡片为 `recoverable:false`。`input` 保留已解析的模型、音色、文本、标准模式和参数。找到同一轮次的受理记录后，按任务回填标识与生效参数。

错误：找不到本人可见轮次返回 `404 TURN_NOT_FOUND`。

副作用：只读查回。仅当配音占位尚未关联且供应商库已有同账号、请求号和轮次的受理凭据时，补齐任务 ID 与规整输入。

## POST /api/v1/creation/turns

身份：当前用户。一次只能向本人一个会话提交一轮。

输入：仅 `{requestId,sessionId?,kind,input}`。不传 `sessionId` 新建会话。请求号仅放在外层。

| kind             | input                                                                                                                                                                                                                                                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image.generate` | `{modelRef,parameters}` 或 `{sceneKey,parameters}`。普通生图采用 `prompt` 及可选的 `aspectRatio`、`size`、`n`、`imageAssetIds`。多机位以模型、源图和视角提示词提交。仅支持 `image.smart_upscale` 和 `image.outpaint` 两种场景，遵循[图片准入规则](compute.md#post-apiv1computeimages)，比例字段统一为 `aspectRatio`。 |
| `video.generate` | `{modelRef,expectedCapabilitiesVersion,parameters}`，模式、首尾帧、参考资产、认证素材等见[视频准入规则](compute.md#post-apiv1computevideos)。                                                                                                                                                                         |
| `audio.generate` | `{modelRef,voiceRef,text,mode:"standard",parameters?}`。语速、音调、音量、格式及音色效果见[配音准入规则](audio.md#post-apiv1audiojobs)。                                                                                                                                                                              |

成功：202 `{requestId,session,turn}`。同一账号及请求号、相同提交内容回放原会话和轮次，状态和媒体按读取时更新。默认标题折叠提示词或配音文本中的空白并取前 30 个码点，无文字时使用媒体类型与 UTC 时间。

错误：非法正文返回 400。异参复用请求号，或同号直连图像、视频任务已受理且没有对应会话轮次时，返回 `409 IDEMPOTENCY_CONFLICT`。显式指定不可见的会话或提交查回时会话已删除，返回 `409 SESSION_DELETED`。本人未删除会话已满 100 个时新建返回 `409 SESSION_LIMIT_REACHED`。模型、资产、音色、认证素材和并发限额沿用各生成服务的业务错误。

副作用：图像和视频在资产库同一事务内锁定会话、分配序号、写入任务与轮次，接管直接引用的本人输入资产。配音先在资产库占位，再以原请求号在供应商库受理，最后关联轮次。前置 4xx 拒绝时清除占位及因此产生的空会话。中断后以原请求号查回，不重复派发。三类任务均按工作台来源登记已有生成历史。
