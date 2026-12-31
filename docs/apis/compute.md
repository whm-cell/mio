# 计算任务 HTTP 契约

[API 导航](index.md)；消息与恢复见[计算协议](../tasks/compute-service/protocol.md)。重媒体接口在认证、资产和计算配置启用时注册；图片接口由独立生成配置启用，不依赖 B 或 RabbitMQ。身份来自登录 Cookie，POST 要求允许的精确 Origin 和 JSON；GET 提供 Origin 时也须匹配。单路转码正文上限 8192 字节和 10 秒，拒绝额外字段，读取正文前完成单次会话鉴权。响应 no-store，错误为 `{error:{code,message,requestId}}`，不暴露内部对象键、存储凭据或数据库异常。鉴权后的图片、视频生成接口在有可公开的校验或拒绝原因时用 `message` 返回具体说明，否则 `message` 等于 `code`。

JobView 为 `{jobId,requestId,inputAssetId,status,attempt,resultAssetId,errorCode,createdAt,updatedAt}`；status 为 accepted、queued、running、succeeded 或 failed。`resultAssetId` 在成功前为 null，成功后可用本人[资产查询](assets.md)获取短期下载地址；errorCode 可为空，unknown 表示仍需对账而非终态。时长由 Worker 对实际媒体核验，最多 30 分钟。

