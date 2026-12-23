# 消息中心 HTTP

配置与迁移见[公告配置](../notifications.md)。接口使用普通用户 Mio Cookie，由认证库实时核实主体，忽略 Bearer，不信任客户端 userId。所有响应含 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 和 `X-Request-Id`，错误为 `{error:{code,message,requestId}}`。写入必须携带精确匹配认证允许列表的 Origin；JSON 写入在读取正文前完成单次 Cookie 会话鉴权。允许来源的预检返回 204，携带具体方法、Content-Type 和凭据 CORS 响应头。

公告卡片仅含 `{id,title,body,publishedAt,isRead}`。只向登录用户返回已发布、已生效且启用的公告，顺序为 `publishedAt DESC, id DESC`；正文是纯文本，消费者应以文本显示。匿名、撤销或禁用用户返回 401 `UNAUTHORIZED`。共同错误包括 400 `QUERY_INVALID`／`BODY_INVALID`、403 `ORIGIN_REQUIRED`／`ORIGIN_DENIED`、404 `NOT_FOUND`／`ANNOUNCEMENT_NOT_FOUND`、405 `METHOD_NOT_ALLOWED`、408 `BODY_TIMEOUT`、413 `BODY_TOO_LARGE`、415 `JSON_REQUIRED`、503 `NOTIFICATIONS_UNAVAILABLE`。不返回数据库细节。

## GET /api/v1/announcements

身份：当前登录用户。

输入：`page` 默认 1，范围 1–1000000；`pageSize` 默认 10，范围 1–100，均为十进制正整数。不接受重复或额外查询参数。

成功：200 `{items:公告卡片[],page,pageSize,hasMore}`。非弹窗公告也在列表内；同一发布时间按 ID 倒序保持顺序。

错误：见共同约定。

副作用：只读查询公告与本人已读状态，不续期会话。

## GET /api/v1/announcements/latest-popup

身份：当前登录用户。

输入：无查询参数。

成功：200 `{announcement:公告卡片或null}`。只选择已发布、生效、启用且 `popup=true` 的最新一条；若本人已读该条，返回 null，即使仍有更早未读公告。最新元数据使用 4 秒缓存，同实例写入立即失效，其他实例按 TTL 收敛，未来生效时间会提前截断缓存期限。

错误：见共同约定。

副作用：不标记已读。缓存热且无活跃弹窗时公告域 0 条 SQL；缓存热且有弹窗时仅查一次 `(user_id,announcement_id)` 主键回执；认证查询另计。

## POST /api/v1/announcements/{id}/read

身份：当前登录用户，写入还要求允许的精确 Origin。

输入：UUID v4 公告 ID，JSON `{}`，不接受查询参数或额外正文键。

成功：200 `{ok:true}`；重复提交幂等。

错误：不存在、未发布、尚未生效或停用目标均为 404 `ANNOUNCEMENT_NOT_FOUND`；其余见共同约定。

副作用：只写当前认证用户的回执，跨退出、重登和服务重启保留。关闭弹窗、确认或打开详情由客户端调用同一接口；失败时客户端可关闭并提示下次可能再次提醒。

## GET /api/v1/notifications

身份：本人登录 Cookie，Origin、响应头与本页共同约定一致。仅在图片、视频、音频三条生产路径以及管理保留策略均可用时挂载创作日志入口，三类媒体一起开放。

输入：`type=creation_log` 必填；`page` 默认 1，范围 1–1000000；`pageSize` 默认 10，范围 1–100。下一页传上一页的 `nextCursor` 到 `cursor`，并递增 page；page 大于 1 时缺少游标返回 400 `CURSOR_REQUIRED`。不接受重复或额外参数，游标非法为 400 `QUERY_INVALID`。

成功：200 `{items,page,pageSize,hasMore,nextCursor}`。每项为 `{id,mediaType,jobId,eventKind,title,summary,occurredAt,isRead}`，`mediaType` 为 image／video／audio，`eventKind` 为 completed／partial／failed。标题和摘要是可公开给本人的纯文本，不含供应商原始响应、密钥或媒体正文。按原发生时间、UUID 倒序；不透明游标保留 PostgreSQL 微秒精度，游标对应记录被清理后仍可继续读取。只返回本人记录。

错误：管理策略快照不可用／过期时返回 503 `NOTIFICATIONS_UNAVAILABLE`；其余沿本页共同约定。

副作用：只读本人消息与已读状态。保留天数未设置时展示已有消息；设置后每次查询（包括旧游标续页）都按当前保留窗口过滤，恰满 `retentionDays × 24 小时` 即到期。延长后仅仍在库中的消息可重新展示，已清理的记录不回填。管理策略快照不可用／过期时返回 503 `NOTIFICATIONS_UNAVAILABLE`。

## GET /api/v1/notifications/{id}/downloads

身份：本人登录 Cookie，可无 Origin。提供 Origin 时必须精确匹配允许列表。允许来源的 OPTIONS 返回 204 和 `GET, OPTIONS`。

输入：小写 UUID v4 创作日志 ID，无查询参数。

