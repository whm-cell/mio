# 腾讯云 COS 使用契约

## 适用范围与接入事实

用户资产和计算结果使用项目独立私有桶，服务端通过固定的 `cos-nodejs-sdk-v5 3.0.0` 接入；A 的源码入口为 [COS 适配器](../../src/integrations/cos.ts)，消费者为[素材登记](../apis/materials.md)、[用户资产](../apis/assets.md)与[计算任务](../apis/compute.md)。此能力不启用公开桶，也不复用旧项目的桶或 Root 凭据。实际桶、最小权限、CORS 和真云行为须在目标环境单独验证。腾讯云对 2024 年 1 月 1 日后创建的桶限制默认域名浏览器预览，可能强制返回 `x-cos-force-download: true` 和 `Content-Disposition: attachment`；签入 `response-content-disposition=inline` 不等于实际支持预览。需要预览的部署须按[官方域名限制](https://cloud.tencent.com/document/product/436/96243)准备支持 HTTPS、私有签名与精确 Origin CORS 的自定义域名并独立验收，不得改用公开桶、后端代理字节或把 attachment 观察算作 inline 通过。

## 必须遵守的约束

- A 的服务端配置为 `MIO_ASSETS_DATABASE_URL`、`MIO_COS_BUCKET`、`MIO_COS_REGION`、`MIO_COS_SECRET_ID` 和 `MIO_COS_SECRET_KEY`。全部未配置时不注册资产入口，部分配置或缺认证时启动失败。凭据仅从受控环境注入，URL 日志与报告只记录脱敏信息。仓库本地 `dev/test` 的 A/B 使用所选私有环境文件中的一套受限 COS 凭据，对应两项服务实际所需的权限并集。独立部署各自注入符合分工的最小权限身份。对象访问范围随部署和实际读写路径验收。
- 服务使用非 Root 凭据。长期受限 `SecretId/SecretKey` 可直接使用。采用临时凭据的环境额外注入 `MIO_COS_SESSION_TOKEN` 并核对其有效期。本地 A/B 使用同一会话令牌。W1/W2 文本流程无需 COS 会话。
- PUT 使用 5 分钟签名和服务端在申请阶段直接生成的不可变最终对象键 `mio/raw/<assetId>/<attemptId>`（存入 `mio_assets.staging_key`）；所有文件类型均签入声明长度、`Host`、`x-cos-acl: private` 与 `x-cos-forbid-overwrite: true`（调用方通过响应 `uploadHeaders` 原样发送），部署桶须保持未启用版本控制以使禁止覆盖头生效。完成确认在数据库事务外执行单次 `HEAD` 核验对象存在、实际大小等于声明长度且 ETag 合法，不再执行整文件读、前缀读、ACL 补写或 `staging → raw` 桶内复制。浏览器需对应精准 Origin 的 COS CORS（允许 `PUT` 及上述签发请求头）；禁止通配公开权限。签名和请求映射以官方 SDK 和真实 COS 验证为准。
- 完成确认在事务外 `HEAD` 通过后，于短 PG 事务内冻结 `source_etag`、登记 `state='ready'`、`raw_key=staging_key` 并标记 `staging_deleted_at=now()`。通用上传沿用抢占租约，过期抢占可重试，旧执行者不能更改获胜登记；ETag 是 COS 条件标识，不是防碰撞内容证明。未完成或取消的直传对象不再执行桶内复制，也不产生复制孤儿。
- 未完成上传在 24 小时后过期；服务启动及之后每分钟扫描最多 100 条属于本服务、已过期且不在有效抢占内的待清理记录，逐项删除未完成直传键（`state<>'ready'` 且 `raw_key IS NULL` 的 `mio/raw/<assetId>/<attemptId>`）、历史遗留独立 `mio/staging/<assetId>`（`staging_key<>raw_key`）及注销加速清理的视频暂存键。绝不选择或删除 `state='ready'` 且 `staging_key=raw_key` 的正式对象；离线、积压、失败和活跃抢占会延迟清理，失败稍后重试；不扫描桶、不删除未知对象、已登记正式 raw 或成品。
- 下载只对本人已登记资产签发 attachment URL，默认 300 秒。仅[创作日志原件下载](../apis/notifications.md#get-apiv1notificationsiddownloads)在校验本人日志保留窗口、活动历史和原件可用性后签发 86400 秒（24 小时）链接。签名 URL 不持久化，下载字节不经 A。部署启用短期 `MIO_COS_SESSION_TOKEN` 时，令牌提前到期会截断链接的实际有效期。`q-sign-time` 的结束时间只表示签名截止时间。需要完整 24 小时窗口的部署应核实使用长期受限子账号凭据。
- inline 预览与播放签名（原件预览、封面、静态头像、音频播放与 HLS 分片）统一签入 `response-cache-control=private, max-age=600` 以启用浏览器私有缓存。签名使用相同的 Host、对象键与响应参数，从当前 Unix 秒向下取整至 600 秒边界，有效窗为 1200 秒。PUT 保留独立 300 秒短签。桶权限、接口和网络规则不能将临时 URL 或对象键当作用户身份。
- 图片缩略图使用 `mio/thumbnails/<assetId>.webp`、private ACL 和禁止覆盖的 PUT，核对长度、类型、SHA-256 和 ETag。符合规格的直传图片和媒体处理产出的内容图片在首次 ready 后按 ETag 条件读取，生成图直接使用物化字节。内部派生文件不触发缩略图处理。写入前按精确键预留延迟 GC，登记时转为持有，丢失回执或登记回滚仍可回收。资产清扫及注销一并收回副本。规格与回退见[资产预览](../apis/assets.md#get-apiv1asset-history)。
- 对话视觉输入和检查经资产服务只读本人 ready 的 original/derived 图片，按完整登记键 HEAD，再以 raw ETag 的 `If-Match` 有界流读取并核对实际长度和 SHA-256；每次重读重新核对归属、状态和键。raw ETag 与 staging 复制源 ETag 各自取值，不能互换。读取取消、大小超限时销毁 SDK 流；非 2xx 与长度不符不能作为成功正文。内存预览不修改 COS 原件，不向 DSH 日志写入字节、签名 URL 或对象键。
- 图片素材登记使用相同条件流读取机制，独立上限为 20 MiB。按本人 ready 的 immutable raw 或受控 derived 键冻结实际 ETag、长度及 SHA-256。视觉输入仍为 10 MiB。
- MP4 和 MOV 素材登记的独立上限为 50 MiB。HEAD 核对本人 ready 原件的长度及 ETag，随后用该 ETag 发送 `If-Match` 和 `Range` 读取不超过 1024 字节。适配器验证 206、内容范围和实际读取长度。服务只读取此范围以核验容器签名。
- 图片与视频素材签名前再次核对 HEAD 的 ETag 和长度。供应商专用 `materialUrl` 为固定键签发 600 秒 GET，无 attachment，继续经 `encodeUrlToken` 编码临时 token。URL 不持久保存，存储桶维持私有。STS 环境须核对临时凭据的剩余寿命。失败及本地或远端素材删除均保留 COS 原件。
- 任务受理前 A HEAD 本人输入资产并冻结实际对象键与 ETag（视频转码仅限本人 `raw` 原件，图片参考图/编辑允许本人 `raw` 原件或已落库图片 `derived` 键 `mio/derived/<jobId>/images/<index>-<fileId>.<format>`）。收到成功结果后，图片输出凭带 `Content-MD5` 与 `x-cos-forbid-overwrite: true` 的 `putImage` 返回 `200 + ETag` 即确认落桶（仅恢复既有 `attemptedKeys` 对账时按需 `HEAD`）；B 重媒体结果由 A 仅 HEAD 当前 attempt 的 derived 键核对长度、ETag 和 SHA-256 元数据，再在 PG 同时登记 owner 结果资产和终态。A 条件读取冻结图片输入、禁止覆盖地写图片 derived。B 条件读取冻结重媒体输入、禁止覆盖地写重媒体 derived，并按[计算协议](../tasks/compute-service/protocol.md)恢复未知上传。A/B 对原件和成品的授权限于读取、写入和校验。HEAD 核验对象元数据，完整内容校验按协议读取字节。
- [通用媒体任务](../apis/compute.md#通用媒体处理)受理时冻结真实 raw 对象 ETag 和长度，B 使用条件 GET 并流式校验实际字节数。B 对每个产物及最后上传的内部 manifest 都显式指定 `private` ACL、`x-cos-forbid-overwrite: true`、`Content-MD5` 和 `x-cos-meta-sha256`。部署前确认目标桶从未启用版本控制，且身份能取得可信的 HEAD 404。PUT 返回 200 和有效 ETag 后，用一次 HEAD 核对长度、SHA-256 元数据和该 ETag。A 读取不超过 2 MiB 的 manifest 并验正文 SHA-256，只对当前 attempt 前缀内的产物以有界并发（并发上限 8）执行 HEAD 核对长度、ETag 和 SHA-256 元数据，再原子登记本人结果。
- 通用媒体出现 `UPLOAD_UNKNOWN` 时，B 等待本进程同键在途 PUT 结束，逐个 HEAD 原键。对象存在或补传遇 409 时，按 HEAD 的 ETag 条件 GET，全量核验长度与 SHA-256。只有 HEAD 返回 404、任务未取消、没有明确拒绝的上传且本地文件长度与 SHA-256 匹配时，才以重算的 MD5 沿原键禁止覆盖地补传。已取消或已有 `rejected` 时不补传，整批核清后将缺失意图与 `cancelled` 或 `failed(EXECUTION_FAILED)` 一并结算，取消优先。网络错误、超时或 5xx 不证明对象缺失。B 启动时对账，之后每 60 秒维护，按[通用媒体协议](../tasks/compute-service/protocol.md#通用媒体处理与-worker-观测协议)在进程内退避，最多自动恢复五轮。
- A 的异步 URL 图片结果（具备持久 `upstream_task_id`）在受控公网 HTTPS 连接内流式读入有界内存缓冲（单张上限 128 MiB），单遍计算 SHA-256 并校验文件魔数与 `sharp().metadata()` 宽高后，直接以 `Content-MD5`、`x-cos-meta-sha256` 与 `x-cos-forbid-overwrite: true` 执行私有 `putImage` 写入 COS 并于 PG 单事务登记资产，不落本地 `receipt.json`；下载或上传瞬时中断时在原上游任务预算内重查剩余未登记索引，不重复生成。同步图片（无 `upstream_task_id`）保留精简本地暂存与检查点以便 COS 故障时恢复物化（不再在受理时写删探针文件，也不设全局 `storageFailed` 锁服毒丸）。图片正常写入路径以 `putImage` 携带 `Content-MD5` 且返回合法 `ETag` 即确认上传成功，不再于每次成功 PUT 后追加公网 `COS HEAD` 往返，也不在 `cos.ts:putObject` 内重复重算 SHA-256；仅在恢复历史已记录 `attemptedKeys` 或 `checkpoint.outputs` 对账时按原键执行 `HEAD`（ETag 用作关联标识，不当作 MD5）。B 的视频转码未知上传恢复仍按协议 GET 并流式校验完整内容。
- [A 的云视频输出](../apis/compute.md#post-apiv1computevideos)以 Content-MD5 和 SHA-256 元数据执行一次私有 staging PUT。B 以条件 GET 检测并确认源 ETag。A 保存真实探测的 ETag，凭该条件在桶内复制到同一输出的 raw 键，显式指定 private ACL、禁覆盖、`video/mp4` 和原 SHA-256 元数据。新上传及新复制以 HTTP 200 和有效 ETag 确认。键冲突或恢复时用 HEAD 核对相关对象的长度、MIME、摘要及已知 ETag。视频复制使用 SDK 的零长度流请求发送一次。网络错误、中断或回执不完整时，恢复先 HEAD 对账原目标。已有旧收据继续沿原探测身份恢复。源预条件失败时保留检查点。A 的复制需要源读和目标写权限；部署核对所用桶从未启用版本控制，以使 COS 的禁覆盖头生效。[腾讯云条件复制契约](https://cloud.tencent.com/document/product/436/10881)。
- 资产服务关闭时停止受理新操作和启动新的清理删除。正常对象调用在本地等待最多 180 秒，关闭时最多再等待 5 秒后发出停止信号，收敛操作并关闭 PG 池。带信号的复制和删除各发一次 SDK 请求，取消会终止客户端连接，包括请求体已结束且正在等待回执时。连接关闭后，云端结果仍须对账。浏览器上传通过事务外单次 `HEAD` 与租约/行锁确认登记，不再执行桶内复制；清理作用于已过期未完成直传对象（`state<>'ready'` 且 `raw_key IS NULL`）及历史遗留独立 staging，失败由后续扫描处理。
- A 的资产、媒体、计算和生成调用共用插件初始化的 COS 适配器，各任务持有自己的停止信号和数据库池。`head(key, signal)` 在取消时结束调用方等待并解除监听，忽略 SDK 晚到的结果。接收对象适配器的服务也对只实现 `head(key)` 的旧实现按同一信号结束等待。单路计算的 HEAD 仍使用 180 秒预算和停机宽限，媒体、图片和视频沿各自的受理与执行预算。已发出的条件复制结束后按原目标键对账，停机后的新上传、签名与结果登记受各调用方信号约束。

### 个人库 20 MiB 直传确认

个人库申请在单次事务中复核目标活动目录并签发服务端直传最终键 `mio/raw/<assetId>/<attemptId>` 和精确长度，支持五后缀、严格 MIME 与 `1..20,971,520` 字节；所有文件类型均绑定 `x-cos-acl: private` 与 `x-cos-forbid-overwrite: true`（响应返回 `uploadHeaders`）；通用资产上限仍为 1 GiB。

确认采用两段式无长锁流程：先做短只读预检（不持账号锁或行锁），再于数据库事务外执行单次 `HEAD` 核对对象存在、真实长度与声明长度一致且 ETag 合法——不执行 `readImage`/`sharp` 解码、`readPrefix` 魔数读取、`ensureAudioPrivate` 或 `copy` 桶内复制，也不预写 `mio_asset_gc_objects` 孤儿定位；随后进入短 PG 写入事务，在账号计量锁与上传绑定行锁下与取消互斥并复核目标活动目录，原子提交 `state='ready'`、`raw_key=staging_key`、`source_etag`、`staging_deleted_at=now()`、首次个人库文件（`width/height` 为 null）、`personal_item` 持有（交接引导持有）及视频 `poster` 和 `ordinary` 派生意图（提交后立即唤醒异步派生调度器）；符合规格的图片在事务提交后另行读取一次生成缩略图，衍生失败不影响原件下载。取消保留原 24 小时未完成对象清理期限，避免仍有效的五分钟 PUT 重建；取消/失败/过期不进入资产回收站。公共 HTTP 与状态码见[个人上传契约](../apis/assets.md#post-apiv1personal-libraryuploads)。

### 私有 HLS 读取

Worker 把预览、封面、主/子清单、分片及内部 manifest 按明确的 private ACL 写入绑定当前任务与 attempt 的对象键。A 每次请求均经数据库核验已登记的当前 attempt、本人身份与未进入 GC 认领态；主清单请求读取并校验 `master.m3u8` 后重写变体路径，子清单请求直接凭已登记播放包元数据校验子清单身份（不再重复从 COS 下载 `master.m3u8`），并对已校验的不可变清单行维护按对象键、ETag、SHA-256 与长度索引的有界进程内 LRU 缓存（仍每次执行数据库归属与 GC 检查）。对同一播放包逐个经验证的 MPEG-TS 对象签发 HTTPS inline GET，请求响应类型为 `video/mp2t` 且携带 `response-cache-control=private, max-age=600`。分片和音频按上述内联时间窗签名，长片续签见[播放契约](../apis/compute.md#私有-hls)。A 不持久化签名，也不代理分片字节。部署须让 COS CORS 接受实际播放器的精确 Origin 和分片 GET。

### 音频对象的私有访问

配音成品、复刻原件和试听按对象指定 private ACL。所有浏览器直传 PUT（含音频原件）均在申请阶段直传不可覆盖的 `mio/raw/<assetId>/<attemptId>` 并绑定 `content-length`、`host`、`x-cos-acl: private` 与 `x-cos-forbid-overwrite: true`，客户端原样发送签发响应的 `uploadHeaders`。COS CORS 须允许准确的客户端 Origin、PUT 及签发的请求头。完成上传时在事务外执行单次 `HEAD` 核验长度和 ETag，在短事务内登记 `raw_key=staging_key`，不再重复 `ensureAudioPrivate` 或桶内复制。

跨库恢复和试听导入只在本人归属、确定的对象键、期望 ETag、大小及可用内容摘要一致时重用对象，并为已确认的同一对象补齐 ACL。ACL 已为 private 时只读取验证。发起已授权的复刻前，对已完整解码并按冻结 ETag 核对实际字节的本人样本明确私有 ACL。旧上传复制可以缺少 SHA-256 元数据，此时以已独立核实的内容摘要和冻结 ETag 关联同一对象。普通读取沿既有访问契约，权限收窄限定在受理使用或恢复的确切对象。部署核对实际匿名读取被拒绝且本人短期签名可读取。详情见[资产 HTTP](../apis/assets.md)和[语音 HTTP](../apis/audio.md)。

## 验证入口与变更影响

`tests/assets/assets.test.ts` 使用隔离真实 PostgreSQL、实际插件 HTTP 和受控对象存储替身。`tests/assets/assets-cos.test.ts` 核对 SDK 签名及调用参数，并用本地 HTTP 对端观察复制及删除请求的连接关闭和发送次数。本机隔离测试桶已做小对象 SDK 签名、条件复制、下载和 A/B 分离身份权限正反例；还经真实插件登录入口和 Chrome 以指定 Origin 直传、登记并下载，并确认另一 Origin 的预检被拒。真实 A/B 本机链路与断线恢复也有开发探针。以上均只适用于所测小样本、测试桶和实际候选，不证明生产权限、生产负载或人类接受；已登记测试原件与成品按清单保留。

## 账号注销与共享精确键 GC

正式 ready 对象及已校验迟到输出统一进入媒体域 mio_asset_gc_objects／mio_asset_gc_requests。物理键 journal 保存领取租约、失败／下次尝试和删除确认；每个请求保存对应注销 owner 的收敛／保留回执。头像生成、raw 复制和音频输出先登记确切待写键；图片／视频沿原持久恢复回执保存定位。删除前在同库核对全部合法持有，删除期间禁止新绑定该键；等待 COS 时释放数据库，成功 DELETE 后 HEAD 404 才确认。相同 attempt 的迟到重传重新开启该键清理，不发布作品、消息或重提生成。独立合法持有者仍在时，按精确对象键记录 retained 依据和持有数量。画布克隆的已保存授权由活动接收账户独立持有，分享者注销后仅保留原件及重签、回收需要的媒体记录。最后授权释放后由普通媒体清扫复用已登记的精确键认领并删除，确认缺失后移除该媒体记录。未知、越界或错误 manifest 的键不交清理。注销前已入箱但未发布的输出同样核对；manifest 与全部成员键原子登记到同一共享 GC journal，再移除原入箱回执，摘要／ETag 回执支持删除后崩溃重试。所有正式对象和 HLS 成员只经此共享管线，不新增注销专属 COS 扫描删除器。

`MIO_ASSETS_GC_DELETE_ENABLED` 默认 false，用于启用账号注销精确键物理清理。代表性数据和实际权限须在部署现场验证。未完成直传暂存（`raw_key IS NULL` 的 `mio/raw/<assetId>/<attemptId>` 及历史 `mio/staging`）继续由现有 assets cleaner 负责，注销只加速到期，保留定位到原 5 分钟 PUT 窗口后的最终确认；已完成直传的正式对象（`raw_key IS NOT NULL`）直接进入共享精确键 GC。COS 读写在途由适配器按键跟踪，尚未收束的写入不得记物理删除完成。

私有 mio/audit/account-deletions/ 独立保存最小 {userId,finalizedAt}，禁止覆盖且重复归档须验证一致正文、摘要和 private ACL。A 需要该前缀 PUT/HEAD/GET/LIST；恢复工具只从此外部事实源分页读取。备份、前缀生命周期与审计归档不得随 PG 快照回滚或被普通资产 GC 覆盖。运维流程见[认证规则](../auth.md#独立监控与灾备恢复)。

### 逻辑下载与浏览器流式打包

历史、个人库和有效作品引用经资产库鉴权后签发 300 秒 attachment GET。目录清单在所有位置和上限校验后，对每个不同原件有界发送 HEAD，使用已校验的长度和可用的对象摘要。SHA-256 与旧对象的摘要可用性以实际 HEAD 结果为准。COS 为支持的对象随 HEAD 返回 CRC64 十进制字符串，旧对象可缺失该值。[腾讯云 CRC64 校验](https://cloud.tencent.com/document/product/436/40334)

浏览器按清单直连私有桶读取原件。部署需允许受控前端精确 Origin 的 GET 和 HEAD CORS，并实际验证相同 Origin 可读取签名对象。页面以清单提供的稳定身份按需续签。接口见[下载清单](../apis/assets.md#post-apiv1downloadsmanifest)。

### 已解除全部持有的登记媒体

普通媒体清扫默认只扫描。发布方先核对七类持有和云端私有配置，还有开放回收批次、跨库引用、归档作品、跨账号画布授权和计算派生包。`MIO_ASSETS_MEDIA_GC_DELETE_ENABLED=true` 只用于通过干跑审阅的部署，须注入与签名身份不同的 `MIO_ASSETS_MEDIA_GC_COS_SECRET_ID` 和 `MIO_ASSETS_MEDIA_GC_COS_SECRET_KEY`。短期凭据另注入 `MIO_ASSETS_MEDIA_GC_COS_SESSION_TOKEN`。账号注销的启用条件沿现有配置。

清扫身份需要私有桶精确对象的 `HeadObject` 和 `DeleteObject` 权限。策略按实际服务控制的 `mio/raw`、`mio/derived`、`mio/media`、`mio/thumbnails` 对象资源收敛，浏览器签名身份、`mio/staging` 清理与独立审计前缀权限按现有约定管理。清扫只使用已登记并原子冻结的对象键。关联的 Worker 预览、封面、HLS 清单、分片与内部 manifest 使用同一精确键 journal。波形、探测等已成功且无登记媒体输出的任务，从当前 attempt 的成功入箱回执取得确切 manifest 键，随最后一个输入回收。部署需验证受限身份可对目标对象核实权威 `404`，并保留候选与干跑核对证据。每页扫描记录资产 ID、归属和候选、受保护、暂不可核对等结论。

同一媒体数据库事务锁定资产、核对持有和冻结对象，再记认领。COS I/O 在事务结束后按冻结键执行。超时、回执丢失或数据库中断均沿共享租约重试，直到有权 HEAD 证实对象不存在。账号注销和普通清扫在同一对象键仲裁。普通清扫的认领只由专用身份处理。若该开关关闭，已有认领及关联注销回执保留，恢复同一开关后按原键继续。生产启用前先用隔离可丢弃对象验证可读、认领后绑定 404、对象确认不存在以及超时恢复。

[MiniMax 官方音色](../apis/admin.md#get-apiv1adminvoice-library)的完整 MP3 与短样本仅存在项目私有 COS。数据库保存对象键、ETag、SHA-256、大小、时长与版本。2 至 5 秒的原件可同时承担两种用途。管理端按管理员会话、用户端按本人可用 `voiceRef` 读取完整音频，均由后端校验后返回。替换时提交元数据后按目录当前引用回收旧对象，回滚时只清理未绑定的新对象。个人漫剧资产仍按原有版本和持有规则管理。

上传暂存期只决定未完成上传对象（`raw_key IS NULL` 的直传键与历史 `mio/staging`）到期。按正式直传协议完成的原件，以及已生成等待个人资料采用的标准化头像，以精确原生引导持有保持可用。实际采用后按已保存位置及其释放判断能否回收。作品预留、失败任务和生成成品不获得这种原生身份。音频任务通过同一 providers 快照核对在途输出、已确认输入、试听和配音记录。手工试听导入中已登记的 `voice-preview.mp3` 在发布至 outbox 交接之间保留确切的引导持有，移交完成后由实际音色位置持有。最终失败的普通音频任务若无记录、音色或其他实际使用，可进入清扫。