账号注销后，A 凭媒体域持久关闭栅栏拒绝旧号受理与结果发布。A 保留旧 job／attempt／command 身份供离线 B 迟到回传对账；通过原协议严格校验确切 COS 输出、manifest 摘要及成员键后交共享精确键 GC，不写作品／日志、不重新向上游提交。B 不访问注销库，不新增 B 本地文件清理命令或 GC 回执；离线 B 不阻塞 24 小时在线清理完成。见[永久注销](../auth.md#永久注销与清理)。

注销清理图片恢复目录前，先将确切尝试键交共享 GC，再在原执行记录持久保存交接键。目录已删但任务元数据尚未删除时，重试沿该记录续接；没有交接记录且原检查点定位丢失时仍保持待处理，不把缺失当作清理成功。

通用媒体受理时在 `mio_media_jobs.automatic_derivative` 写入经服务端意图核实的自动派生标记。历史行保留 NULL，任务 ID 独立生成。请求号、重放身份和 HTTP 响应保持原契约。升级前用 `pnpm compute:migrate` 查看增量，在目标环境显式运行 `pnpm compute:migrate --apply`。四类任务输入的保留与释放见[资产计量](assets.md)。

## POST /api/v1/compute/jobs

身份：当前登录用户。

输入：`{requestId,assetId}`，两者均为小写 UUID v4；assetId 必须是本人已经登记的原始资产，不能指定对象键、URL、桶或其他用户。

成功：202 JobView；同一用户和 requestId 重试同一 assetId 返回 200 及原任务。服务核对真实 raw 对象长度与 ETag，事务性建立任务与待发布命令；受理不表示 Worker 已执行。

错误：400 BODY_INVALID/COMPUTE_INPUT_INVALID、401 UNAUTHORIZED、403 ORIGIN_DENIED/ORIGIN_REQUIRED、404 ASSET_NOT_FOUND、409 REQUEST_CONFLICT/ASSET_SIZE_MISMATCH、429 COMPUTE_QUOTA_EXCEEDED、503 COMPUTE_STORAGE_UNAVAILABLE/COMPUTE_UNAVAILABLE；正文读取还可能返回 408 或 413。

副作用：视频任务在 `accepted`、`queued`、`running` 时占用名额。准入事务与通用媒体任务共享锁，合计每用户最多 10 个、全局最多 500 个活动任务，图片配额和锁单独计算。幂等命中仍返回原任务，同键冲突仍返回 409。新受理时向持久 outbox 写入固定 profile 命令并立即唤醒有界批量排空发布至 `mio.compute.commands.v1`（`transcode.v1`），发布确认与业务成功分别记录。

## GET /api/v1/compute/jobs/{id}

身份：任务所有者。

输入：服务端生成的任务 UUID，无查询参数。

成功：200 JobView；只能读取本人的任务。

错误：401 UNAUTHORIZED、403 ORIGIN_DENIED、404 JOB_NOT_FOUND/NOT_FOUND、503 COMPUTE_UNAVAILABLE。

副作用：只读取任务状态；重复或晚到的消息不使任务终态回退。

## 本域共同约定

单路转码、通用媒体和视频生成的 JSON 写入接受大小写不敏感的 `application/json` 媒体类型，可携带 `charset` 等类型参数。读取正文前完成单次 Cookie 会话鉴权，并以该身份执行业务写入。

### 通用媒体处理

本组接口与单路转码共用认证、资产和计算开关及活动任务配额。所有请求以本人登录 Cookie 鉴权。POST 与 OPTIONS 要求允许的精确 Origin，POST 还须为 `application/json` 并在读取正文前完成单次会话鉴权。GET 提供 Origin 时也须匹配。只允许无查询参数的以下路径。

`requestId` 和资产 ID 为小写 UUID v4，`inputs` 为最多 64 个有序且不重复的 `{assetId}`。资产必须为本人已登记的 ready 原件或计算产物。受理核对真实对象长度，将真实 raw ETag、长度、对象键、操作及参数与 `profile: "standard-media"` 冻结在当前任务。请求和带内部快照的命令各限 256 KiB 且须为合法 UTF-8。两个大小检查均在任务和命令持久化前生效。每个输入和每个输出不超过 1 GiB。修改冻结请求须新建任务。

同一 owner 和 `requestId` 的相同操作及有序输入与参数返回原任务，参数对象字段顺序不影响比较。同键异参返回 409 `REQUEST_CONFLICT`。重试使用独立请求身份，重复请求返回同一任务，输入沿用原快照。计算的 `accepted`、`queued`、`running`、`reconciling`、`cancel_requested` 合计占用每人 10、全局 500 个活动任务，与单路转码共用。

MediaJobView 含 `jobId`、`requestId`、`operation`、`profile`、`inputs`、`parameters`、`status`、`attempt`、`stage`、`progress`、`errorCode`、`cancelRequested`、`data`、`outputs`、`createdAt`、`updatedAt`。进度为 0 至 1，阶段和错误码可为空。`outputs` 在成功前为空，成功后按 manifest 顺序返回 `{assetId,name,role,contentType,sizeBytes}`；可下载产物通过本人[资产查询](assets.md)取得短期下载地址，支持的音频 MIME 同时签发播放地址。内部 HLS 清单与分片通过[私有 HLS](#私有-hls)消费。状态与产物来自同一数据库快照。私有对象键、ETag 和内部 manifest 描述保留在服务端。manifest 正文按 SHA-256 验证，每个文件核对 HEAD 中的长度、ETag、SHA-256 元数据，当前 attempt 仍匹配时同事务登记所有结果资产、结构化 `data` 和成功终态。

参数和返回信息见[操作设计](../tasks/compute-service/media-compute.md#操作与参数)。接口支持 `media.probe`、`video.reference_prepare`、`video.derivatives`、`video.trim`、`frames.extract`、`scenes.detect`、`video.split`、`media.export`、`audio.extract`、`audio.waveform`、`audio.remux`、`audio.concat`、`composition.render`、`video.mix`、`video.narration_render`、`subtitle.burn`。执行器根据媒体内容识别独立音视频容器，能够使用 MP4、MOV、Matroska、WebM、AVI、MPEG、常用音频及静态图像容器中的实际音视频流。输入须为单个冻结对象中的媒体，外部清单、播放列表及其他对象引用无法提交为媒体源。合规的参考视频只探测，返回 `data={compressed:false,trimmed:false}` 与空 `outputs`，继续使用原输入资产。

[创作会话](creation.md)的 `media.edit` 通过同库事务受理工作台计算，先取得计算容量锁，再锁定账号的创作会话。对象 HEAD 在写入前核对，任务、轮次和派发记录一起提交，提交后唤醒派发。每个任务只发布一个工作台编辑结果到生成历史，按 `compute.media`、任务 ID 和输出索引 0 关联卡片。以下新增命令仅供服务端派发，通用计算提交接口不接受它们。部署时先升级全部 Compute Worker，再开放后端提交。

- 工作台、画布和分镜按秒选帧统一使用 `frames.extract` 的 `{mode:"single",timestamp}`，提取指定时刻正在显示的画面。时间点必须在实际视频轨结束前，输出一张 JPEG，宽度取源显示宽与 1920 像素的较小值。批量抽帧和分镜按位置取首尾帧（`first_last`）仍默认宽 640 像素。工作台视频剪辑复用 `video.trim`，单次区间至多 600 秒，终点至多 3600 秒。
- `audio.trim` 的起止时间以 0.1 秒为单位，终点不能超过源音频时长。`audio.speed` 的 `speed` 为 0.5 至 3，最多两位小数，不能为 1。`preservePitch` 只能省略或为 true。两种命令都只接受一段最长 600 秒的纯音频，输出单个 MP3（`audio/mpeg`），0.5 倍速最长约 1200 秒。

`media.probe` 的 `data.probe.width`、`height` 是应用源像素宽高比与旋转后的显示尺寸。`rotation` 报告归一化至 0–360 度的源旋转，`sampleAspectRatio` 报告源像素宽高比。编码尺寸 240×180、SAR 4:3、旋转 +90° 的源返回 `width=180`、`height=320`。显示时直接使用这对尺寸，无需重复变换。

剪映导出的服务端探测按需读取首个画面流与首个音频流的实际时间窗。`data.probe.sourceRanges` 中的 `video` 和 `audio` 各为 `{ start, end }` 或 `null`，起止时间是相对容器起点的秒数。轨道缺失或无法确认边界时对应值为 `null`。公开的 `media.probe` 及已有探测结果仍可只有容器时长。

当音轨长于画面流时，`frames.extract` 的 `first_last` 返回实际最后一帧。`audio.remux` 使用首个实际视频流的结束位置裁剪较长的新音轨，较短的新音轨自然结束。`sourceDurationSeconds` 可指定更短的输出窗口，超出画面末尾的请求返回任务错误 `INPUT_INVALID`。

`audio.waveform` 接受本人 ready 音频或含音轨的视频。`data.waveform` 返回峰值数组，`data.probe.durationSeconds` 提供探测时长。只读已保存结果时，早先生成的波形仍可只有 `data.waveform`。

`video.derivatives` 接受一个本人 ready 视频与 `parameters.profile` 为 `ordinary`、`canvas` 或 `poster`。`poster` 只按显示方向从原视频提取首帧，长边最多 720 像素，交付单个 `poster.jpg`（角色 `poster`，类型 `image/jpeg`），无需编码预览或切片。`ordinary` 与 `canvas` 均交付私有 H.264 MP4 预览、JPEG 封面及 MPEG-TS HLS 播放包，`data.probe` 保留原件探测值。普通档先按 6 秒关键帧对齐单次编码 `preview.mp4` 并提取 `poster.jpg`，再以 FFmpeg 流拷贝（`-c copy`）一次性封装为子清单与全部分片，主清单使用已核对的实际编码尺寸（无需二次重编码或整片软件重解码）。亚秒视频保留实测的分片时长，子清单的整数目标时长至少为 1 秒。画布档源视频最长 720 秒，按 6 秒目标独立编码，每档最多 120 片、每片不超过 4 MiB。720p/480p 沿显示方向等比适配，不放大，实际尺寸相同只保留一档。分片以 `ffprobe` 核对长度、时间、音轨和连续性，时间误差最多 0.35 秒。带源音轨的产物保留首条音轨为 AAC，音轨比画面短的区间补静音。画布音轨连续编码为 48 kHz AAC，各视频片按同一帧时钟复用完整音频包。末尾不足以容纳下一 AAC 帧时与前片合并，时间误差仍受 0.35 秒限制。普通档与通用探测的输入时长上限一致，为 3600 秒。

四种渲染操作各返回一份 `primary` H.264 MP4。输入引用一律为冻结 `inputs` 的零基下标，时间单位为秒。

| 操作                     | 参数及时间线                                                                                                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `composition.render`     | `resolution` 为 `720p`、`1080p` 或 `4k`，`durationSeconds` 最长 3600 秒，支持可选 `fps`（1–60，默认 30）。`tracks` 每类画面、音频、字幕各至多六轨，`items` 共至多 256 项。可选 `aspectRatio` 为 `auto` 或正整数宽高比。                                                  |
| `video.mix`              | 提交 `clips`（每项含 `inputIndex`、`startSeconds`、`durationSeconds`）和整数 `seed`，可选 `bgmInputIndex`、`bgmVolume`。源窗口冻结，种子决定重放顺序。1920×1080，保留源显示比例，合成时长由窗口长度之和决定，长背景音乐截断，短背景音乐补静音。仅显式 BGM 进入输出音轨。 |
| `video.narration_render` | 提交 `videoInputIndex`、`narrationInputIndex`，可选 `bgmInputIndex`、`bgmVolume`、`cues` 和 `style`。1920×1080，保留源显示比例。以首条配音音轨解码后的实测时长决定输出，短画面冻结真实末帧，长画面截断。配音经过响度处理，背景音乐限于口播窗口。                         |
| `subtitle.burn`          | 提交一个视频与 `cues`，可选 `style`。按源旋转和 SAR 规范化显示尺寸，原有音轨转 AAC。                                                                                                                                                                                     |

显式 `aspectRatio` 写为 `宽:高`，两项各为 1–6 位无前导零正整数。支持 `16:9`、`9:16`、`4:3`、`3:4`、`1:1`、`3:2`、`2:3`、`21:9` 及其他原始比例。`720p`、`1080p`、`4k` 的短边分别为 720、1080、2160 像素，长边按比例取最近的偶数，正好居中时向上取整，最大 16384 像素。显式比例超出输出上限返回 400 `MEDIA_INPUT_INVALID`。`720p` 的 `9:16`、`5:4` 和 `13:17` 分别输出 720×1280、900×720 和 720×942。`auto` 或省略时沿用首个可见画面的实际显示比例。该模式下纯音频、字幕或空画面时间线使用 16:9 黑底。画布剪辑和分集导出共用合成编译器。分集草稿的画幅仍限 `16:9`、`9:16`、`1:1` 和 `auto`，画布剪辑的保存及导出条件见[剪辑工程](canvas.md#剪辑工程)。

`composition.render` 的音频项可设置 `useSourceEnd:true`。源窗口从保存的 `sourceStartSeconds`（缺省为 0）延续到实测首条音频流末尾。倍速按该源窗口计算片段占用时长，时间轴的 `startSeconds` 保持原值。渲染覆盖该片段的实际结束位置，仍受 3600 秒总时长上限约束。省略该字段时继续按保存的精确源窗口校验。

画面、音频和字幕轨通过 `kind` 与 `index` 标识，轨号为 0–5。各项使用 `track`、`startSeconds` 和 `durationSeconds`。图片放在画面轨并保持首帧。隐藏轨和隐藏项从导出过滤，锁定轨照常导出。画面和字幕各自从低轨号向高轨号叠加，同轨按开始时间稳定排序。画面未覆盖的区间呈现黑底。视频原声和显式音轨按设定增益叠加混音并做峰值限幅（避免单/多段响度衰减及多轨叠加削波），遮挡画面不关闭原声。可设 `muted` 与增益，原声保留相对画面的音轨起始位置。

`sourceStartSeconds` 与 `speed`（0.5–4）决定源窗口。窗口与所引用的流没有交集或终点超出该流时返回 `INPUT_INVALID`，以下视频尾差除外。窗口起点早于首帧且包含首帧时，混剪保持前段为黑底，合成在首帧前继续显示下层画面或黑底，音轨保留前导静音。

仅 `composition.render` 的视频片段允许延展末帧。源窗口须包含真实画面，起点在视频流结束前，终点超出视频流末尾最多 150 毫秒（含），且同一文件的实测音频流末尾和容器时长均须覆盖该终点。按源时间计算终点（源起点 + 片段时长 × 倍速），裁头、拆分、变速、静音和分离原声均适用。保持时间线不变，独立音轨与 `video.mix` 仍按各自的实际流范围校验。

输出帧按同一全局帧时钟量化。`transform` 以画布中心为基准，支持 `contain`、`cover` 及 `manual`，`x`、`y` 为位移，`rotation` 为角度。显式 `manual` 宽高可以非等比，并允许画布边缘裁剪。4K 使用相同的单文件 1 GiB、工作目录 10 GiB 和空闲 2 GiB 预算。

字幕项提供文本与可选样式；`cues` 每项含 `startSeconds`、`endSeconds` 和 `text`。`font` 为 `sans` 或 `serif`，使用随 B 发布的 Noto CJK。字号 `fontSize`、边距 `margin` 和描边 `outline` 按 1080p 像素设置并随输出高度换算。`color`、`outlineColor`、`background` 为 `#RRGGBB` 或 `#RRGGBBAA`。`alignment` 为 `bottom`、`middle` 或 `top`。字幕烧录和带字幕的口播在 `data.subtitles` 返回原始提示文本和时间。媒体输入、参数与字幕均使用结构化字段。ASS 覆盖、FFmpeg 表达式和路径由 B 生成。

`positionX` 和 `positionY` 可分别指定字幕盒中心在画布上的 0–100 百分比，原点为左上，向右和向下为正。显式 `positionY` 优先于竖直预设和边距。缺省 X 居中，缺省 Y 按 `alignment` 和 `margin` 计算。`textAlign` 可取 `left`、`center` 或 `right`，控制各行在盒内的对齐，缺省为 `center`。

启用新增操作的 A 前，先更新所有 Worker B。媒体基线为 FFmpeg 8.x，预检覆盖编码、滤镜、封装与解封装、位流滤镜、内置字体、ffprobe 的 `stream_side_data` 和 `packet_side_data` 以及单帧 `-fps_mode passthrough`。独立包运行 `node dist/main.js check` 即可无业务配置预检。仓库根可用 `docker build -f deploy/compute-worker/Dockerfile .` 构建带预检的 [Worker B 镜像](../../compute/README.md#媒体预检与启动)。

`start` 在打开 journal 和连接 RabbitMQ 前强制预检。能力缺失时 B 记录本地 `missing` 清单，以退出码 1 结束，不接收任务。已启动的 B 收到未知或不支持的媒体操作时仍按任务报告 `CAPABILITY_UNAVAILABLE`。

A 与 B 对同一 attempt 仲裁取消和成功。A 已提交成功时，取消返回原成功结果。取消先持久化时，后续已完成的结果结束为 `cancelled`，输出保留在内部对账中。B 收到取消后跳过未开始作业，运行中先终止并回收实际进程，再报告取消。已知回收中断、执行超时及瞬时存储失败可自动开启下一 attempt。人工重试需要 `failed` 状态，自动与人工合计最多三次。已取消及待对账的任务禁止新 attempt。

`PROCESS_UNKNOWN`、`UPLOAD_UNKNOWN`、`OUTPUT_MISMATCH` 或 A 核验摘要失败时保留原 attempt 与对象身份。`recover` 重新核对该次的子进程、旧键及已保留输出。仍无法证明安全时继续对账。B 在条件 GET 返回 412 时报告 `INPUT_CHANGED`，仅网络中断或 408、429、5xx 读取错误报告可重试的 `STORAGE_FAILURE`，存储权限拒绝保留为不可自动重试的失败。自动或人工取消、失败及恢复均保留原件和已登记资产。

常见错误为 400 `BODY_INVALID`、`QUERY_INVALID`、`MEDIA_INPUT_INVALID`、`MEDIA_OPERATION_UNAVAILABLE`，401 `UNAUTHORIZED`，403 `ORIGIN_DENIED`、`ORIGIN_REQUIRED`，404 `ASSET_NOT_FOUND`、`JOB_NOT_FOUND` 或无效路径 `NOT_FOUND`，409 `REQUEST_CONFLICT`、`ASSET_SIZE_MISMATCH`、`ASSET_SOURCE_CHANGED`、`MEDIA_RETRY_NOT_ALLOWED`、`MEDIA_RECOVER_NOT_ALLOWED`，429 `COMPUTE_QUOTA_EXCEEDED`，503 `COMPUTE_UNAVAILABLE` 或 `COMPUTE_STORAGE_UNAVAILABLE`。错误方法返回 405，JSON 介质不符返回 415，超时或正文过大返回 408 或 413。

## POST /api/v1/compute/media

身份：当前登录用户。

输入：`{requestId,operation,inputs,parameters}`，输入顺序、大小和身份要求见[通用媒体约定](#通用媒体处理)。

成功：首次受理 202，幂等重放 200，均返回 MediaJobView。

错误：见[通用媒体约定](#通用媒体处理)。

副作用：按本人 ready 资产和真实 raw 对象冻结输入，事务性建立任务及待发命令。

## GET /api/v1/compute/media

身份：当前登录用户。

输入：无查询参数。

成功：200 `{jobs:[MediaJobView]}`。按创建时间、ID 倒序，最多 100 条。

错误：见[通用媒体约定](#通用媒体处理)。

副作用：读取本人通过通用媒体入口创建的任务及同一快照的已登记产物。漫剧业务通过自身任务接口查询。

## GET /api/v1/compute/media/{id}

身份：任务所有者。

输入：服务端生成的任务 UUID，无查询参数。

成功：200 MediaJobView。

错误：其他用户、漫剧业务任务或不存在的任务返回 404 `JOB_NOT_FOUND`，其余见[通用媒体约定](#通用媒体处理)。

副作用：读取本人通过通用媒体入口创建的任务及同一快照的已登记产物。漫剧业务通过自身任务接口查询。

## POST /api/v1/compute/media/{id}/cancel

身份：任务所有者。

输入：任务 UUID 和正文 `{}`。

成功：200 MediaJobView，可能先返回 `cancel_requested` 直至 B 回报。

错误：见[通用媒体约定](#通用媒体处理)。

副作用：同事务持久化取消意图与独立待发控制消息。已有终态时返回该状态。

## POST /api/v1/compute/media/{id}/retry

身份：任务所有者。

输入：任务 UUID 和正文 `{requestId}`，该请求 ID 是小写 UUID v4。

成功：200 MediaJobView。重复的重试请求返回同一任务。

错误：不允许重试时返回 409 `MEDIA_RETRY_NOT_ALLOWED`，其余见[通用媒体约定](#通用媒体处理)。

副作用：沿原快照建立新 attempt，自动与人工重试合计最多三次。

## POST /api/v1/compute/media/{id}/recover

身份：任务所有者。

输入：任务 UUID 和正文 `{}`。

成功：200 MediaJobView。旧结果尚待确认时保持当前对账状态。

错误：活动任务尚未进入对账或取消时返回 409 `MEDIA_RECOVER_NOT_ALLOWED`，其余见[通用媒体约定](#通用媒体处理)。

副作用：沿当前 attempt 持久化对账控制。A 若已保存待核验成功回报，会重新核对其 manifest。

### 私有 HLS

`GET /api/v1/compute/media/{id}/hls` 返回本人成功的 `video.derivatives` 主清单。`GET /api/v1/compute/media/{id}/hls/{assetId}` 直接依据该任务已登记的 `mio_media_files` 返回对应本人子清单（不重新拉取 `master.m3u8`）。两条路由只接受任务和子清单 UUID，使用登录 Cookie 和本组 GET Origin 规则，返回 `application/vnd.apple.mpegurl` 与 `Cache-Control: private, no-store`。没有成功播放包、非本人任务或未登记的 `assetId` 返回 404 `MEDIA_HLS_NOT_FOUND`，主/子清单元数据或子清单命名异常返回 409 `MEDIA_HLS_INVALID`。

A 对主、子清单按登记 ETag 条件读取并核对长度及 SHA-256（对已验证的不可变清单行可在服务实例内做有界 LRU 缓存，同时每次请求仍执行数据库归属与 GC 核验）。主清单的变体引用改写成本组鉴权子路径。子清单请求直接凭已登记播放包核验子清单身份，不再重复拉取主清单；子清单只可引用同一任务和 attempt 已登记的本档 MPEG-TS 分片，所有引用通过后才重写成短期私有 COS inline GET（携带 `response-cache-control=private, max-age=600`）。循环、外部引用、未知 URI 标签以及登记内容不符返回 409 `MEDIA_HLS_INVALID`。

COS 按 600 秒时间桶为分片签发 1200 秒窗口的内联地址，剩余有效期为 600–1200 秒，另受临时 COS 凭据剩余寿命限制。长视频播放、长时间暂停或回放超过有效期时，播放器需重新请求本人子清单取得新签名。签名不得公开或写入日志。

## POST /api/v1/compute/images

Gemini 使用同步生成，支持单张输出和参考图编辑。2.5 Flash 仅允许 1K 与最多 3 张参考图，3 Pro 和 3.1 Flash 的路由可开放至 4K 和 14 张参考图，3.1 还可使用 512。输入格式和比例以该型号路由的实际声明为准。

身份：当前登录用户；各图片切片与供应商路由的已接受范围分别以[图片能力成果](../tasks/onelink-image-generation/complete/report.md)和[供应商路由 PRD](../tasks/onelink-vendor-routing/prd.md) 所属成果入口为准，尚未记入已接受成果的真实模型闭环与上游 outpaint `geometry` 仍保持待接受或 pending。

输入：`{requestId,modelRef,parameters}` 或 `{requestId,sceneKey,parameters}`。`requestId` 为 UUID v4。

显式选择 OneLink 模型时，模型须已上架且生图路由已启用并就绪，当前用户须有可用 Key 并启用生图用途。选择[自定义服务商](../providers.md#自定义服务商)时，须使用本人启用且符合当前策略的卡片、可用凭据和已启用的普通生图模型。新请求的 `parameters` 只接受必填 `prompt` 和可选的 `aspect_ratio`、`size`、`n`、`imageAssetIds`。额外或未知字段返回 400 `IMAGE_INPUT_INVALID`。旧协议字段如 `async`、`operation`、`imageAssetId`、`maskAssetId`、`geometry`、`quality`、`background`、`moderation`、`output_format`、`output_compression` 和 `user` 仅可按原请求回放已受理任务。以原始 `modelRef` 与参数计算幂等身份，同一用户的同一 `requestId` 输入不同时返回 409 `REQUEST_CONFLICT`。未命中历史任务的旧协议输入在解析路由或读取参考图前被拒绝。

智能超清提交 `{requestId,sceneKey:"image.smart_upscale",parameters}`，省略 `modelRef`。参数必填 `prompt`、`size` 和一张本人参考图，参考图用 `imageAssetId` 或只含一个 ID 的 `imageAssetIds`。可选 `aspect_ratio`。`size` 取 `2K`、`3K` 或 `4K`。同时提交场景与模型、传入未开放的场景键或显式提交 `n`、`operation`、`async`、`maskAssetId`、`geometry` 均返回 400 `IMAGE_INPUT_INVALID`。按场景键与原始参数核对同一请求 ID 的重放。平台在同档内筛选候选，缺少适配本次比例与档位的候选时返回 409 `IMAGE_OPERATION_UNSUPPORTED`。[智能超清](../providers.md#智能超清)

扩图提交 `{requestId,sceneKey:"image.outpaint",parameters}`。参数只接受非空 `prompt`、`geometry` 和一个本人图片 UUID，图片字段为 `imageAssetId` 或单元素 `imageAssetIds`。`geometry` 的 `left,top,right,bottom` 均为非负安全整数像素，至少一边大于零。传入 `modelRef`（含 null）或其他参数返回 400 `IMAGE_INPUT_INVALID`。平台为已冻结的可灵扩图候选启用异步，按原始场景与参数重放。源图的实际宽高用于提交前核对扩边上限。输出按图片编辑登记工作台历史。[扩图](../providers.md#扩图)

`imageAssetIds` 是有序的本人图片 ID 数组。省略或传入空数组时执行生成。工作台、画布、漫剧主体和镜头的普通生图使用同一选路规则。有参考图时优先选择当前可执行的 `edit`，编辑不可用时选择允许携带参考图的 `generate`。可执行操作须在路由支持范围和模型 `image.modes` 内，异步请求还须满足 `async.operations`。两项均不可用时，图片准入返回 409 `IMAGE_OPERATION_UNSUPPORTED`，画布和漫剧在执行结果中保留错误码。生效操作、比例、尺寸、数量与参考图上限由路由声明校验。配置为 `allowExplicitN=false` 时，普通生图按单张受理。传入 `n:1` 时，服务在协议校验与执行前省略该字段。传入更大的值返回 400。同步任务有效期为 10 分钟。声明 `requiresAsync:true` 的路由由 A 自动启用异步，按该路由的 `maxQueries` 和 `maxAgeSeconds` 有界查询，任务有效期最高 24 小时。公开状态省略上游任务 ID。

A 冻结 `ImageRouteConfig`、供应商凭据密文快照及版本，路由快照保存到 `mio_image_jobs.route_snapshot`。图片执行由 A 承担。A 按当前用户读取 ready 图片资产并冻结对象键、ETag 与长度。平台模型的参考图须符合 `allowedInputImageTypes`，场景仅保留能接收全部参考图的候选。普通文生图声明为 `[]` 时，已有垂直场景的独立源图接口仍按 JPEG、PNG、WebP 限制，非空声明继续收窄该范围。没有兼容候选时返回 400 `IMAGE_INPUT_INVALID`，未就绪或非本人资产仍返回 404 `ASSET_NOT_FOUND`。蒙版独立限定 PNG。提交前用 `If-Match` 从私有 COS 读取并核对真实文件签名，再按原厂驱动编码。发送给供应商的参考数据仅含协议所需的图片内容。HTTP 正文和规范化内部命令的上限均为 160000 字节。

参考图及内部调用使用的 PNG 蒙版，其每次出现的冻结长度各不得超过 16 MiB（16 × 1024² 字节），单任务合计不得超过 32 MiB，均含边界。同一资产同时作为参考图和蒙版时计两次。新 HTTP／工具准入在归属、对象快照与路由结构核对后、创建任务前以 413 `IMAGE_REFERENCE_LIMIT` 拒绝超限输入；已受理的同 requestId 请求仍先重放原任务。历史 `ready` 执行若超限，在读取任何参考对象、写提交意图或调用上游前进入 `rejected`，`errorCode=IMAGE_REFERENCE_LIMIT`，内部执行终结且不再重试。该预算只约束新准入和未提交任务，已提交查询、unknown 判定及已保存结果的恢复沿原身份继续。原始资产上传上限和原图字节、顺序不变；这些固定限制是单 A 的保守资源边界，不代表已测得生产容量。

`openai-images` 的 JSON `generate` 仅发送模型、提示词及驱动支持的生成选项。配置了 `resolutionSizeMap` 的 `openai-images` 与 `volcengine-ark-images` 路由，允许调用方在 `generate` 或 `edit` 中传入档位 `size` 与 `aspect_ratio`。传入比例且省略 `size` 时，准入层使用映射表中存在的 `requestDefaults.defaultSize`。OpenAI 仅传入 `size` 时，须同时命中映射表中的档位和该档位的 `1:1` 项，准入层才补齐 `aspect_ratio` 为 `1:1`。准入层校验 `(size, aspect_ratio)` 命中映射表，将档位和比例（含补齐值）冻结到命令并写入工作台历史的 `sourceSnapshot`。驱动向上游发送映射后的像素 `size`，省略 `aspect_ratio`。

OpenAI 档位缺少 `1:1` 又省略比例时，受理前返回 400 `IMAGE_INPUT_INVALID`。未配置的档位与比例组合，或自定义像素与比例同时提交，也返回该错误。映射模式下，火山方舟允许单传档位，驱动向上游发送档位原值。路由允许的自定义像素可单独提交，驱动直接发送对应像素值。已受理任务沿用冻结的输入和路由。

未配置 `resolutionSizeMap` 时，`openai-images` 兼容网关使用的 `aspect_ratio` 仅允许在 JSON `generate` 中按 `allowedAspectRatios` 发送，Multipart 编辑（含获路由授权的 `outpaint`）以 `size` 指定尺寸，携带未映射 `aspect_ratio` 的新编辑请求在受理前返回 `IMAGE_INPUT_INVALID`。已受理且冻结该字段的历史任务按原路由校验和执行，multipart 继续省略该字段。编辑单图用 `image`，多图逐份使用 `image[]` 并保留提交顺序。可选 PNG 遮罩使用独立的 `mask` 字段。新导入的 OpenAI 路由不得为 `generate` 声明参考图能力。已保存的路由仍可用于纯文本生成和编辑。内部调用显式指定 OpenAI 上游操作为 `generate` 并携带参考图时，新请求返回 `IMAGE_OPERATION_UNSUPPORTED`，已冻结的同类任务在写提交意图与调用上游之前以 `IMAGE_INPUT_INVALID` 终止。其他驱动按各自声明支持参考图生成。

自定义 OpenAI 图片路由的 multipart 编辑请求省略 `response_format`，OneLink 编辑继续发送 `response_format=b64_json`。自定义 OpenAI 生成和编辑返回 `data[].b64_json` 时，若请求与路由均未指定输出格式，按文件签名识别 PNG、JPEG 或 WebP，再按该格式校验和保存。

提交成功后，首次异步查询排在 3 秒后。供应商仍在处理，或遇到 HTTP 404、408、429、5xx、超时、网络中断及响应体读取失败时，在原上游任务 ID、查询次数和绝对期限内继续轮询。以任务创建时间计，前 60 秒每 3 秒安排一次查询，之后每 5 秒一次。产物下载或上传瞬时中断使用 3 秒短退避。查询在路由异步时限与冻结命令有效期中较早处停止。可灵的 `running` 属于在途状态。只有响应与原任务身份一致、业务码成功（如上游定义该字段）且状态明确为 `failed`、`cancelled` 或 `canceled`，才按上游失败以 `failed` 和 `IMAGE_QUERY_FAILED` 结算。可灵必须返回原任务 ID，Vidu 兼容省略任务 ID。遇到 401/403 等非瞬时 HTTP 错误、非零业务码、上游身份冲突、未知状态或畸形的响应体和结果图列表，立即以 `unknown` 和 `IMAGE_QUERY_UNKNOWN` 结算。仍在处理时耗尽查询预算以 `failed` 和 `IMAGE_QUERY_LIMIT` 结算，最后一次查询异常为瞬时故障时以 `unknown` 和 `IMAGE_QUERY_UNKNOWN` 结算。查询结果未知时保留原上游身份，且不产生确定失败的创作日志。

已知上游任务的查询使用该任务所属 `user_id` 当前保存且可解密的 OneLink Key。停止新准入、目录变化或 Key 版本变化不改变既有任务和资产的归属。无可用 Key 时保留任务身份并报告 `IMAGE_CREDENTIAL_UNAVAILABLE`，恢复后可在原次数与期限内继续查询；供应商拒绝当前 Key 时如实报告，不能保证不同上游账户有权读取同一任务。受理快照的 `catalogVersion` 可为 null。

路由符合普通生图资格且产物成功落库后，服务核对本人凭据版本、路由声明版本、操作及驱动，将实际执行型号的本人目录观察更新为 `verified`。纯扩图以原任务的成功状态、`outputs[].assetId` 和已登记的本人资产确认。

成功：202 返回图片任务视图；相同 owner/requestId 和输入返回同一任务，不重复生图。

公开入口新受理任务的每条成功输出归入工作台历史。显式选模快照为 `sourceSnapshot: {modelRef, parameters}`，保留平台模型引用或自定义模型引用 `custom:model:<UUID>`。快照包含 `prompt`、`n`（默认 1），以及有值的 `aspect_ratio`、`size` 和有序 `imageAssetIds`。`size` 记录冻结命令中的语义值，包括火山方舟请求省略尺寸时由准入补齐的路由默认值。智能超清快照为 `sourceSnapshot: {sceneKey, parameters}`，包含原请求的 `prompt`、`size`、可选 `aspect_ratio` 及单元素 `imageAssetIds`。超清结果按图片编辑归档。编辑的历史 `displayPrompt` 为 null，重新编辑使用快照中的 `prompt`。

显式选模和智能超清重新编辑时使用新的 `requestId` 提交快照参数。对照当前[模型目录](providers.md#get-apiv1providersonelinkmodels)和资产可用情况处理已变更的选项。显式提交的 `size` 须符合当前路由的白名单或自定义尺寸规则。普通火山方舟路由配置了默认尺寸时，也可省略 `size` 采用当前默认值。扩图几何保存在原任务的冻结命令中。重放原任务使用原 `requestId`、选模引用或场景键及原始输入。对话工具、漫剧、画布与其他内部调用使用各自的请求和历史契约。

错误：400 IMAGE_INPUT_INVALID、401 UNAUTHORIZED、403 ORIGIN_DENIED/ORIGIN_REQUIRED、404 ASSET_NOT_FOUND、409 REQUEST_CONFLICT/IMAGE_OPERATION_UNSUPPORTED 或供应商资格错误、413 IMAGE_REFERENCE_LIMIT、429 COMPUTE_QUOTA_EXCEEDED、503 IMAGE_UNAVAILABLE/COMPUTE_UNAVAILABLE；正文读取还可能返回 408 或 413。

副作用：受理仅占用独立的图片活动任务名额（每用户最多 32 个、全局最多 1000 个 `accepted` 或 `materializing` 状态任务，独立事务锁，不与视频转码名额互相挤占），在 PostgreSQL 短事务中建立图片任务和内部执行记录，立即唤醒 A 的后台执行器；受理不再写删本地探针文件，也不维护永久阻断全服的 `storage_failed` 熔断开关。单 A 通过数据库原子认领任务，网络请求期间不持长事务；并发执行的图片任务上限为 4，共享服务级图片元数据校验器。每个冻结候选先持久化提交意图。方舟同步生图按请求张数独立提交，单任务最多 4 次并发，每个输出索引至多一次生成 POST。其他驱动每个候选至多一次生成 POST。收到明确的 `429` 或供应商确认型号不存在的 `404` 时可按冻结顺序切换备选。提交结果不明时保留 `unknown` 状态。已知上游任务 ID 的查询或恢复沿原任务继续。参考图与遮罩输入快照保存在图片任务命令中，COS `If-Match` 读取或签名校验失败均发生在持久提交意图与调用上游之前（0 次上游 POST）。Volcengine Ark、Vidu、Kling 图片结果的 URL 路径走公网 HTTPS 限时有界下载（服务级受控短保活连接复用，保留每次建连的公网 IP 校验与禁重定向），核对实际图片格式与元数据宽高后写入私有 COS/Asset。OpenAI Images 已实现 `data[].b64_json` 路径。编辑接口文档也列出 `data[].url`，显式请求 Base64 时仅返回 URL 的目标路由行为仍待实证。异步查询与物化以 `IMAGE_ASYNC_STEP` 记录任务 UUID、非负整数诊断字段和闭集 `queryOutcome`（`processing`、`returned`、`retry`、`failed`、`unknown`）。整数包括 `queryAttempt`、可取得的 `httpStatus` 和 `upstreamCode`、`queryMs`、`downloadMs`、`cosPutMs` 和 `totalBytes`。`downloadTtfbMs` 是从发起取图到收到响应头的耗时，`downloadBodyMs` 是从响应头到字节读取结束或中断的耗时。多图按实际观测到的阶段分别累加，未观测到的阶段省略。上游返回产物后，即使取图失败，查询结论仍为 `returned`。Mio 不记录费用、计费、余额或预算。[OneLink 图片协议](../integrations/onelink.md#必须遵守的约束) · [场景降级](../providers.md#局部涂抹重绘)

方舟多图按[单图提交结果](../integrations/onelink.md#必须遵守的约束)聚合状态。以下 HTTP 404 规则对方舟按单次 POST 判定。同步或异步生成 POST 收到 HTTP 404 时，若完整 JSON 响应不超过 16 KiB，且 `error.code` 为 `model_not_found` 或 `error.message` 明确表示模型不存在，任务进入 `rejected`，`errorCode` 为 `IMAGE_MODEL_NOT_FOUND`。其他提交 404 均进入 `unknown`，`errorCode` 为 `IMAGE_SUBMISSION_UNKNOWN`。同步提交被拒绝或结果未知时，`IMAGE_SYNC_SUBMIT_FAILED` 记录 `jobId`、`driver`、`errorCode`，以及已取得的 `httpStatus` 和已脱敏的上游 `requestId`。

同步或异步图片成功物化时，若请求指定了正数 `W:H` 且解码得到的宽高比相对该目标偏差超过 15%，以 `IMAGE_OUTPUT_ASPECT_RATIO_MISMATCH` 记录 `jobId`、`model`、`requestedAspectRatio`、`requestedSize`（冻结命令省略时为 `null`）、`actualWidth`、`actualHeight`。图片按实际尺寸入库并正常结算任务。

参考图或遮罩的实际字节签名与冻结 MIME 不符，或编辑蒙版处理失败时，任务进入 `rejected`，`errorCode` 为 `IMAGE_INPUT_INVALID`，`errorMessage` 提示重新上传或重绘蒙版。条件读取错误沿用执行器在提交前的现有重试。

停用当前配置会阻止新图片准入。更换 Key 使旧实测失效，已上架且路由就绪的图片型号可继续按启用的新 Key 和本人偏好受理，无需再次发现。已受理任务和已登记输出按 `user_id` 保留。首次执行使用受理快照，既有上游任务按所属账号的当前可解密 Key 有界查询或恢复。

## GET /api/v1/compute/images/{jobId}

身份：任务所有者。

输入：图片任务 UUID，无查询参数。

本人图片任务视图的 `errorMessage: string | null` 仅在最终拒绝或查询终态失败时提供可公开的本地校验原因或清洗后的上游说明。场景切换候选、处理中、恢复、结果未知和其他本地错误均不保留旧说明。方舟多图全部被拒时使用第一个被拒槽位的说明，部分成功时不返回各槽位的失败原因。

成功：200 返回 `{jobId,status,requestedCount,errorCode,errorMessage,recoverable,assetIds,outputs}`（DSH 对话图片工具仍仅向模型投影原 6 字段，不含 `recoverable` 和 `errorMessage`）；`recoverable` 按精确持久状态实时投影当前任务是否允许调用 `/recover`；outputs 的每项为 `{index,assetId}`，index 是 `0..15`（单任务最多 16 张输出）的原始输出序号，即使前项缺失也不重排。A 为每次图片物化生成 `index-fileId.format` 的唯一 COS 键，成功后由 A 绑定 owner 资产并在 `mio_asset_history` 写入实测 `width`/`height`，重试不会覆盖已登记键；已登记的 assetIds 通过[资产接口](assets.md)获取下载地址。`completed` 要求输出数等于请求数；上游返回较少或能明确判定部分输出无效时为 `partial`。`materializing` 表示已返回的图片正在有界落库，失败耗尽为 `materialization_failed`，仍可见已登记的部分资产；A 使用服务级 `sharp().metadata()`（带像素上限保护）校验容器格式与正整数宽高，不展开全像素矩阵，也不调整原始字节、格式、尺寸或顺序。异步 URL 结果在上游任务身份核验后按原索引过滤已登记项，以有界并发（上限 2）流式读入内存缓冲（单张上限 128 MiB，单遍计算 SHA-256 与魔数签名）后直接写入私有 COS 并单事务登记资产，不落本地 `receipt.json`。下载或上传瞬时失败在预算内走短退避续查，预算耗尽按已登记项结算 `partial` 或 `failed`，不带空本地文件落入 `materialization_failed`。同步生图（无上游任务 ID）继续保留精简本地暂存以支持 COS 故障恢复，历史已落盘 `checkpoint` 仍可恢复物化；此类原件当前没有主动放弃入口。`unknown` 表示无法确认提交或查询结果。查询结果未知且有持久上游 ID、查询次数有剩余并仍在期限内时，`recoverable` 为 `true`。所有查询和恢复沿用原任务身份。

错误：401 UNAUTHORIZED、403 ORIGIN_DENIED、404 JOB_NOT_FOUND/NOT_FOUND、503 COMPUTE_UNAVAILABLE。

副作用：只读取本人任务和已登记输出。

## POST /api/v1/compute/images/{jobId}/recover

身份：任务所有者。

输入：图片任务 UUID 和空 JSON。`materialization_failed` 从已保存图片恢复物化；已知上游任务 ID 的异步失败或未知状态仅在原次数、绝对期限内恢复查询；没有上游 ID 的 unknown 不重发生图。重复请求在恢复进行中复用同一任务。

成功：202 返回当前图片任务视图，表示恢复受理；旧恢复结果不会覆盖新一轮状态。

错误：400 IMAGE_INPUT_INVALID、401 UNAUTHORIZED、403 ORIGIN_DENIED/ORIGIN_REQUIRED、404 JOB_NOT_FOUND/NOT_FOUND、409 RESULT_CONFLICT、429 COMPUTE_QUOTA_EXCEEDED、503 IMAGE_UNAVAILABLE/COMPUTE_UNAVAILABLE。

副作用：重新核验独立的图片活动任务名额（每用户 32／全局 1000 个 `accepted` 或 `materializing` 任务，不与视频共享），立即唤醒 A 的持久执行器恢复已保存结果，不再次提交生图；未知提交不能通过此入口重发。

视频任务与图片任务分表持久化。视频提交和执行须显式设置 `MIO_VIDEO_GENERATIONS_ENABLED=true`，并具备生成、供应商、资产以及 B/RabbitMQ 计算配置。未装配的协议仍返回不可用。OneLink Veo 的受保护下载和内联结果尚未接入，因此保持 ADAPTER_PENDING。[自定义视频模板](providers.md#get-apiv1providerscustomvideo-templates)使用卡片端点。取消尚无公开 HTTP 写入口。

## GET /api/v1/compute/video-capabilities/{modelRef}

身份：当前登录用户。

输入：平台 `modelRef` 或本人自定义模型引用 `custom:model:<uuid>`，也接受本人历史个人 UUID 或旧 `onelink:video:<rawId>`。不接受查询参数。

成功：200 `{modelRef,capabilitiesVersion,available,unavailableReason,modes,cancellation}`。已上架型号返回规范的平台 UUID 引用。模式按平台目录、精确路由和已装配驱动投影，包含分型号、分模式参数限制。平台视频模型以 `mode.parameters.allowedInputMedia` 下发图片、视频和音频输入格式。每个模式投影布尔 `mode.parameters.certifiedImages` 和 `mode.parameters.certifiedVideos`。图片能力沿用 Seedance `full` 模式的 `maxImages > 0` 声明，并要求已装配素材服务。视频能力要求已装配素材服务、当前 Seedance `full` 模式受支持且 `maxVideos > 0`。两种声明都要求正的总输入预算。该声明读取装配状态，提交时仍实时核验素材。例如 Vidu 比例仅在文生视频模式提供。路由声明的模式和对应媒体引用上限须与驱动实际载荷编码一致。缺少参数边界或声明尚无实际编码的路由保持不可用。目录或路由存在不代表已真实验证。已提交的旧任务沿用冻结协议查询和恢复。

仅当 OneLink 火山方舟 Seedance 2.0 或 2.5 的 `full` 模式可用且支持参考音频时，`mode.parameters.referenceAudioLimits` 返回 `{maxAudios,maxInputs,requiresVisual,minDurationMs,maxDurationMs,contentTypes,maxTotalDurationMs?}`。音频数、总输入数和是否需要视觉素材随路由声明。单段时长为 2000–15000 毫秒，`contentTypes` 由本路由的 `allowedInputMedia.audio` 给出。仅 2.0 有总时长上限 15000 毫秒。自定义模型、其他模式和模型目录均省略该字段。通用参考音频数量与视觉伴随要求仍取各模式的 `maxAudios` 和 `referenceAudioRequiresVisual`。

错误：400 VIDEO_INPUT_INVALID、401 UNAUTHORIZED、403 ORIGIN_DENIED、503 VIDEO_UNAVAILABLE。不可用成员正常返回 available=false，不暴露他人配置。已挂载查询入口但未装配视频执行器时，本人有效的自定义视频模型返回 `available=false`、`unavailableReason=ADAPTER_PENDING`、`modes=[]`。自定义服务商总开关或回环策略禁用时保留对应的 403 错误。

副作用：只读能力，不访问供应商。

## GET /api/v1/generations/videos/capabilities

身份：当前登录用户。

输入：唯一必填查询参数 `modelRef`，取平台目录或本人自定义模型引用。

成功：200，返回与[按型号获取视频能力](#get-apiv1computevideo-capabilitiesmodelref)相同的单型号响应，包括各模式的认证图片和视频能力。

错误：缺失或非法型号为 400 VIDEO_INPUT_INVALID，重复或多余参数为 400 QUERY_INVALID，其他与按型号获取视频能力相同。

副作用：共用单型号能力读取，只读且不访问供应商。

## POST /api/v1/compute/videos

身份：当前登录用户；要求允许的 Origin 和 JSON。

输入：智能超清与普通生成使用互斥的请求结构。`POST /api/v1/generations/videos` 同样支持下列场景请求。

```json
{
  "requestId": "bf2895a4-1721-484d-b841-a35956f58d6b",
  "sceneKey": "video.smart_upscale_1080p",
  "parameters": { "sourceAssetId": "8d0f66c2-847d-4aaa-bb2d-5b045da4e36a" }
}
```

超清仅接受两个 UUID v4 和以下场景键。混传 `modelRef`、`expectedCapabilitiesVersion` 或任何额外字段返回 400 `VIDEO_INPUT_INVALID`。界面从[模型目录](providers.md)读取场景可用性。服务端按本人的账号和场景解析主备模型。首个就绪模型能力不匹配时返回 409 `SCENE_MODEL_CAPABILITY_MISMATCH` 和对应档位的提示，不尝试备选。这包括声明了画幅或时长选项但其中没有合法选项的情况。

| sceneKey                    | 目标  | 已达目标的显示尺寸        |
| --------------------------- | ----- | ------------------------- |
| `video.smart_upscale_1080p` | 1080P | 短边 ≥ 1080 或长边 ≥ 1920 |
| `video.smart_upscale_4k`    | 4K    | 短边 ≥ 2160 或长边 ≥ 3840 |

生成前以本人 ready 原件和 ETag 校验 `media.probe` 的 `sourceRanges.video`、显示尺寸和音轨。原片无有效画面或已达目标时分别报 `VIDEO_UPSCALE_SOURCE_INVALID`、`VIDEO_UPSCALE_ALREADY_AT_TARGET`，不提交生成。两档均按当前路由声明构造请求，使用内置提示词。

- `video_edit` 优先，其次为 `video_ref`。清晰度沿用声明中的写法。仅在支持水印开关时传入账号默认值。
- 声明了画幅时优先使用 `adaptive`，否则选择与原片宽高比最接近的 `w:h`。没有画幅选项时省略该字段。
- 原片时长不按清晰度设置上下限。仅在 `durations` 非空时选择能覆盖画面时长的最小正整数秒档。`referenceDurations` 非空时取两者交集。只有最长合法档允许原片长出至多 0.01 秒。有合法档位但无法覆盖原片时返回 `VIDEO_UPSCALE_DURATION_UNSUPPORTED`，不提交生成。具体协议的输入限制仍生效。
- 仅在明确收到 429、404 或 5xx 时按冻结顺序切换备选。备选须满足超清能力、原件 MIME 和适用的时长条件。切换后复用原片探测，按新路由重新确定模式、参数及音频处理。超时、未知提交和 400 拒单均不重发。查询和恢复沿用本组视频任务接口。

`audioSettings` 含 `origin` 时传 `audioSetting:"origin"`，B 物化有效 MP4 后直接登记。否则省略 `audioSetting`，仅当路由支持生成音频开关时传 `generateAudio:false`，并将中间视频作为私有输入交给 B 探测。无有效画面、画面比原片短超过 0.3 秒或静音源意外带声时报 `VIDEO_UPSCALE_OUTPUT_INVALID`。有声源以两段画面时长较小值回封原声。静音源仅在输出超长超过 0.2 秒时裁短。后处理失败报 `VIDEO_UPSCALE_POSTPROCESS_FAILED`，不发布中间片。

仅最终成品进入工作台视频历史，保留原资产，按实际尺寸登记，不以目标像素复检。`outputKind` 为 `edit`，`displayPrompt` 为 null，`sourceSnapshot` 只含 `sceneKey` 和 `parameters.sourceAssetId`。

普通生成输入为 `{requestId,modelRef,expectedCapabilitiesVersion,parameters}`。requestId 为 UUID v4。modelRef 须解析到已上架平台模型或本人策略允许的自定义视频模型，视频路由须启用且就绪，当前用户须有可用 Key 且该用途启用。Key 尚未完成发现时仍可受理，快照 `catalogVersion` 可为 null。parameters 接受封闭模式、本人 ready Asset 引用、受支持的有效认证素材及分型号参数。任意 URL、对象键、上游任务 ID 或请求来源字段均不接收。提示词最多 5000 码点，正文 256 KiB，总媒体引用最多 16。路由可施加更小限制。

万相 3.0 允许 `text_to_video`、`first_frame`、`start_end`、`full`、`video_ref` 和 `video_edit`。时长按路由取 2 至 30 的整数秒或 `-1` 智能时长。首尾帧不能与参考素材混用。混合参考至少一项，编辑或视频参考至少有一段视频。参考图最多 10 张，参考音频与视频各最多 5 段、每类合计最多 15 秒，仍受平台总量限制。提交前对本人素材按对象身份复用或创建媒体探测，输入视频与固定输出时长合计不得超过 30 秒。使用平台已有图片、视频和音频资产，文件及外部网页引用不开放。

可灵数字人 `avatar` 使用 `firstFrame.assetId` 指定一张人物图，`references` 必须恰有一项 `{assetId,mediaType:"audio"}`。不得传尾帧、视频、主体、自动生音、时长或画幅。沿用用户素材授权和格式核验。

Vidu `reference_subjects` 要求提示词包含每个主体的 `[@名称]`。画布沿用分镜的标记格式，按主体顺序在私有提示词末尾逐行补齐缺少的标记，已有标记不重复追加。路由按补齐后的完整提示词核对码点上限。用户可见的提示词、任务回读及历史保留原文。直接调用视频接口仍须自行传入标记。

HappyHorse `reference_subjects` 提交时先按 `subjects` 及每个主体的 `images` 顺序生成图片槽位和角色名的对应关系，再换行接上调用方提示词。同一角色可对应多张图，例如 `[Image 1]、[Image 2] 为 "领队"`。角色名采用带转义的 JSON 字符串表示，名字中的方括号也会转义以免被识别为槽位。准入和提交都按完整提示词的 Unicode 码点数核对路由 `maxPromptCodepoints`，上限包含角色名、槽位、转义、标点和换行。恰好达到上限可提交，首次受理时超出返回 400 `VIDEO_INPUT_INVALID`。 [HappyHorse 参考生视频 API](https://help.aliyun.com/zh/model-studio/happyhorse-reference-to-video-api-reference)

`parameters.references` 允许按原顺序混用资产引用（`{assetId,mediaType?,role?}`）与仅含单字段的认证引用 `{materialId}`。两类标识均为 UUID v4，同一槽位只能选一种。服务端先解析本人 active 素材的真实类型并核验当前上游状态。图片要求 `certifiedImages`，视频要求 `certifiedVideos`。各类型与普通引用共用 `maxImages`、`maxVideos` 和 `maxInputs`。模式未开放认证引用时先返回 400 VIDEO_MATERIAL_MODE_UNSUPPORTED。已开放至少一种认证引用的模式下，总槽数超出 `maxInputs` 的认证引用请求在上游查询前返回 400 VIDEO_INPUT_INVALID。直接入口在视频任务事务内冻结并附着素材引用。画布业务从类型匹配的绑定节点投影认证槽位，受理时冻结引用，原生视频任务接管。Seedance 载荷的认证视频槽为 `{type:"video_url",video_url:{url:"asset://<upstreamAssetId>"},role:"reference_video"}`。历史命令 `certifiedImages` 的槽位缺少 `mediaType` 时按图片编码。素材不存在或非本人为 `404 MATERIAL_NOT_FOUND`，模式不支持为 `400 VIDEO_MATERIAL_MODE_UNSUPPORTED`，素材失效为 `409 MATERIAL_NOT_ACTIVE`，无法确认上游状态为 `503 MATERIAL_VERIFICATION_UNAVAILABLE`。同一请求键和参数已被并发请求受理时，返回原任务。有效参数保留本地 `materialId` 与原槽位，`inputSnapshot` 保留普通资产参考（含 `reference_audio`）；两处均无上游素材标识。

首次准入核对归属、ready 状态、MIME 和实际长度。普通文件引用按用途匹配平台路由 `allowedInputMedia` 的 `image`、`video` 或 `audio` 列表，格式不符在访问 COS 前返回 400 `VIDEO_INPUT_INVALID`。MIME 不区分大小写。对有原件 ETag 且登记长度至少为 2 字节的资产，服务直接用登记的 ETag 发出一次带 `If-Match` 的范围 GET，流式读取至多 1 KiB 的开头字节。没有原件 ETag 的旧资产先通过 HEAD 核对长度及取得 ETag。登记长度为 1 字节的对象通过 HEAD 核对身份后返回 `VIDEO_INPUT_INVALID`。范围读取须返回 206，总长度须与资产登记相同，范围和实际收到的字节数须与请求相符，响应携带 ETag 时须与条件值相同。服务按声明 MIME 比对文件签名或容器标识。声明为 PNG 的资产须含 PNG 签名，MP4 和 MOV 分别核对文件品牌。确认共享容器的具体音轨、视频轨及可播放性仍需完整媒体探测。

准入后内部冻结实际原件键和 ETag。准入和出站复核均按引用顺序完成整批可由登记记录核对的检查，通过后才访问 COS。生成 POST 前用冻结 ETag 按上述方式复核对象及字节签名。全部验证通过才签发私有地址。多个不同原件同时核验，最多并发 4 个。重复引用复用同一次核验，签发及报错保留原引用顺序。缺少对象快照的旧任务同样核验本人当前 ready 资产的实际对象字节。准入阶段，对象身份或长度变化返回 `VIDEO_INPUT_CHANGED`，包括范围响应表明对象已缩容。忽略范围、范围响应格式不符或 COS 读取失败返回 `VIDEO_UNAVAILABLE`。MIME 或字节签名不匹配返回 `VIDEO_INPUT_INVALID`。

支持水印的路由在省略 `watermark` 时冻结本人供应商的默认值。发送原生声音默认值的 Kling 型号在省略 `generateAudio` 时冻结启用值，路由声明决定是否允许调用方显式设置。未提供本地声音默认值的驱动保留字段的省略语义。重放按原输入查找已受理任务，沿用该任务的有效参数。

公开入口新受理的普通生成任务每条成功输出归入工作台历史，`sourceSnapshot: {modelRef,parameters}` 使用平台 UUID、冻结命令的有效参数、展示提示词与有序本地输入引用。相同 requestId 仍按原提交输入判定幂等。引用结构与公开提交参数一致，认证槽仅含 `materialId`。有路由默认值的布尔参数保留实际生效值。素材标识和公开资产引用均可由工作台按[资产重签契约](assets.md#post-apiv1assetsresolve)回填。

成功：202 持久 VideoJobView。同 owner/requestId 和同输入返回 200 原任务；不同输入返回 409。accepted 仅表示受理。执行器在 POST 前持久化 submitting，收到上游任务 ID 后先写入持久 `MIO_GENERATIONS_DATA_DIR` 的私有回执，再更新数据库。数据库写入中断后，执行器凭同一目录内已持久化的原回执，在可用配额和剩余预算内自动恢复同一任务的查询。若回执尚未持久化且任务无法重新取得配额，数据库可用时可保留上游 ID 供对账，任务维持 unknown。无法确认上游身份时进入 unknown，每个候选至多发起一次生成 POST。

已知上游身份后，执行器沿原协议、冻结路由和原任务 ID 自动查询，使用同一用户当前可用的 Key 鉴权。查询最多预留 360 次 GET，两次发送至少相隔 5 秒，绝对期限为原提交意图后的 30 分钟。确认 Key 不可用的预检不消耗 GET 次数。执行器持久预留查询次数并记录本次的 5 秒出站窗口。GET 只能在出站窗口和绝对期限内、停止信号触发前发送。错过窗口时，该次预留仍计入查询预算，任务沿用已有查询原因。

旧执行器失去租约时，若有已预留且尚未收尾的查询，接管者从原窗口到期时刻和接管时刻中的较晚者起至少等 5 秒，再发送下一次 GET。没有窗口记录的旧任务从接管时刻起算。接管沿用原绝对期限和已预留次数。

查询受阻且仍有预算时，任务以 `submitted` 等待续查并占用活动名额。任务的 `error.code` 表示最近的受阻原因，包括鉴权受阻（401 或 403，`VIDEO_QUERY_AUTH`）、限流（429，`VIDEO_QUERY_RATE_LIMITED`）、上游不可用（5xx，`VIDEO_QUERY_UPSTREAM_UNAVAILABLE`）、超时（408 或实际查询超时，`VIDEO_QUERY_TIMEOUT`）、网络错误（`VIDEO_QUERY_NETWORK_ERROR`）、正文无法解码（`VIDEO_QUERY_RESPONSE_INVALID`）或本地 Key 不可用（`VIDEO_QUERY_CREDENTIAL_UNAVAILABLE`）。预算内收到明确的处理中回包时转为 `processing` 并清除该原因。仍受阻时耗尽预算进入 `unknown` 并保留最近受阻原因，其余查询到限为 `failed`，错误码为 `VIDEO_QUERY_LIMIT`。

回包任务身份冲突或所需身份无效时进入 `unknown`，错误码为 `VIDEO_QUERY_IDENTITY_INVALID`。Kling 或 HappyHorse 回包中的任务身份相符且返回非空的未识别状态时，任务进入 `unknown`，错误码为 `VIDEO_QUERY_STATUS_UNKNOWN`。身份已通过核验且所需状态字段缺失或无效时为 `failed`，错误码为 `VIDEO_RESPONSE_INVALID`。上游明确失败或取消时为 `failed`，错误码为 `VIDEO_UPSTREAM_FAILED`。

有可用结果时，按供应商原始数组索引 (0–15) 持久化结果地址。混合数组的无效项保留原索引并记录 `VIDEO_RESULT_INVALID`。结果结构无效、数组为空或超限、没有任何有效地址时，维持 `failed` 和 `VIDEO_RESPONSE_INVALID`。地址持久化后，A 将视频流式下载到恢复目录，以 Content-MD5 上传不可覆盖的私有 staging。单输出最多 512 MiB。B 使用实得 staging ETag 进行条件 GET，先核对响应状态、长度、ETag 和已有 SHA-256 元数据，再校验完整字节与 SHA-256。B 确认容器是 MP4、含可解码的真实视频帧及有效尾段，同时返回尺寸、时长与声音信息。封面图不能充当视频流。MOV、3GP、容器或数据包不可完整读取以及首帧或尾段解码失败的结果无法通过。A 只接受 B 返回的 `container: 'mp4'` 验证结果，按绑定的 ETag 条件复制同一对象到不可覆盖的私有 raw 键。新上传和新复制以 HTTP 200 和有效 ETag 确认。遇到键冲突、恢复已有回执或从 raw 恢复 staging 时，仍通过 HEAD 核对已有对象的长度、SHA-256 元数据、MIME 和已知 ETag。登记的资产以 `.mp4` 命名，类型为 `video/mp4`。

A 对同一实际恢复根目录内的并行下载合并计算预留。每次按最多 512 MiB 准入，扣除活动下载已写入且已分配的字节后，仍须留出至少 64 MiB 可用磁盘空间。下载或发布失败时仅清理本次独占创建的随机临时文件，保留规范媒体文件、回执和其他临时路径。

A 在每个索引的独立数据库事务中登记任务所有者的 derived Asset 和输出，任何单项失败保留该索引及错误码；后来成功的索引继续登记。已登记的索引在重启、取消处理或恢复后直接复用。全部登记为 `completed`，部分登记为 `partial`，上游已返回可用地址但所有输出物化失败时为 `materialization_failed`。每次执行或手动恢复允许最多三轮普通物化。确认媒体无效的索引保留 `VIDEO_SOURCE_INVALID` 或 `VIDEO_MEDIA_INVALID`，同次执行或恢复的后续轮次跳过该索引，重启后也适用。传输或存储受阻的索引仍可在预算内重试。显式手动恢复可重新处理未登记的有效地址。恢复优先核对与该索引绑定的私有 raw、staging 对象和本地文件。复制回执丢失时按原 raw 键对账，沿用已核验的资产身份。本地恢复文件和回执以文件及目录同步保留。失败、部分完成和未知任务的恢复资料保留供对账。

复制或删除在 A 停止时可取消。若完成状态未知，A 保留本地恢复资料。后续按同一 raw 键核对复制结果，已存在且身份一致时直接复用。已完成任务的清理在验证 raw 后确认 staging 已删除或不存在，再清理本地媒体文件和回执。运行中清理失败的任务在 30 秒后重新具备清理资格，等待期间可继续清理其他任务。因停止而中断的清理可在重启后续接。

每次 A/B 探测最多等待 640 秒，包含 120 秒命令准入、300 秒 Worker 下载和探测、220 秒结果回传余量。准入的绝对期限经可选 AMQP header `x-mio-video-probe-admit-by` 传递，沿用已有 v1 正文和队列路由。新 Worker 拒绝超过准入期限的命令，无此头的旧命令按 Worker 本地时限处理。命令发布后若确认结果不明，A 在有界窗口内等待同一探测的结果。A 在探测前和探测后分别给予媒体 I/O 最多 180 秒。

切换 A 前先替换所有处理视频探测的旧 B 消费者。旧 A 可消费同一 v1 协议中的 `mp4` 回执，新 A 拒绝旧 B 返回的容器别名。

视频探测子进程的退出码或输出异常导致 `SOURCE_INVALID` 时，B 仅在本地记录脱敏的单行诊断，stderr 预览限前 512 字节。`video.probe.result` 沿用原错误码和字段，不含本机路径、stderr、COS 响应体或调用栈。

B 启动时在取得 SQLite Journal 排他锁后、启动消费者前扫描一次工作目录顶层，仅清理名称严格匹配 `.video-probe-<UUID v4>.media` 的普通探测文件。其他文件、目录和符号链接保留。竞争启动与消息队列重连不执行扫描。

内部手动恢复仅限任务所有者。历史检查点仍可用。`partial` 或 `materialization_failed` 任务需至少有一个未登记且保留有效地址的索引才能恢复，原本无效的索引保持原状。优先处理所有可用恢复检查点。只有确认为缺少本地和自有 COS 媒体、且原有效公网结果地址返回 401、403、404 或 410 时，该索引记录 `VIDEO_RESULT_URL_EXPIRED`，本轮停止访问同一地址。若已探测记录保存了长度和 SHA-256，原 staging 对象确认缺失且尚无 raw ETag 时，可以用匹配的字节重新上传 staging。B 须按新 staging ETag 重新探测，通过后 A 才复制。已有 raw ETag 时须按原对象对账。未登记索引的旧容器别名回执须沿原内容和已知 staging ETag 重新探测。若确认原 staging 缺失且 raw 已核对，A 先保存待探测回执，再以 raw ETag 为条件将同一字节复制回原 staging 键，禁止覆盖。复制回执不明确时按同一 staging 键对账，再由 B 校验。恢复沿用原 raw 键、资产 ID 和输出索引，已经登记的历史仍可读取和清理。

满足上述过期条件后，每次明确发起的内部恢复最多预留一次同任务 GET，从任务所有者的当前 Key、原路由、原模型和原任务身份查询。Key 不可用时无出站请求。首次手动 GET 和自动成功回包至少相隔 5 秒，未保存此时间的旧检查点从执行记录最后更新时间起算。每次手动 GET 有持久预留的 5 秒出站窗口和最长 60 秒查询时间，下一次手动 GET 须在该窗口结束至少 5 秒后才可发送。预留跨重启保持。手动 GET 独立于原自动查询次数和截止时间，也可在原期限已过时执行。生成 POST 仍至多一次。

手动查询沿用自动查询的身份及 HTTP 校验。只有通过校验且结果数量相同，才在对应已过期索引保存新地址。回包受阻、处理中、身份或数量不匹配、地址无效或未变化时保留原输出和过期证据。每个确切替换的地址获得一次独立、可跨重启续接的物化机会，其他索引沿原次数上限执行。自动轮询和生成提交均不会重开。

错误：400 `VIDEO_INPUT_INVALID`（包括媒体类型不符）或 `VIDEO_MODE_UNSUPPORTED`，401 `UNAUTHORIZED`，403 `ORIGIN_DENIED` 或 `ORIGIN_REQUIRED`，404 `ASSET_NOT_FOUND` 或 `PROVIDER_NOT_CONFIGURED`，409 `MODEL_HIDDEN`、`PROVIDER_DISABLED`、`PROVIDER_AUTH_REJECTED`、`REQUEST_CONFLICT`、`VIDEO_CAPABILITIES_STALE` 或 `VIDEO_INPUT_CHANGED`（已登记的对象缺失、长度或可核对的 ETag 不符），429 `VIDEO_QUOTA_EXCEEDED`，503 `VIDEO_UNAVAILABLE`（包括执行器不可用、PostgreSQL 或 COS 调用故障）；读取正文可能返回 408 或 413。已受理任务在发送前复核失败时以 `rejected` / `VIDEO_INPUT_OR_CREDENTIAL_UNAVAILABLE` 结束，生成 POST 为零。失败、未知和物化失败分别呈现，不能当作完成。

切换平台 UUID 时，切换前已受理且尚待首次发送的视频任务可能持有旧能力版本。执行器在首次 POST 前按当前版本复核，版本变化的任务进入 `rejected`，错误为 `VIDEO_INPUT_OR_CREDENTIAL_UNAVAILABLE`，上游 POST 次数为零。已有供应商回执的任务继续沿冻结协议查询与恢复。

执行器未启用或服务观察到执行器失去租约后，首次受理和内部手动恢复返回 503 `VIDEO_UNAVAILABLE`。在向数据库发出 COMMIT 之前观察到执行器不可用，进行中的写入回滚，任务与活动任务名额保持原状。已发出 COMMIT 时，以数据库提交结果为准。服务仍运行时，本人列表、详情及同输入幂等重放继续可用，变更输入仍返回 409 `REQUEST_CONFLICT`。

副作用：创建持久意图和执行密文快照，单次真实生成可能计费。DSH 视频工具在服务向数据库发出 COMMIT 之前观察到轮次取消时回滚受理。受理提交后，执行器独立推进同一任务。HTTP 正文及身份确认后，客户端断开时准入照常执行。活动任务限制每用户 5、全局 50。任务执行、已完成结果清理与持久回执重放合计最多 4 个后台并发操作，清理与回执重放共用其中至多 1 个名额。普通自动化回归只连接隔离数据库和协议替身。

## POST /api/v1/generations/videos

身份：当前登录用户，要求允许的 Origin 和 JSON。

输入：与[直接创建视频](#post-apiv1computevideos)同一请求形状和校验，且无查询参数。

成功：新任务返回 202 VideoJobView。同 owner、requestId 和输入重放时返回 200 原任务。

错误：与直接创建视频相同。两条创建路径用同一请求身份核对重复与异参冲突。

副作用：共用视频准入和在途引用事务，沿用直接创建视频的执行、恢复和结果规则。

## GET /api/v1/compute/videos

身份：当前登录用户。

输入：可选 limit（默认20，1–100）和不透明 cursor；不接受 owner。

成功：200 本人任务 items 和 nextCursor，按 `(created_at,id)` 倒序 keyset 分页。

错误：400 VIDEO_INPUT_INVALID/VIDEO_CURSOR_INVALID、401 UNAUTHORIZED、403 ORIGIN_DENIED、503 VIDEO_UNAVAILABLE。

副作用：只读任务，不推进供应商调用。

## POST /api/v1/compute/videos/{id}/recover

身份：任务所有者，请求带允许的 Origin 和 JSON。

输入：视频任务 UUID v4、无查询参数、空 JSON 对象 `{}`。

成功：202 返回当前 VideoJobView。已有物化检查点的失败或部分成功任务继续原检查点，已完成或恢复中的同一任务返回当前状态。恢复不再次提交生成 POST。

错误：400 VIDEO_INPUT_INVALID 或 QUERY_INVALID、401 UNAUTHORIZED、403 ORIGIN_DENIED／ORIGIN_REQUIRED、404 JOB_NOT_FOUND／NOT_FOUND、409 RESULT_CONFLICT、429 VIDEO_QUOTA_EXCEEDED、503 VIDEO_UNAVAILABLE。缺少可恢复检查点的提交未知状态返回 409，保留原任务。

副作用：重新核对视频任务配额并唤醒执行器从已保存物化结果继续，有条件时按原上游任务查询刷新结果地址。

## GET /api/v1/compute/videos/{id}

身份：任务所有者。

输入：服务端任务 UUID，无查询参数。

本人 `VideoJobView.error` 为 `{ code: string, message: string | null } | null`。仅确定拒绝或终态失败时，`message` 可携带本地校验原因或清洗后的上游说明。轮询受阻、未知、恢复与物化错误沿用原状态及错误码，不保留供应商说明。输出项、列表摘要及 DSH 对话工具仍只提供原有错误码。

成功：200 VideoJobView，包含有效参数、输入快照、状态、阶段、任务错误和按原索引排序的输出。已登记输出带 `assetId`，可经本人资产接口取得短期下载地址。失败项带错误码，`assetId` 为空。内部密文、签名输入和输出 URL、上游任务 ID、对象键均为私有资料。

错误：401 UNAUTHORIZED、403 ORIGIN_DENIED、404 JOB_NOT_FOUND、503 VIDEO_UNAVAILABLE；未知和他人任务统一404。

副作用：只读状态，不重发生成。表由 generations 增量迁移创建，启动不自动迁移。

### 图片执行配置与切换

A 使用 `MIO_GENERATIONS_ENABLED=true` 和绝对持久目录 `MIO_GENERATIONS_DATA_DIR`；身份、媒体数据库、COS 及 provider master key 仍须配置。先迁移 assets，再显式执行 `pnpm generations:migrate --apply`（本地为 `pnpm migrate:dev generations --apply`）。历史任务及输出原表继续使用；没有 A 执行记录的旧 B 任务只读查询，不被 A 重新提交。内部密文、上游 ID、执行阶段和文件定位不进入公开视图。

切换沿[常驻环境](../local-environments.md#图片生成迁移与切换)先暂停新提交、排空并对账旧任务/outbox/MQ/B journal 和未确认上传，再停旧图片执行器、启动 A 并恢复接单。未对账 unknown、恢复数据缺失、存储权限不足阻止切换。A 接过新任务后先对账新任务，不能直接交旧 B 重跑。成功 COS/DB 对账后清理已确认临时图。进程在已完成提交后中断时，后台按确切完成检查点和 COS 输出补清；只处理全部完成且尝试键无歧义的文件，清理可幂等续接，失败项分页推进并后续回访。失败、部分完成与未知检查点保留供对账。同步图片的本地存储故障按任务处理，后续提交仍可受理。

跨任务的 Worker 容量、占槽历史和动态调限统一收口至[管理后台 HTTP 契约](admin.md)的 `/api/v1/admin/compute/*` 纯 JSON 接口，由超级管理员通过独立前端 `mio-admin-web` 使用。本人任务接口和结果归属规则不变。