成功：200 `{notificationId:string,ttlSeconds:86400,items:Array<{index:number,name:string,downloadUrl:string,expiresAt:string}>}`。每项对应一件本人可下载的原件，按任务输出索引 `index` 升序保留原编号。文件名沿用资产库展示名和实际内容类型的扩展名规则。`downloadUrl` 为私有 COS 的 attachment GET，`expiresAt` 为签名截止时间（UTC），短期 `MIO_COS_SESSION_TOKEN` 提前到期会截断实际有效期，详见 [COS 签名约束](../integrations/cos.md#必须遵守的约束)。

失败日志直接返回 `items: []`。完成或部分完成的日志只返回对应任务的活动历史中已就绪、原件键存在且未被 GC 认领的输出。回收、清除或 GC 认领的输出从结果中省略，全部不可用时返回空数组。音频日志可能先于作品登记到达，此时也返回空数组，登记后再次查询即可看到原件。

错误：查询参数返回 400 `QUERY_INVALID`。ID 格式非法、日志不存在、归属他人或达到当前保留期限均返回 404 `NOTIFICATION_NOT_FOUND`。保留策略快照不可用或过期返回 503 `NOTIFICATIONS_UNAVAILABLE`。

副作用：只读，响应为 `Cache-Control: no-store`。按请求签发 24 小时链接，不标记已读，不持久化链接，不写入 `summary`，不返回上游供应商 URL。日志删除或过期后不能再通过该接口签发，已签出的链接仍受 COS 签名、凭据和原件可用性约束。

## PATCH /api/v1/notifications/{id}/read

身份：本人登录 Cookie，必须携带精确匹配允许列表的 Origin；读取正文前完成单次会话鉴权。

输入：UUID v4 ID、JSON `{}`，无查询参数或额外正文键。

成功：200 `{ok:true}`；重复提交保留首次已读时间。

错误：不存在、他人记录、已到期目标均为 404 `NOTIFICATION_NOT_FOUND`；其他错误沿本页共同约定。

副作用：只写当前用户的首次已读时间，跨重登和服务重启保存。

## GET /api/v1/notifications/unread-count

身份：本人登录 Cookie，可无 Origin。提供 Origin 时必须精确匹配允许列表。

输入：唯一查询参数为 `type=creation_log`。

成功：200 `{unreadCount:number}`，统计本人在当前保留窗口内尚未读的创作日志。

错误：参数缺失、额外、重复或非法值返回 400 `QUERY_INVALID`；保留策略快照不可用或过期返回 503 `NOTIFICATIONS_UNAVAILABLE`。

副作用：只读查询，不写入记录或续期会话。

## POST /api/v1/notifications/read-all

身份：本人登录 Cookie、精确允许的 Origin。读取 JSON 前完成单次会话鉴权。

输入：`application/json` 正文 `{"type":"creation_log"}`，无查询参数或额外正文键。

成功：200 `{updatedCount:number}`，返回本次实际更新数，重复提交且没有新增未读时为 0。

错误：有查询参数返回 400 `QUERY_INVALID`，无效正文返回 400 `BODY_INVALID`；保留策略快照不可用或过期返回 503 `NOTIFICATIONS_UNAVAILABLE`。其他错误沿本页共同约定。

副作用：一次更新使用同一 PostgreSQL 语句时间标记本人保留窗口内尚未读的记录。已有已读时间和公告已读状态保持原样。

## DELETE /api/v1/notifications/{id}

身份：本人登录 Cookie、精确允许的 Origin。请求执行单次会话鉴权。分块传输时，先完成鉴权，再检查正文为空。

输入：小写 UUID v4、无查询参数或请求正文。

成功：204 空响应。

错误：提供正文返回 400 `BODY_INVALID`。ID 格式非法、记录不存在、归属他人或已到期均返回 404 `NOTIFICATION_NOT_FOUND`；保留策略快照不可用或过期返回 503 `NOTIFICATIONS_UNAVAILABLE`。其他错误沿本页共同约定。

副作用：只移除本人对应的创作日志，保留作品、资产、`mio_asset_history` 和 `mio_audio_creation_receipts`，音频 outbox 重放同一事件仍由既有回执去重。

允许来源的 OPTIONS 在未读数、全部已读和删除路径分别返回 `GET, OPTIONS`、`POST, OPTIONS` 和 `DELETE, OPTIONS`，单条已读路径的 OPTIONS 仍返回 `PATCH, OPTIONS`。

创作日志与固定 TTL 音频去重回执保存在媒体库 `MIO_ASSETS_DATABASE_URL`，显式迁移 `pnpm creation-logs:migrate` 默认预览，`--apply` 增量建表并保留已有记录；图片／视频迁移也包含同一结构。启动只读校验。后台每秒最多删除一批 100 条到期消息以及一批 100 条到期音频回执，使用 `LIMIT`、`FOR UPDATE SKIP LOCKED`，每批重新读取保留策略。音频回执自 recorded_at 起固定 8 天到期，不受无限保留或调长策略影响。U3 注销机制尚未接入本批代码，注销域实施时须将这些归属记录纳入其 24 小时清理。
