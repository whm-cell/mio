# 用户资产 HTTP 契约

[API 导航](index.md)；存储与清理约束见 [COS 集成](../integrations/cos.md)。只在认证和完整资产配置启用后注册。

旧 userId 关闭后停止签发新的读写地址，原签名仍受有效期及对象存续约束。注销清理释放所有逻辑持有，经共享 GC 确认独占零引用正式对象不存在；暂存加速过期并在原五分钟 PUT 窗口后复查。新账号与仍有独立合法持有的对象不被旧任务影响。状态与上线门禁见[认证规则](../auth.md#永久注销与清理)。

## 本域共同约定

身份只来自登录 Cookie；服务 Bearer 和请求体不能指定 owner、桶、对象键或目标 URL。POST/PATCH 及带正文的写操作要求允许的精确 Origin 和 `application/json`；个人上传 DELETE 要求允许 Origin 且无正文；GET 提供 Origin 时也须匹配；OPTIONS 无需登录但须允许 Origin。JSON 默认上限 8192 字节、10 秒，个人库写入口上限为 512 KiB，拒绝额外字段，读取正文前完成单次会话鉴权。所有响应 no-store，错误为 `{error:{code,message,requestId}}`，不返回 COS 或数据库错误详情。常见错误为 400 BODY_INVALID/QUERY_INVALID/ASSET_INPUT_INVALID、401 UNAUTHORIZED、403 ORIGIN_DENIED/ORIGIN_REQUIRED、404 NOT_FOUND/ASSET_NOT_FOUND、405 METHOD_NOT_ALLOWED、408 BODY_TIMEOUT、413 BODY_TOO_LARGE、415 JSON_REQUIRED 和 503 ASSET_UNAVAILABLE/ASSET_STORAGE_UNAVAILABLE。

AssetView 是 `{assetId,status,filename,contentType,size,createdAt,downloadUrl?,playbackUrl?,derivatives?}`。`status` 为 pending、finalizing、ready 或 expired。已登记的原件与可下载产物在 ready 时含短期 attachment 下载地址 `downloadUrl`。支持的音频 MIME 和直传视频原件（`asset_kind=original`、`video/*`、已登记的 `mio/raw/<assetId>/` 对象）同时返回顶层 `playbackUrl`。该地址直接播放原件，COS 以 inline 和 `Cache-Control: private, max-age=600` 响应。视频原件播放不依赖派生进度，派生档位内的 `playbackUrl` 仍指向 HLS 主清单。计算任务的内部 HLS 清单与分片可按本人资产 ID 查询元数据，播放地址由[私有 HLS 接口](compute.md#私有-hls)签发。文件名和 MIME 是用户描述，不证明文件类型或内容安全。地址是临时 bearer 凭证，必须避免日志、公开缓存和转交；COS 浏览器直传需配置指定 Origin 的 CORS。若选定的 W3/P5 环境使用临时 COS 凭据，签名 URL 的实际有效期还受该凭据有效期限制；长期受限 Key 不需要额外会话配置。

原件视频在 ready 后返回 `derivatives={enabled,status,profiles}`。计算关闭时为 `{enabled:false,status:"disabled",profiles:[]}`。启用后有派生意图时为 `enabled`，早于此能力或关闭期间上传的原件为 `not_applicable`，其 `profiles` 为空且启动时不回填。

自动派生档位 `poster` 与 `ordinary` 各含 `{profile,jobId,status,errorCode,outputs,playbackUrl?}`。`jobId`、`errorCode` 可为 null。`status` 为 `pending`、`scheduled`、`succeeded` 或 `failed`。调度成功前任务 ID 为空，处理成功后 `outputs` 含 `{assetId,name,role}`。`poster` 优先调度，只交付 JPEG 首帧。`ordinary` 成功后同时返回本人可访问的 HLS 主清单路径。画布档位通过[通用计算接口](compute.md#通用媒体处理)显式提交。封面、预览及 HLS 使用稳定的底层资产 ID，仅作为媒体展示的附属产物，均无独立生成历史或自动加入我的资产的记录。

[素材登记](materials.md#post-apiv1materialsgroupsidmaterials)复用本域的 ready 原件和已登记 derived 图片；不要求客户端重传已知 assetId。内部 `readMaterialSource` 使用独立 20 MiB 上限（视觉 `readVisionSource` 仍为 10 MiB，通用资产仍为 1 GiB），按 raw ETag 的 If-Match 读取并冻结 SHA-256/大小/键；`materialUrl` 重新核对归属、ready 与 raw HEAD 后签发 600 秒无 attachment 的供应商 GET。该 URL 不进入公开 AssetView、日志或永久文件身份；原上传 URL 不得覆盖 ready raw。

绑定非空头像时，`verifyAvatar` 核验本人 ready 资产及实际 COS HEAD 大小、类型。[同源头像入口](auth.md#get-apiv1meavatarassetid)读取时只查数据库，要求本人原图已 ready、有原件键、类型为 JPEG/PNG/WebP、大小为 1 字节至 1 GiB，且原件未进入 GC 的 `pending`、`deleting` 或 `deleted` 状态。优先签发同一用户、同一资产已登记的 WebP 缩略图，缩略图缺失或处于上述 GC 状态时签发原图。签名沿用私有桶 HTTPS inline 地址，剩余有效期 600–1200 秒，不落库。

GIF 转换直接在主服务 A 执行，复用 `mio_assets` 保存不可变的静态 WebP，设置 private ACL；版本化确定性资产 ID 和对象键支持重试、并发恢复与重启复用，不新增表、队列或计算任务。完成登记再次核对原件快照仍为本人 ready。转换细节及前端接口见[头像转换](auth.md#post-apiv1meprofileavatarnormalize)，不改变通用 AssetView 的 attachment 下载语义。

## GET /api/v1/me/storage-usage

身份：当前登录用户。响应遵循本域 Cookie、Origin、no-store 和标准错误包装。

输入：无查询参数。

错误：资产服务未配置或计量／策略不可用时返回 `503 STORAGE_UNAVAILABLE`；其余沿本域共同约定。

副作用：严格只读，不执行数据库写入或行锁。

成功：200 `{quotaBytes,warningAvailableBytes,usedBytes,availableBytes,usageRatio,objectCount,status,reminderVersion,thresholdReminderPending,calculatedAt}`。大小单位为字节，默认配额 5 GiB、可用低于 1 GiB 提醒。`availableBytes=max(0,quotaBytes-usedBytes)`，`usageRatio=usedBytes/quotaBytes`，超额时可大于 1。可用空间为 0 时为 `full`，严格低于提醒阈值时为 `warning`，恰等于阈值仍为 `safe`。本期只计量和提醒，空间不足不禁用上传、生成、查看、下载或清理，不返回预留量、限写或降级字段。

GET 严格只读：按用户主键读取 `mio_storage_usage`，不写数据库、不加行锁、不扫描资产或跨表实时去重。新账号返回零用量而不建行，查询失败不返回假零。管理配额和阈值由装配层传入只读短快照，多实例遵循管理域至多 5 秒的快照有效期。查询同一快照中的媒体策略投影并核对配置版本及生效值；不一致时只读返回 `503 STORAGE_UNAVAILABLE`，不提前展示计量触发器尚未采用的新版本提醒。管理保存结果以管理库事务为准，已提交后的媒体投影同步失败记录日志并由现有后台恢复，不把已成功保存误报为失败。

媒体库中的 `mio_asset_holders(owner_id,asset_id,holder_type,holder_id)` 按实际持有位置保存可扩展引用，使用库内 `(owner_id,asset_id)` 外键约束归属。`mio_storage_objects` 按 `(owner_id,object_key)` 物化去重，用户汇总保存字节数、底层对象数、`waterline_epoch`、确认版本和计算时间。ready 上传及成品登记先建立 `asset` 引导持有；生产者先安装历史或仍有接管责任的任务持有，再交接成品引导持有，上传输入沿各域的持有语义留存。工作台成功登记历史后，由 `history_input` 接管所用直传输入的引导持有。头像、未归档对话的持久视觉／媒体工具输入输出与冻结复刻样本、本地非 deleted 素材的 `source_asset_id` 各有独立持有；对话 offload 或压缩不释放仍可重开的持久历史引用。内部 preview、poster、HLS 清单／分片、staging、未完成上传和仅供应商托管的对象不计；`video.split` 独立 MP4 片段不当作内部 HLS 分片。目录副本、作品和回收站可作为独立持有方复用对象，只计一次，最后一处有效持有释放才扣减。完整目录库与正式媒体物理 GC 不在本单元内实施。

任务级输入持有包括 `media:input`、`compute:input`、`image_input` 和 `video_input`。自动重试、取消待确认、对账中、可继续查询或可恢复落库时保留相应持有。进入不可恢复终态后，同事务解除本任务的输入。手动重试先重新绑定，物理 GC 已认领时返回 404。

图片和普通视频按输出登记生成历史。任务进行中或可恢复时仍保留 `image_output`、`video_output`，进入不可恢复终态后与输入一起释放。限时可查询的任务持有以 `awaiting_recovery` 标记，到期由按账号对账复核。暂不发布历史的镜头编辑（`publish: false`）保留视频产出，直至镜头候选和历史接管，或编辑失败、冲突且不可恢复。

转码和媒体处理中已登记历史的内容文件由历史接管，成功后不额外保留 `compute:result` 或 `media:result`。镜头抽尾帧时，未被选用的首帧在同一事务释放引导持有。未发布的超清后处理文件暂由 `media:result` 持有，视频任务接管或后处理终态失败时释放。内部预览、封面、播放清单和分片的持有与免计量规则不变。画布、镜头、历史、个人库和回收站各自持有同一资产，删除历史移入回收站期间仍计量。彻底删除或清空回收站并释放最后一处持有时，用量在同一事务扣减。

按账号对账在重算前复核升级前遗留的四类产出持有，只释放已终结且不可恢复的产出。未发布的中间文件还要核对镜头编辑和超清任务是否仍待接管。对账不追溯未标记的旧任务输入，不删除内部派生持有，不触发物理文件删除。

调度器提交的自动派生由服务端在受理时核实属主、原件、请求、档位、有效位置及未关联意图，记录派生身份。画布复用公开任务不改变其身份。关联晚于结算时按冻结输入和任务状态复核。存量核对入口为 `node scripts/service/storage-repair.ts <owner>`，只读预览。运维执行 `applyStorageRepair` 时在账号锁内复核原预览和权威来源，仅处理确证终态的自动派生残留和计量偏差。旧作品位置及裸 `asset` 不按时间或删除回执推断释放。

资产及本地素材变更在媒体库同事务维护计量。跨认证／对话库通过装配层读取回调同步持有，不建立跨库外键或事务。头像提交后的同步失败不阻断读取、仅改昵称或清空头像；后台恢复已提交事实。对话持有读取完整持久事件中的图片附件、经既有解析器识别的图片／视频／音频任务卡与成功工具输入，以及对话库冻结的样本字段，不从用户文本或任意 JSON 猜测引用；归档主动释放，分叉在 ready 前安装目标引用。周期对账按账号主键分页，每批至多 10 个账号；尚未物化原生日志的 creating 分叉预约仅保留该位置已有持有并暂缓重建，不阻断正常对话及头像对账；ready 会话缺失日志或其他读取错误仍使该账号本轮对账失败并保留原持有。策略投影每秒独立刷新，不被某个账号的慢对账阻塞，关闭时等待两类在途工作。后台修复与扫描不进入 GET 路径。

资产持有变更或后台对账导致任一下降（`full → warning`、`full → safe`、`warning → safe`）时推进持久化 `waterline_epoch`。`reminderVersion=storage:v1:{status}:{configRevision}:{waterlineEpoch}`，由三者确定性生成。仅 warning/full 且当前版本未确认时 `thresholdReminderPending=true`，满额提醒优先。相同区域内刷新、清理或保存同值配置不重复提醒；实际配置变化或降级后再次升入提醒／满额时产生新版本。

本版为任务持有增加可空恢复标记。存量环境先用 `pnpm storage:migrate` 预览，再显式执行 `pnpm storage:migrate --apply`；常驻环境可用 `pnpm migrate:dev storage --apply`。增量迁移保留资产和任务，分类既有内部媒体并回填 ready original/derived 及已存在的本地素材持有；重跑不恢复已释放的 `asset` 持有。新环境 `assets:migrate --apply` 同时建立计量底座，`materials:migrate --apply` 安装素材引用触发器。头像／当前对话持有由后台按权威源补齐。服务启动只核对结构，缺少迁移或计量触发器时拒绝装载，不自动迁移。

## POST /api/v1/me/storage-usage/reminders/ack

身份：当前登录用户；要求允许的精确 Origin 和 `application/json`。

输入：仅为 `{reminderVersion}`，无查询参数；读取正文前完成单次会话鉴权。

成功：204，无正文。按本人和版本幂等确认已展示；只允许匹配数据库当前区域、配置版本和 epoch 的版本写入确认。旧版本与重复回执均安全返回 204，不清除后续提醒，也不能替其他用户确认。条件更新同时核对媒体策略，并拒绝用较旧配置版本替换已保存的新确认；等待行锁的旧语句快照也受该行条件保护。

错误：沿本域规则，资产库或策略暂不可用返回 `503 STORAGE_UNAVAILABLE`。

副作用：按本人及当前版本幂等记录确认；旧版本或重复回执不改变当前确认。

## POST /api/v1/assets/uploads

身份：当前登录用户。

输入：`{filename,contentType,size,uploadLease?,canvasId?}`；文件名非空且 UTF-8 不超过 255 字节，contentType 是不带参数的 MIME，size 是 1 至 1073741824 的整数。MIME 类型按大小写不敏感语义分类及映射历史默认扩展名，保留既有存储和响应中的原始拼写，不改写资产元数据。

可选 `uploadLease` 仅接受 `true`。Web 的通用直传统一申请临时租约。可选 `canvasId` 为本人活动画布的 UUID v4，指定时租约仅由该画布的正式位置接管。申请与首次登记都复核画布和所属项目，越权或不存在返回 404 ASSET_NOT_FOUND，归档返回 409 ASSET_INPUT_INVALID。同时省略两个字段时维持旧客户端的独立上传。个人库仍走专用入口。

成功：201 `{assetId,uploadUrl,expiresIn:300,uploadHeaders}`。调用方以 PUT 直传对应长度的文件至服务端签发的不可覆盖对象键 `mio/raw/<assetId>/<attemptId>` 并原样发送 `uploadHeaders`（固定为 `{"x-cos-acl":"private","x-cos-forbid-overwrite":"true"}`）。签名绑定 `content-length`、`host`、`x-cos-acl` 与 `x-cos-forbid-overwrite`；丢弃或改变任一请求头会导致签名验证失败。浏览器直传的 COS CORS 须允许调用方精确 Origin、PUT 和签发的请求头。地址到期后新建上传。

错误：见共同约定。

副作用：持久化本人待上传记录并生成不可变最终对象键（存入 `mio_assets.staging_key`）；只签名，不转发文件字节。

## POST /api/v1/assets/{id}/complete

身份：资产所有者。

输入：路径为服务端生成的 UUID，正文必须为 `{}`。

成功：200 AssetView；已登记时重复调用返回同一原件，下载和播放 URL 可重新签发。

租约上传待确认时不计量，首次 ready 由 `upload_lease` 接替引导持有并从数据库当前时间保护 24 小时，重复确认不续期。普通租约由本人在正式位置采用，限定画布的租约仅由目标画布采用。先安装正式持有再撤销租约。自动派生输入、跨库预保护、作品任务临时位置及复制预占均不接管。漫剧复制成功建成目标时，只有冻结快照中仍由目标确切位置持有的资产才接管对应普通租约。复制失败只撤销预占。过期未采用由下次成功对账释放。草稿解除最后一处引用后，仍在有效期且未被 GC 认领的本人原件可重新绑定。画布彻删立即终止未采用原件的限定租约并使未完成上传失效。旧版独立原件不按租约到期处理。其他独立引用按原授权判断。

错误：404 ASSET_NOT_FOUND；409 ASSET_UPLOAD_NOT_FOUND/ASSET_SIZE_MISMATCH/ASSET_SOURCE_CHANGED/ASSET_BUSY/ASSET_EXPIRED/ASSET_FINALIZE_SUPERSEDED；个人库尚未完成的绑定返回 409 ASSET_INPUT_INVALID，必须使用个人库 complete；其余见共同约定。冲突可在明确原因后重试，源内容改变后应新建资产。

副作用：在数据库事务外对直传对象键执行单次 `HEAD` 核验对象存在、实际长度等于声明长度且 ETag 合法；声明 MIME 为 `image/png`、`image/jpeg` 或 `image/webp` 时，再按该 ETag 读取最多 12 字节文件头并核对其与 MIME 一致。不执行桶内复制、整读、解码或额外 ACL 往返。随后通过抢占租约在短 PG 事务内冻结 `source_etag`、登记 `state='ready'`、`raw_key=staging_key` 与 `staging_deleted_at=now()`。计算已启用时，视频原件的 ready 登记与按 `(assetId, profile)` 唯一的 `poster` 和 `ordinary` 两条派生意图同事务提交，并在提交后立即唤醒后台派生调度器（仍保留 5 秒周期兜底）。后台使用持久的同一请求 ID 受理派生，经计算 outbox 投递。配额不足或暂时故障时保持 `pending`，容量恢复后继续；重复完成或重启不会重复创建派生任务。排队、失败及取消均保留已登记的原件和下载。计算启用时，个人库上传、生成视频、媒体处理及转码首次登记的内容视频（`storage_class=content`）同样在事务内写入双档意图，新增意图才唤醒调度。内部预览、封面、HLS 清单和播放分片（`storage_class=internal`）不触发再次派生。

## GET /api/v1/assets/{id}

身份：资产所有者。

输入：路径为服务端生成的 UUID，无查询参数。

成功：200 AssetView；上传未完成且已过 24 小时显示 expired。可下载的 ready 资源返回 5 分钟下载 URL，支持的音频和直传视频原件同时返回剩余有效期 600–1200 秒的原件播放 URL。原件视频返回当前派生状态。

错误：404 ASSET_NOT_FOUND；其余见共同约定。

副作用：读取本人元数据；ready 时在服务端签发下载地址，不读取或代理视频字节。

## GET /api/v1/asset-history

身份：当前登录用户，只返回本人的活动生成历史。随完整资产配置注册，先显式执行 `assets:migrate --apply`；生产域成功结果的接入不由此读取接口触发。

输入：仅接受 `mediaType`（可选 `image`、`video`、`audio`）、`source`（唯一允许值 `workbench`）、`cursor`、`limit`（1..100，默认 20）。省略来源列出全站历史，`source=workbench` 仅列出工作台历史。未知参数、重复参数和无效值均返回 `400 QUERY_INVALID`。不透明游标绑定当前用户、媒体类型和来源，客户端原样回传。跨账号、切换筛选或使用缺少来源的旧游标均返回 `400 QUERY_INVALID`。

成功：200 `{items,nextCursor}`。条目为 `{historyId,taskId,outputIndex,assetId,mediaType,contentType,size,displayName,displayPrompt,transcript,completedAt,sourceSnapshot,sourceDeleted,available,preview}`；同任务的多输出共享 `taskId`，`outputIndex` 保留原始序号（含 0）。`contentType` 和 `size` 为原件 MIME 和字节数。原件不可用时二者和 `preview` 均为 null。仅列出 `state=active`，按真实单输出 `completedAt DESC NULLS LAST, historySeq DESC` 排序，游标保留 PG 微秒精度。只有旧库迁移可有 `completedAt=null`，统一排在已知时间之后，不用创建或恢复时间替代；`nextCursor=null` 表示无下一页。来源已删除仍保留历史及只读来源快照，以 `sourceDeleted=true` 表示不可跳转，不内连接活跃项目过滤历史。

图片历史的 `sourceSnapshot.parameters` 显示当次生效值。非工作台普通图片含 `n`，按实际保存 `aspect_ratio`、`size`，模型见 `sourceSnapshot.modelRef`。场景路由以 `sourceSnapshot.sceneKey` 标识，展示实际档位 `size` 和请求时指定的 `aspect_ratio`，缺失的参数省略。重新编辑时，以 [OneLink 模型目录](providers.md#get-apiv1providersonelinkmodels) 的 `items[].image.parameters` 筛选可以传给新请求的字段和值，并按[图片提交契约](compute.md#post-apiv1computeimages)使用新的 `requestId`。

配音与复刻试听在结算时将非空音色名及来源保存为 `sourceSnapshot.voiceSnapshot`，结构为 `{name,source}`，与音频记录共用当次快照。复刻试听的 `source` 为 `voice_cloning`。全站与项目上下文历史均保留已有的非空音色名。当前页有音色名缺失的音频生成记录时，按本人和有效的任务 UUID v4 一次批量查询音频记录，仅在资产 ID 一致且名称非空时补入响应，旧记录的 `source` 可为 `null`。查询不回写历史，不为截取、变速等 `compute.media` 产物补音色。

画布、漫剧等非工作台来源的视频只展示生效的标量参数，如 `mode`、`ratio`、`resolution`、`durationSeconds`、`generateAudio`，保留 `false` 和零值。配音有生效参数时按原字段保存，如 `format`、`speed`、`volume`、`pitch`。这类来源的 `parameters` 不含提示词、分段文本、输入素材或资产引用。提示词读取顶层 `displayPrompt`，音频台词读取 `transcript`。展示参数不授予原输入的重签权限。

错误：400 QUERY_INVALID；其余沿本域共同约定。

副作用：只读，不创建生成历史或任何持久引用，不调 COS HEAD 或读取文件字节。项目/画布内部按已核实的 `projectId/contextType/contextId` 复用同源查询服务，返回同一 `historyId` 与删除状态，不另建历史副本。

预览结构为 `{originalUrl,downloadUrl,thumbnailUrl,posterUrl,previewVideoUrl,hlsUrl,width,height,durationSeconds,transcript,expiresIn:600}`。`expiresIn` 表示内联媒体签名的最短剩余秒数。内联地址每 600 秒对齐一次，签名窗为 1200 秒。使用逻辑名称的 attachment 下载地址仍单独签发 300 秒。派生预览各自独立，不存在时为 null，不以原件冒充缩略图。`hlsUrl` 仅在当前计算配置启用、私有 HLS 播放入口已注册时返回并重新鉴权；计算关闭时为 null，已登记封面和预览视频的直接 COS 签名仍可用；其余为私有 COS 短期签名。缺失元数据为 null，合法 `durationSeconds=0` 保留。派生未完成或失败不影响原件可用和下载。

新生成的静态 PNG、JPEG、WebP 复用内存字节。通用直传、个人库直传及抽帧等媒体处理产生的同类内容图片以及 TIFF 和静态 GIF 在首次提交 ready 后按 ETag 条件读取一次，上限 32 MiB。媒体任务无需等待缩略图生成，结果重放不会重复处理。内部派生图片不生成缩略图。动画不截取首帧，BMP 直接显示原件，HEIC/HEIF 仅展示占位并保留下载。缩略图限制输入 6400 万像素，按方向转正、等比缩至最长边 480 像素、不放大，编码为质量 80 的私有 WebP。仅已登记且未回收的副本签发 `thumbnailUrl`。生成、上传失败和历史无记录时为 null，无历史回填。缩略图不用于编辑、下载或模型输入。视频两档分别可用，优先展示独立 `poster` 的封面，普通档补齐预览视频和播放包。

历史只读，不提供改名。未沿用业务命名时，名称为 `<displayPrompt前4个有效字符>_<YYYYMMDD>_<序号>.<ext>`：有效字符取 Unicode 字母/数字（含汉字），忽略空白、控制符、路径分隔符和纯符号；空提示词或无有效字符用生产域来源简称。日期取实际完成时间的 UTC+8 自然日，序号按本人当日从 1 原子递增。二次编辑/导出固定 `displayPrompt=null`，配音另保留 transcript；不登记私有入模词 providerPrompt。

图片／视频在已核验对象并确认单个 ready 输出的既有媒体库事务中登记历史；部分成功逐输出保留，后续失败不撤销已确认结果。单路视频转码和通用媒体的独立结果（裁剪、抽帧、分段、混剪、配音渲染及导出）沿同一确认事务登记，保留原输出序号。`video.derivatives`、探测、场景检测、波形与无新结果的参考准备不登记；内部预览、封面和 HLS 不混入历史。失败／取消／文本输出不登记。公开直连图片、视频的新任务按 `workbench` 登记，各输出的重新编辑快照为 [compute.md 中定义的形状](compute.md#post-apiv1computeimages)。该条目持有本人输入资产并接管已采用的直传引导持有，单个实体对象沿统一存储去重计量。生产身份 `(ownerId,producerKind,businessTaskId,outputIndex)` 重放返回原行，已回收或 purged 的历史不复活，不重分配名称或完成时间。

音频发布在 providers 库的记录确认事务内保存真实 `completed_at` 和单向资产 outbox；媒体库独立事务原子提交 event_id 回执、音频历史（含 transcript）及记录／音色／在途样本持有。媒体保护投递不采用通知 TTL 或死信丢弃，暂时性或结果未知的投递保持可重试；同账号按持久序号投递替换，克隆样本 pin 确认前任务不可执行。尚未提交供应商的克隆样本准入遇确定性 ASSET_NOT_FOUND，沿[音频准入契约](audio.md#post-apiv1audiovoicesclone)原子结算任务与准入事件，不阻塞同账号后续投递。试听导入只同步音色持有，不生成历史。关闭账号事件直接确认但不重建媒体行；存量音频只回填真实持有，不推测旧完成时间或补造生成历史。

## POST /api/v1/asset-history/deletions

身份：当前登录用户；只删除本人历史的列表可见性，不删除作品、个人库或认证素材。

输入：无查询参数，仅 `{requestId,historyIds}`；`requestId` 为稳定 UUID v4，`historyIds` 为 1..200 个不同 UUID v4。重复 ID 直接返回 400，不静默去重。幂等作用域为本人及本接口，输入顺序属于请求内容；同键同输入回放原结果，同键异输入返回 409。

成功：200 `{items:[{historyId,recycleBatchId}]}`，按请求顺序返回。每条活动历史产生一个 `open` 回收批次，冻结来源和名称，`expiresAt=deletedAt+30天`；历史同事务转 `recycled`。同根对象最多一个开放批次，即使换 requestId 并发删除也不产生双批次。

错误：400 BODY_INVALID（含重复 ID、数组超长）；404 HISTORY_NOT_FOUND（不存在与非本人统一）；409 HISTORY_NOT_ACTIVE（本人条目已非活动态）或 IDEMPOTENCY_CONFLICT（同键异参）；其余沿共同约定。混入无效项整笔回滚。

副作用：单数据库事务内冻结成员、添加回收批次持有，再释放对应历史持有并保存幂等响应。不触碰其他持有位置，不删除或代理 COS 字节。本接口不开放恢复、彻底删除、清空或物理 GC。

## POST /api/v1/asset-history/clear

身份：当前登录用户，按工作台媒体类型清空本人活动历史。

输入：无查询参数，仅 `{requestId,source:"workbench",mediaType}`。requestId 为 UUID v4，mediaType 为 image、video 或 audio。同键同参回放保存的结果。同键异参返回 `409 IDEMPOTENCY_CONFLICT`。

成功：200 `{clearedCount}`，无活动历史时为 0。一次事务为每条历史建立独立回收批次，30 天内可逐条恢复。其他媒体类型或来源、他人作品及已保存的个人库副本保持原有状态。

错误：400 BODY_INVALID 或 QUERY_INVALID、409 IDEMPOTENCY_CONFLICT；鉴权及基础设施错误沿本域共同约定。

副作用：沿历史删除的持有移交语义将产出移入回收站。工作台参考输入持有在回收和恢复时保留，活动或开放未过期的批次受物理 GC 保护。彻底删除、清空回收站或到期清理时，在历史转为 purged 的同一 SQL 语句释放参考持有。没有其他活跃持有的原件可被物理 GC 回收。

## POST /api/v1/assets/resolve

身份：当前登录用户；Cookie 决定归属，客户端上下文 ID 不能单独授予权限。

输入：无查询参数，仅 `{assetIds,materialIds?,canvasId?,dramaProjectId?,historyId?,turnId?}`。`assetIds` 必填数组（可空），`materialIds` 省略时为空。两数组总数为 1..200，每个数组内的重复 ID 返回 400，ID 均为 UUID v4。`canvasId`、`dramaProjectId`、`historyId`、`turnId` 至多提供一个，且必须为 UUID v4。未知字段和旧参数别名不兼容。

成功：200 `{assets,materials}`，分别保持各自输入顺序。可用资产为 `{assetId,available:true,filename,contentType,size,...预览结构}`，`filename` 为原件文件名，`size` 为原件字节数。仅凭跨账号画布授权访问时省略原作者的文件名。缺失、他人、无合法来源、非 ready 或已被 GC 认领的资产一律 `{assetId,available:false}`，不返回归属详情。选材（无上下文）须存在本人的活动历史、活动个人库持有或有效认证素材；只有回收批次或旧 `asset` 引导持有不能用于新选材。以 `canvasId` 或 `dramaProjectId` 重开须在本人已创建的对应作品中有至少一处正式位置持有该资产，归档作品仍有效，任务临时位置和复制预占不授权，即使来源历史已回收或 purged 也可重签；另一张未绑定作品不能借旧 assetId 重开。

工作台重新编辑以 `historyId` 重签本人活动工作台历史实际采用的输入资产，要求该历史与该资产之间存在 `history_input` 持有。其他来源、回收中、已清除、他人或不存在的历史均按输入逐项返回 `{assetId,available:false}`。恢复后可再重签，返回的原 `assetId` 可以重新提交生成。认证素材项仍核对当前归属和有效状态。

工作台会话以 `turnId` 重签该轮次的输入参考。轮次及其未删除的会话均须归当前用户所有，且该轮次须对每项资产有 `creation_turn_input` 持有。仅有输出历史、其他轮次持有、会话已删除、轮次不存在或无权时，仍返回 200 和对应的 `{assetId,available:false}`。删除或恢复单个输出不改变轮次输入的重签权限。

导入原件及项目导出包通过 `dramaProjectId` 重签。项目中保存的 TXT、Markdown、DOCX、PDF 和 XLSX 源文件须匹配源文件持有位置，ZIP 导出包须匹配导出持有位置。两者均使用 300 秒 attachment 地址，`originalUrl` 与 `downloadUrl` 返回同一地址。ZIP 由对应 `DRAMA_EXPORT` 的稳定业务位提供签发权。通用资产 GET 与确认上传入口对已登记的漫剧 ZIP 返回 404。无上下文选材、Canvas 上下文和其它项目无法取得 ZIP 签名。分集删除释放该集的业务位，归档项目仍可为保留的 ZIP 重签。

错误：400 BODY_INVALID（含数组重复 ID、总数超限、空请求、无效或冲突上下文）、400 QUERY_INVALID；鉴权及基础设施错误沿共同约定。单项不可用通过上述 available 返回，不泄露不存在与他人的区别。

副作用：只读查询与短期签名，不建立业务持有，不读取或中转文件字节。有效素材须本人 `active` 且组 `ready`；带本地原件的返回 `{materialId,previewUnavailable:false,...可用资产结构}`，不依赖原历史存活；remote-only 返回 `{materialId,available:true,previewUnavailable:true}`，不伪造预览；无效或无权素材返回 `{materialId,available:false}`。严禁返回上游 supplier_asset_id / upstream_asset_id。

### 个人库共同约定

以下入口随资产库注册，复用 `MIO_ASSETS_DATABASE_URL`、既有资产库池及显式 `assets:migrate --apply`。当前开放目录树、保存、搜索、逻辑回收和个人库专用本地直传；下载原件及清单使用下文独立入口。

- 所有逻辑 ID 与 `requestId` 均为 UUID v4。`folderId=null` 表示“我的资产”虚拟根，`displayDepth=1`；直属文件夹为 2，最多 10 层。
- 用户输入名称去首尾空白后为 1..255 个 JavaScript 字符单元，须为完整 Unicode 字符串，不含控制字符、`/` 或 `\`。同父目录活动文件夹按数据库 `lower(btrim(name))` 强制唯一，根目录同样受约束；文件允许同名。改名与选择可变对象要求正安全整数 `baseRevision`，陈旧版本返回 409。
- 写入输入只在 HTTP 边界解析；无查询参数，未知 JSON 字段、重复同一逻辑条目 ID 或请求数组不在 1..200 范围统一返回 400 BODY_INVALID。不同逻辑副本即使共用 `assetId` 也不合并。
- `saves/moves/copies/deletions` 以本人、接口和 `requestId` 为幂等作用域，输入数组顺序属于请求；同键同参回放同一逻辑 ID/批次，异参返回 409 IDEMPOTENCY_CONFLICT。
- 不存在与非本人统一返回 404 FOLDER_NOT_FOUND / ITEM_NOT_FOUND / SOURCE_NOT_FOUND；本人回收态返回 409 FOLDER_NOT_ACTIVE / ITEM_NOT_ACTIVE / SOURCE_NOT_ACTIVE；版本、重名、超深、成环和展开超限分别为 409 REVISION_CONFLICT / FOLDER_NAME_CONFLICT / DEPTH_EXCEEDED / TREE_CYCLE / SUBTREE_LIMIT。GC 已认领或底层原件不可用时，新持有统一返回 404 ASSET_NOT_FOUND。

## GET /api/v1/personal-library/nodes

身份：当前登录用户，仅本人活动个人库。

错误：400 QUERY_INVALID；404 FOLDER_NOT_FOUND；409 FOLDER_NOT_ACTIVE；其余沿本域共同约定。

输入：仅 `folderId`（省略为根）、`cursor`、`limit`（1..100，默认 20）。未知或重复参数返回 400 QUERY_INVALID。不透明游标绑定本人、当前目录与查询，切换目录或账号后不得复用；游标名称包含 U+0000 时在 HTTP 边界返回 400 QUERY_INVALID，不进入存储调用。

成功：200 `{folderId,displayDepth,breadcrumbs,items,nextCursor}`。面包屑为根到当前目录的 `{folderId,name,displayDepth}` 数组。文件夹节点为 `{kind:"folder",folderId,parentId,name,displayDepth,revision}`；文件节点为 `{kind:"item",libraryItemId,folderId,name,assetId,mediaType,revision,contentType,size,width,height,durationSeconds,transcript,path}`。`path` 是文件所属目录的完整面包屑，元数据未知为 null，合法零时长原样保留。文件夹在前、文件在后，各组按 `name COLLATE "C",id` 升序，`nextCursor=null` 为末页。仅返回本人活动条目。

副作用：只读一致性快照，不建持有、不读取 COS 或发起外部请求。原件及派生地址通过 `assets/resolve` 按稳定 `assetId` 另行获取。

## GET /api/v1/personal-library/folders/{id}

身份：当前登录用户，仅本人活动目录。

错误：404 FOLDER_NOT_FOUND；409 FOLDER_NOT_ACTIVE；查询参数为 400 QUERY_INVALID；其余沿本域共同约定。

副作用：只读获取目录与完整面包屑，不写持有或访问 COS。

输入：文件夹 UUID v4，无查询参数。

成功：200 `{folderId,parentId,name,displayDepth,revision,breadcrumbs}`，用于深链和目标目录定位；仅限本人活动目录。不以同名文件或临时 URL 代替逻辑身份。

## POST /api/v1/personal-library/folders

身份：当前登录用户；写操作须允许 Origin 与 JSON。

错误：400 BODY_INVALID/QUERY_INVALID；404 FOLDER_NOT_FOUND；409 FOLDER_NOT_ACTIVE / FOLDER_NAME_CONFLICT / DEPTH_EXCEEDED；其余沿本域共同约定。

副作用：单事务新建本人活动目录，不写文件持有或访问 COS。

输入：`{parentId?,name}`，`parentId` 省略或 null 为根。

成功：200 `{folderId,parentId,name,displayDepth,revision}`，初始 revision=1。第 10 层禁止新建子文件夹；同级活动目录冲突返回 409，不覆盖或合并。

## PATCH /api/v1/personal-library/folders/{id}

身份：当前登录用户；写操作须允许 Origin 与 JSON。

错误：400 BODY_INVALID/QUERY_INVALID；404 FOLDER_NOT_FOUND；409 FOLDER_NOT_ACTIVE / REVISION_CONFLICT / FOLDER_NAME_CONFLICT；其余沿本域共同约定。

副作用：同事务核对本人目录和版本后更新名称与 revision，不改子树位置或持有。

输入：`{name,baseRevision}`，无查询参数。只改名，不以 PATCH 暗改父目录。

成功：200 文件夹结构，revision 加一。同级重名或版本冲突返回 409，原状态保留。

## PATCH /api/v1/personal-library/items/{id}

身份：当前登录用户；写操作须允许 Origin 与 JSON。

错误：400 BODY_INVALID/QUERY_INVALID；404 ITEM_NOT_FOUND；409 ITEM_NOT_ACTIVE / REVISION_CONFLICT；其余沿本域共同约定。

副作用：同事务核对本人文件和版本后更新名称与 revision，不改原件或其他独立副本。

输入：`{name,baseRevision}`，无查询参数。

成功：200 `{libraryItemId,folderId,name,assetId,mediaType,revision}`，revision 加一。同级文件允许同名，不改底层资产名、其他副本或生成历史。

## POST /api/v1/personal-library/moves

身份：当前登录用户；写操作须允许 Origin 与 JSON。

错误：400 BODY_INVALID/QUERY_INVALID；404 FOLDER_NOT_FOUND / ITEM_NOT_FOUND；409 FOLDER_NOT_ACTIVE / ITEM_NOT_ACTIVE / REVISION_CONFLICT / FOLDER_NAME_CONFLICT / DEPTH_EXCEEDED / TREE_CYCLE / SUBTREE_LIMIT / IDEMPOTENCY_CONFLICT；其余沿本域共同约定。

输入：`{requestId,targetFolderId?,items}`，目标省略/null 为根。每项为 `{kind:"folder",folderId,baseRevision}` 或 `{kind:"item",libraryItemId,baseRevision}`。

成功：200 `{folders,items,recycleBatchIds:[]}`，返回所有受影响子树节点的新位置、深度与 revision。父子同选按选中根归并，但先核对每个显式选择的归属、活动态及版本。展开后的文件夹与文件合计最多 500；501 起返回 409，绝不静默截断。

副作用：复用计量账号锁并锁定相关祖先链，单事务防止并发交叉移动形成环，禁止移入自身或后代、任意节点超过第 10 层以及目标目录重名。整棵子树深度与 revision 同步更新；任何一项失败整笔回滚，不创建异步操作或中间状态。

## POST /api/v1/personal-library/copies

身份：当前登录用户；写操作须允许 Origin 与 JSON。

错误：400 BODY_INVALID/QUERY_INVALID；404 FOLDER_NOT_FOUND / ITEM_NOT_FOUND / ASSET_NOT_FOUND；409 FOLDER_NOT_ACTIVE / ITEM_NOT_ACTIVE / REVISION_CONFLICT / DEPTH_EXCEEDED / TREE_CYCLE / SUBTREE_LIMIT / IDEMPOTENCY_CONFLICT；其余沿本域共同约定。

副作用：单事务创建独立目录/文件身份与个人库持有，不改源条目或 COS 原件。

输入：同 moves，使用相同 200 项请求与 500 节点展开上限、归属/版本/防环/深度约束。

成功：200 `{folders,items,recycleBatchIds:[]}`。全部文件夹与文件获得新逻辑 ID 和初始 revision=1，共享底层原件并各自新建 `personal_item` 持有。目标文件夹同名时原子分配“名称 副本”“名称 副本 2”等名称；追加后缀时截短原名以保持名称上限及 Unicode 完整。不覆盖、不合并，文件同名保留。来源追溯不设唯一约束，重复复制不受首次上传绑定限制。

## POST /api/v1/personal-library/deletions

身份：当前登录用户；写操作须允许 Origin 与 JSON。

错误：400 BODY_INVALID/QUERY_INVALID；404 FOLDER_NOT_FOUND / ITEM_NOT_FOUND / ASSET_NOT_FOUND；409 FOLDER_NOT_ACTIVE / ITEM_NOT_ACTIVE / REVISION_CONFLICT / SUBTREE_LIMIT / IDEMPOTENCY_CONFLICT；其余沿本域共同约定。

输入：`{requestId,items}`，items 结构、版本核对、父子同选归并及规模上限同 moves，不接受目标目录。

成功：200 `{folders:[],items:[],recycleBatchIds}`。每个归并后独立根产生一个开放回收批次；文件夹整棵活动子树只产生一条顶层批次。冻结成员、原位置、名称与来源，固定 `expiresAt=deletedAt+30天`；先前独立回收的子项不并入新批次。

副作用：单数据库事务内新增回收批次持有、隐藏活动成员并释放各自 `personal_item` 持有。其他独立副本、历史、认证素材和已保存作品持有不变，不同步删除 COS 原件，也不开放恢复、清空或物理 GC。

## POST /api/v1/personal-library/saves

身份：当前登录用户；写操作须允许 Origin 与 JSON。

错误：400 BODY_INVALID/QUERY_INVALID；404 FOLDER_NOT_FOUND / SOURCE_NOT_FOUND / ASSET_NOT_FOUND；409 FOLDER_NOT_ACTIVE / SOURCE_NOT_ACTIVE / IDEMPOTENCY_CONFLICT；其余沿本域共同约定。

副作用：单事务创建独立个人库文件、持有及幂等回执，不新增生成历史，不读取或重传 COS 原件。

输入：`{requestId,targetFolderId?,sources}`。每项仅支持以下两类来源，禁止仅凭资产归属或旧签名冒充保存授权：

- `{kind:"generation_history",historyId}`：本人当前活动历史。
- `{kind:"business_reference"|"project_upload",assetId,context:{type:"canvas"|"drama_project",id},positionId}`：两种来源都要求本人已创建的作品（含归档）中确切正式位置持有该资产，任务临时位置和复制预占无效，positionId 为 1..255 字符的完整 Unicode 字符串。U+0000 在 HTTP 边界返回 400 BODY_INVALID，其他原已允许的控制字符不受此限制。上下文 ID 本身不授予权限；必须匹配持久 holder_type、holder_id、assetId 和 owner。

单次 1..200 项；重复 historyId 或同一上下文+位置返回 400，不能以更换来源标签规避重复。目标目录省略/null 为根，目标不存在/非本人为 404，已回收为 409，不暗改根目录。

成功：200 `{items:[{libraryItemId,folderId,name,assetId,mediaType,revision}]}`，按请求顺序返回。每次明确新请求创建全新逻辑副本；同 requestId 重试回放。保存已生成或已上传业务媒体不受个人库本地上传 20 MiB、5 后缀限制，不下载/重传原件、不新建生成历史；持有及幂等响应同事务提交。任一业务来源无权时整批返回 404 SOURCE_NOT_FOUND，不新增条目、持有或成功回执。

## GET /api/v1/personal-library/search

身份：当前登录用户，仅本人活动个人库文件。

错误：400 QUERY_INVALID；鉴权与基础设施错误沿本域共同约定。

副作用：只读一致性快照，不新建持有、访问 COS 或执行外部请求。

输入：仅 `q`（必填，1..255 字符）、`cursor`、`limit`（1..100，默认 20）。`q` 按忽略大小写的字面子串匹配，`%`、`_`、反斜杠不解释成模式通配符。未知/重复参数或跨账号/查询复用游标返回 400 QUERY_INVALID。`q` 或游标名称包含 U+0000 时同样在 HTTP 边界返回 400 QUERY_INVALID，不限制原已允许的其他控制字符。

成功：200，结构同 nodes，但仅含文件节点，folderId=null、displayDepth=1；每项 `path` 返回其完整所属目录。全库搜索本人活动文件名，不受浏览目录限制；排除文件夹名、历史、回收站、未主动保存的项目文件、认证素材和他人数据。按 `name COLLATE "C",id` 升序分页，使用 libraryItemId 定位，不按同名文件或 URL 猜测。PG 18.6 使用活动文件名 `pg_trgm` GIN 索引；短或低选择性词仍保持正确子串语义，不承诺所有查询计划必走索引。

从本人活动个人库或历史获得的合法 `assetId` 可直接复用[认证素材登记](materials.md#post-apiv1materialsgroupsidmaterials)建立独立素材关联；认证流程仍执行本域格式、大小和归属核验，不新增生成历史。删除来源逻辑对象与删除认证素材互不连带。

## GET /api/v1/personal-library/upload-policy

身份：当前登录用户，沿用个人库 Origin 规则。

输入：无查询参数。

成功：200 `{maxBytes:20971520,items:[{contentType,extensions,mediaType,previewMode}]}`。扩展名含点，例如 `[".jpg",".jpeg"]`。预览方式为 `thumbnail`、`direct-image`、`placeholder`、`video-derivative` 或 `audio-inline`，详见[格式注册表](../../src/assets/media-formats.ts)。

有效集合由 JPEG、PNG、WebP、MP4、MOV、MP3、WAV 和当前启用的平台路由声明的输入格式取并集。每次创建上传时重新读取，策略缩小不影响已签发上传的完成、已保存原件的预览、下载或删除。未配置供应商时仅返回基础七种格式。

错误：供应商读取故障返回 503 `ASSET_UNAVAILABLE`，其他沿用共同约定。

副作用：无。

## POST /api/v1/personal-library/uploads

身份：当前登录用户；允许的精确 Origin、JSON 正文，无查询参数。

输入：仅 `{targetFolderId?,files}`；目录省略/null 为虚拟根。`files` 为 1..20 项，每项仅 `{filename,contentType,size}`，不接受客户端临时键、对象键或 URL。名称遵守个人库命名规则并限制 UTF-8 不超过 255 字节；扩展名忽略大小写，须与当前[上传策略](#get-apiv1personal-libraryupload-policy)中的格式配对。标准 `contentType` 必填且严格匹配，不接受大小写变体、参数或别名。`size` 为 `1..20,971,520` 整数字节，恰好 20 MiB 允许，0 或超出 1 字节拒绝。本限制仅用于个人库本地上传，不改变通用 1 GiB、对话视觉 10 MiB、认证素材或主动保存既有大媒体的限制。

成功：201 `{items:[{assetId,uploadUrl,expiresIn:300,uploadHeaders}]}`，与输入数组逐项同序。客户端直接 PUT 到私有 COS 不可覆盖最终键 `mio/raw/<assetId>/<attemptId>`，所有文件类型均必须原样发送签名响应的 `uploadHeaders:{"x-cos-acl":"private","x-cos-forbid-overwrite":"true"}`。应用后端不接收或转发文件字节。签名过期需新建上传，不支持断点续传或客户端自定对象键。

错误：400 BODY_INVALID（包含不支持的后缀、缺失/不匹配 MIME、大小或单批数量越界、额外字段）；404 FOLDER_NOT_FOUND（不存在/非本人）；409 FOLDER_NOT_ACTIVE（本人目录已回收）；其余沿共同约定。

副作用：同一媒体库事务复核目标活动目录，建立 `mio_assets` 待上传记录（`staging_key` 存最终键）和以 `assetId` 一对一关联的薄绑定。绑定只存归属、目标目录、取消/完成终态与首次 `libraryItemId`，不冗余字节/MIME/对象键元数据，不创建生成历史、文件条目或持有。

## POST /api/v1/personal-library/uploads/{id}/complete

身份：绑定所有者；允许 Origin 和 JSON，无查询参数。

输入：服务端生成的 assetId，正文 `{}`。

成功：200 `{status:"completed",item:{libraryItemId,folderId,name,assetId,mediaType,revision}}`。已完成重放返回同一逻辑文件的当前视图，不重复写库、建文件或建历史。

错误：404 ASSET_NOT_FOUND；409 ASSET_CANCELLED / ASSET_EXPIRED / ASSET_UPLOAD_NOT_FOUND / ASSET_SIZE_MISMATCH / ASSET_SOURCE_CHANGED；目标目录已回收为 409 FOLDER_NOT_ACTIVE，绝不暗改根目录；其余沿共同约定。

副作用：采用两段式无长锁确认：先做短只读预检，再在数据库事务和账号锁之外执行单次 COS `HEAD` 核验对象存在、真实长度与声明长度一致（`1..20,971,520`）且 ETag 合法；声明 MIME 为 `image/png`、`image/jpeg` 或 `image/webp` 时，再按该 ETag 读取最多 12 字节文件头并核对其与 MIME 一致。不执行 `readImage`/`sharp` 解码、`ensureAudioPrivate` 或 `copy` 桶内复制，也不预写 `mio_asset_gc_objects` 孤儿定位；随后进入短 PG 事务，在账号计量锁与上传绑定行锁下与取消互斥并复核目标活动目录，原子提交 `state='ready'`、`raw_key=staging_key`、`source_etag`、`staging_deleted_at=now()`、首次个人库文件（`width/height` 为 null）、`personal_item` 持有及视频 `poster` 与 `ordinary` 派生意图（计算启用时，提交后立即唤醒后台派生调度器），交接引导持有且不新增生成历史。原件提交后，图片按上述预览规则读取和写入缩略图。衍生排队或失败均不撤销原件 ready 或下载。

## DELETE /api/v1/personal-library/uploads/{id}

身份：绑定所有者；要求允许的精确 Origin，无查询参数、无正文，无需 JSON Content-Type。

输入：路径 assetId；不接收客户端临时键或 libraryItemId。

成功：200 `{status:"cancelled",assetId}`；若完成已经获胜，则返回正式 `{status:"completed",item}`，绝不删除已完成文件冒充取消。重复取消返回相同取消事实。

错误：404 ASSET_NOT_FOUND；400 BODY_INVALID / QUERY_INVALID；其余沿共同约定。已取消后调用 complete 为 409 ASSET_CANCELLED。

副作用：与 complete 在绑定行锁下互斥，只有一个终态获胜。未完成对象标记取消/expired，保留原 24 小时未完成对象清理期限，避免仍有效的 300 秒 PUT 在过早清理后重建泄漏对象；失败与过期同样沿既有未完成对象清理。取消、失败、过期均不创建个人库文件、生成历史或回收批次。刷新后的客户端未完成队列不由后端恢复；前端队列切目录/刷新行为须在外部前端联合验收。

## POST /api/v1/downloads/resolve

身份：当前登录用户。

输入：允许 Origin 的 JSON `{source}`，无查询参数。`source` 使用以下稳定身份。ID 均为小写 UUID v4，`positionId` 为已保存的业务位置标识，长度为 1 至 255。

- `{kind:"generation_history",historyId}` 选取本人的活动历史。
- `{kind:"item",libraryItemId}` 选取本人的活动个人库文件。
- `{kind:"business_reference",assetId,context:{type:"canvas"|"drama_project",id},positionId}` 选取该作品中本人已保存的确切媒体位置。作品归档和来源历史回收后仍可按现存位置访问。清单和单文件解析均验证作品确实已创建且属于当前账号，完整位置与资产必须匹配。任务临时位置和复制预占均返回 404 ASSET_NOT_FOUND。

成功：200 `{source,assetId,name,contentType,size,downloadUrl,expiresAt}`。`name` 使用逻辑名称及对应已登记媒体类型的扩展名，`size` 为原件字节数，`expiresAt` 为 UTC 秒级签名截止时间。临时 COS 凭据可提前失效。签名以 attachment 方式授权浏览器直连私有 COS GET，默认有效 5 分钟。续签时重新提交同一 `source`，并重新核对归属、状态和保存位置。

错误：无权、缺失、已彻底删除或已认领清理的资产返回 404。本人历史或文件已在回收站时返回 409。

副作用：签名只读，无资产持有变更或文件内容读取。

## POST /api/v1/downloads/manifest

身份：当前登录用户。

输入：`{items}` 或 `{dramaProjectId}`，Origin 和 JSON 规则同下载解析，正文上限 256 KiB。`items` 为 1 至 200 个不同逻辑身份，可混合单文件 `source` 和 `{kind:"folder",folderId}`。`dramaProjectId` 取本人项目总览中的媒体封面、主体当前定稿、当前分镜定稿图和视频、当前分镜配音与成功成片。每个位置均需具有本人有效持有。

成功：200 `{directories,files,expiresAt}`。`directories` 为 `{folderId,path}` 数组，包含空目录。`files` 在单文件解析字段上附加包内 `path`、`sha256` 及 `crc64`。摘要来自 COS `HEAD`，字段缺失时相应值为 `null`。CRC64 以十进制字符串表达。服务端按原件去重并有界并发核验元数据。单次 HEAD 等待最多 4 秒，整次元数据核验最多 10 秒。下载以逻辑身份输出不同副本。新签名在元数据全部核验后产生，清单级 `expiresAt` 为最早的文件签名截止。`files[].source` 可单独续签。

目录递归展开，父子同选保留一次，展开上限 500 包含目录及文件。路径使用 UTF-8 相对路径和 `/`，总长不超过 240 字节。同级名称冲突按稳定逻辑身份编号，规范化处理穿越、非法字符与超长名称。源名称和目录位置保持原样。

错误：重复选择或超过请求上限返回 400。无权、缺失或彻底删除返回 404。本人回收条目、展开超限及原件大小不一致返回 409。元数据服务故障或超时返回 503。任一项失败时整次请求失败。

副作用：应用只返回 JSON 清单和签名。浏览器从 COS 读取并流式组装本地 ZIP。

## GET /api/v1/recycle-bin

身份：当前登录用户。

输入：`limit=1..100`，默认 20。`cursor` 可省略，仅用于本人连续翻页。

成功：200 `{items,nextCursor}`。按 `deletedAt` 和 `recycleBatchId` 降序排列开放批次。条目为 `{recycleBatchId,kind,rootId,name,snapshot,deletedAt,expiresAt,remainingDays}`。`kind` 为 `history`、`library_item` 或 `folder`。`snapshot` 保留删除时的原路径或历史来源。文件夹只显示一条顶层批次。到期时间为删除时刻加 30 天，剩余天数向上取整，已到期开放批次显示 0。末页 `nextCursor=null`。

仅 `kind=history` 在条目顶层增加 `{assetId,mediaType,completedAt,displayPrompt,transcript,available,preview}`，保留 `snapshot.displayName` 和 `snapshot.source`。按当页批次的冻结成员和对应回收中历史读取原输出，已有批次无需回填。无真实完成时间时返回 null，不使用删除时间。不从来源快照的参考素材推断输出。个人库文件和文件夹条目保持原状。

仅本人开放且未过期的历史批次可取得内联预览 `{originalUrl,thumbnailUrl,posterUrl,previewVideoUrl,width,height,durationSeconds,transcript,expiresIn:600}`，签名和衍生项空值沿用生成历史规则。批次已到期、输出关联缺失、原件未就绪或已被 GC 认领时返回 `available=false,preview=null`。恢复或彻底删除后旧批次不再列出。地址仅随响应签发，不落库，已签地址按原有效期失效。回收批次不签发下载地址，不赋予普通选材、重签或下载权限。

错误：不可用游标或未知查询参数返回 400。

副作用：只读。后台启动时及此后每小时启动一轮，按每页最多 200 个开放批次推进本轮到期集合。忙碌或失败的账号留到后续轮次，其他账号继续清理，锁序与交互操作一致。

## POST /api/v1/recycle-bin/restores

身份：当前登录用户，须提供允许的 Origin。

输入：JSON `{requestId,batchIds}`。`requestId` 为小写 UUID v4，`batchIds` 为 1 至 200 个不同的小写 UUID v4。输入顺序属于幂等请求内容。

成功：200 `{items:[{recycleBatchId,kind,actualParentId,actualPath,actualName,renamed,fallbackToRoot}]}`，按输入顺序返回。同请求 ID 和同输入重放原响应。历史恢复原记录和完成时间。个人库从冻结批次恢复，`actualPath` 是从我的资产根到实际父目录的面包屑，文件名另见 `actualName`。历史的 `actualPath` 为空数组。原父目录失效或当前位置无法容纳完整子树时落在根目录。文件夹同名按“副本”“副本 2”等编号，文件可同名。批量恢复在账号写锁下为同一父目录安排名称，先恢复同批中依赖的父目录，再按该处理顺序为同级冲突分配名称。

错误：缺失或他人批次返回 404 `RECYCLE_BATCH_NOT_FOUND`。已到期返回 409 `RECYCLE_BATCH_EXPIRED`，已终结返回 409 `RECYCLE_BATCH_NOT_OPEN`。同请求 ID 异参返回 409 `IDEMPOTENCY_CONFLICT`。重复 ID 返回 400 `BODY_INVALID`。

副作用：原子恢复本人选中批次并重新建立相应活动持有。较早独立回收的子项仅在其所属批次也被明确选中时恢复。

## POST /api/v1/recycle-bin/purges

身份：当前登录用户，须提供允许的 Origin。

输入：JSON `{requestId,batchIds}`，ID 与幂等规则同恢复接口。

成功：200 `{purgedBatchCount}`，同请求 ID 和同输入重放原响应。

错误：缺失或他人批次返回 404，已终结及幂等异参返回 409，重复 ID 或格式错误返回 400。

副作用：单事务彻底删除指定批次的逻辑条目，释放该批次的冻结持有。历史原位保留 `purged` 防重放记录。其他活动副本和业务持有继续有效，接口无需 COS 调用。

## POST /api/v1/recycle-bin/empty

身份：当前登录用户，须提供允许的 Origin。

输入：JSON `{requestId}`，小写 UUID v4。

成功：200 `{purgedBatchCount}`。同请求 ID 重放原计数。

错误：无效请求 ID 或额外字段返回 400。

副作用：单事务永久清理当前语句快照中该账号的全部开放批次。随后发生的新删除保留在回收站。清空只更新数据库。

普通媒体清扫的候选须释放全部有效持有。实删配置开启后，已认领原件的绑定与新读取统一返回 404 `ASSET_NOT_FOUND`。任务完成态回执保留原任务状态和结果 ID。已清扫的结果无法取签，依赖已清扫冻结输入的新重试返回 404 `ASSET_NOT_FOUND`。正式对象的实际确认和权限见 [COS 清扫契约](../integrations/cos.md#已解除全部持有的登记媒体)。
