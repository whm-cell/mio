# 计算任务协议 v1 与 Worker 恢复边界

本协议约束 A/B 之间经 RabbitMQ 传输的视频转码命令/结果，以及只读视频媒体探测命令/结果。`transcode.request` 与 `transcode.result` 的 v1 身份、字段和行为保持兼容；`video.probe` 是独立的 v1 消息类型，不启动转码、不生成视频，也不携带供应商凭据或媒体字节。云端图片生成、查询和物化恢复已迁入 A，由 PostgreSQL 持久任务和 A 的专用恢复目录承接。[图片 HTTP 契约](../../apis/compute.md#post-apiv1computeimages) · [图片迁移变更](../onelink-image-generation/changes/image-generation-in-a/change.md)

本页是经本期协调审阅的 P3/P4 v1 实施边界；双方以它对齐，改变消息、身份、数据或副作用边界须重新核对。协议冻结不表示源码、云权限、消息或结果已经交付。需求和资源限制见[本期 PRD](prd.md)，服务边界见[设计](design.md)。共享包为 `@mio/compute-contracts`，源码入口为 `contracts/compute/src/index.ts`，构建生成 `dist/index.js` 与 `dist/index.d.ts`；A/B 不导入对方内部模块。

## 消息与身份

消息为 UTF-8 JSON，消费者在解析前拒绝超过 8192 字节的 body；`version` 必须为整数 `1`，未知版本、未知字段、无效 UUID、超限字符串和不符合当前类型的字段拒绝处理。所有 ID 为小写 UUID v4。`messageId` 在同一条消息重发时不变；不同事件使用不同 ID。仅消息本身不授予用户权限。

命令使用 `type: "transcode.request"`，字段如下：

```json
{
  "version": 1,
  "type": "transcode.request",
  "messageId": "<command-id>",
  "jobId": "<job-id>",
  "attemptId": "<attempt-id>",
  "attempt": 1,
  "profile": "mp4-h264-aac-720p24-v1",
  "input": {
    "assetId": "<asset-id>",
    "key": "mio/raw/<asset-id>/<raw-id>",
    "sizeBytes": 123,
    "etag": "<opaque-cos-etag>"
  }
}
```

A 从登录会话取得 owner，按 owner 查询已登记资产；HEAD 该 raw 键，核对大小与数据库，持久冻结 **raw 实际 ETag** 后才把它写入任务快照。不能把 staging 的 ETag 推断为 raw ETag。`sizeBytes` 为 1 至 1073741824；ETag 原样保留但限制长度和控制字符。B 只接受固定 profile 和上述严格键结构，使用条件 GET 校验 ETag，流式核对实际字节上限与声明大小；不能接收任意 URL、桶、命令、路径或来自用户的 owner。对媒体内容用 ffprobe 核对时长不超过 1800 秒，不能凭 MIME 或扩展名认定内容。

结果使用 `type: "transcode.result"`，公共字段为 `version`、`type`、`messageId`、`commandId`、`jobId`、`attemptId`、`attempt` 和 `state`；`commandId` 是对应命令的 messageId，`attempt` 为 1 至 3。`state` 为 `running`、`succeeded`、`failed` 或 `unknown`。running 不包含 output 或 errorCode；failed 与 unknown 必须带枚举 `errorCode` 且不含 output，不带上游错误栈、文件路径或秘密。可重试与否由 A 的固定错误分类决定，不能由 B 自授：

- failed：`INPUT_INVALID`、`INPUT_TOO_LARGE`、`INPUT_TOO_LONG`、`INPUT_CHANGED` 直接终止；`TRANSCODE_FAILED`、`EXECUTION_TIMEOUT`、`STORAGE_FAILURE`、`WORKER_INTERRUPTED`、`OUTPUT_INVALID` 在 attempt 小于 3 时由 A 创建下一 attempt，否则终止。
- unknown：`PROCESS_UNKNOWN`、`UPLOAD_UNKNOWN`、`OUTPUT_MISMATCH` 均保持待对账；journal 无法持久写入时不确认消息、停止消费并告警。上传是否成功未知时不能冒称 `STORAGE_FAILURE` 后自动重算。

succeeded 另含 `output: {key, sizeBytes, etag, sha256}`，键严格等于 `mio/derived/<jobId>/<attemptId>/result.mp4`，`sizeBytes` 为 1 至 1073741824，SHA-256 是小写 64 位十六进制。B 对输出及未知上传恢复的 GET 流式执行同一上限，再持久记录最终文件大小与 SHA-256；PUT 传内容校验及 SHA-256 元数据，完成后 HEAD 获取 derived 对象的实际 ETag。A 在登记前 HEAD 该对象，核对 key、实际长度、ETag 与 SHA-256 元数据，并从本地 job 事实取得 owner。HEAD 核对元数据不等同重新读取并计算全部对象字节。A 不以消息内的 owner 或 URL 决定资源归属。结果资产与 job 终态在同一 PG 事务发布；由既有媒体域作增量迁移，保留原数据。

## 只读视频媒体探测 `video.probe` v1

`video.probe` 仅对 A 已准备的私有 COS staging 媒体执行限时字节校验、MP4 容器及媒体包检查和视频帧抽检。解码帧丢弃，探测全程只读。字段集严格封闭；身份为 `(jobId, outputIndex, attemptId, attempt)`，`outputIndex` 为 0–15，`attempt` 为 1–3。`source.stagingKey` 必须精确是 `mio/staging/video/<jobId>/<outputIndex>/<attemptId>.media`；不接收 URL、bucket、命令行、本机路径、媒体字节或供应商凭据。`source.sizeBytes` 限为 1 至 1073741824；`etag` 为最长 256 且不含控制字符的原样值；`sha256` 为小写 64 位十六进制。

```json
{
  "version": 1,
  "type": "video.probe",
  "messageId": "<message-id>",
  "jobId": "<job-id>",
  "outputIndex": 0,
  "attemptId": "<attempt-id>",
  "attempt": 1,
  "source": {
    "stagingKey": "mio/staging/video/<job-id>/0/<attempt-id>.media",
    "sizeBytes": 12345,
    "etag": "<opaque-cos-etag>",
    "sha256": "<lowercase-64-hex-sha256>"
  }
}
```

B 使用本地已固定的私有 bucket，先 HEAD 完整 key 核对 size/ETag/可用的 SHA-256 元数据，再用条件 GET `If-Match: <etag>` 流式下载到 worker 受限临时目录（目录 0700，文件 0600）。实际流的 size/digest 与消息完全一致后才开始媒体检查。下载和所有媒体检查共用 300 秒本地 AbortSignal 上限，取消时销毁流/子进程并清除这个 UUID 推导的临时文件。FFprobe 和 FFmpeg 使用固定参数直接读取该本地文件，协议仅允许 `file`，解复用仅允许 `mov`，禁用外部媒体引用。元数据 JSON 限 64 KiB，各子进程的错误输出限 256 KiB。

B 检查实际 `ftyp` 品牌和 MP4 顶层 box 边界，要求完整的 `moov` 和非空 `mdat`，拒绝主品牌为 QuickTime 或 3GP/3G2 的文件。B 按 `media.probe` 相同的规则选择首个非附图视频流，按该流的实际索引解码；只有封面的音频文件判为无视频。B 流式扫描媒体包并拒绝损坏标志或读失败。若 `mdat` 声明延伸至文件结束，或最后一个分片声明后缺少媒体载荷，B 按轨道核对原始样本表和可见分片声明中的音视频样本数；例如 PCM 合并进同一初始媒体包的样本按采样数累计。

定点解码须取得选中视频流的开头帧，再从可寻址的尾部位置解码至结束，取得达到该流最后一个显示时间戳的实际帧。音轨更长、可变帧率或分片封装时，尾帧判断仍按所选视频流。探测覆盖文件中可见的容器边界、包读取以及上述两处视频解码。顶层分片索引 `sidx` 声明的字节范围须全部落在实际文件内。

成功回执为 `type: "video.probe.result"`，必须原样回传 commandId、jobId、outputIndex、attemptId/attempt 和完整 source 身份。`media` 包含已验证的 `container: "mp4"` 及 `videoCodec`/`width`/`height`/`durationSeconds`/`hasAudio`/`audioCodec`。宽高使用与 `media.probe` 一致的显示尺寸算法，对选中视频流应用 SAR 和旋转后取最近的整数，返回 1–65536 的安全整数。时长为有限正数且不大于 1800。源 sizeBytes 和 sha256 留在 `source` 中，作为实际流校验后的值。错误回执只使用 `SOURCE_INVALID`/`SOURCE_TOO_LARGE`/`SOURCE_CHANGED`/`PROBE_FAILED`/`EXECUTION_TIMEOUT`/`STORAGE_FAILURE`/`WORKER_INTERRUPTED`，不包含 COS 响应体、本机路径、stack 或凭据。回执可因 RabbitMQ 重投重复；A 按完整身份幂等并拒绝过时 attempt，B 不保存该读操作的跨重启 journal。

普通与启用观测的 B 都有独立探测命令消费通道。探测与独立音频检测和通用媒体探测共用 `total`/`probe` 准入与相应 HOLD，转码使用 `total`/`encode`。原视频命令通道保留对已路由探测的严格解析和分发，以便迁移后排空。一个 Worker 上在途的相同探测命令只操作一份本地临时文件，各投递在同一结果获确认后 ACK。相同 `messageId` 携带不同内容时按冲突拒收。

### `video.probe` 路由的同步要求

继续使用 `version: 1`。部署者将 `mio.compute.commands.v1` 交换机的 `video.probe.v1` 路由切换到专属持久队列。A 在同一结果队列收到 `video.probe.result.v1`。部署按顺序暂停生产者、确认新绑定、解绑历史路由、启用 B 的专属消费后恢复 A。发布使用 `mandatory`，缺少有效绑定时返回上游错误并保留重试现场。见[独立视频探测队列迁移](../../integrations/rabbitmq.md#独立视频探测队列迁移)。

## 路由、回执与状态

视频转码和独立探测使用持久 direct exchange 和 quorum 队列。[部署拓扑](../../../scripts/service/compute-broker-topology.ts)

| 路由         | 交换机                        | Routing key                | 队列                                      |
| ------------ | ----------------------------- | -------------------------- | ----------------------------------------- |
| A 发转码命令 | `mio.compute.commands.v1`     | `transcode.v1`             | `mio.compute.commands.v1`                 |
| A 发探测命令 | `mio.compute.commands.v1`     | `video.probe.v1`           | `mio.compute.video.probe.commands.v1`     |
| 命令死信     | `mio.compute.commands.dlx.v1` | `transcode.dead.v1`        | `mio.compute.commands.dlq.v1`             |
| 探测命令死信 | `mio.compute.commands.dlx.v1` | `video.probe.dead.v1`      | `mio.compute.video.probe.commands.dlq.v1` |
| B 发转码结果 | `mio.compute.results.v1`      | `transcode.result.v1`      | `mio.compute.results.v1`                  |
| B 发探测结果 | `mio.compute.results.v1`      | `video.probe.result.v1`    | `mio.compute.results.v1`                  |
| 结果死信     | `mio.compute.results.dlx.v1`  | `transcode.result.dead.v1` | `mio.compute.results.dlq.v1`              |

两侧的发布和消费使用独立连接。消息以 persistent、JSON content type、mandatory 与 publisher confirm 发布。B 的转码和独立探测分别使用各自消费通道，未配置 Worker 观测时各自 `prefetch=1`，配置后各自 `prefetch=32`，并经[独立 Worker 共享槽](../../../compute/README.md#worker-观测与调限)限制实际准入。A 的结果消费使用 `prefetch=4`，关闭连接前排空在途结果处理及 COS HEAD 核验。旧图片消息若投到视频队列，按非法命令处理。

A 在一个 PostgreSQL 事务写入视频 job 与 outbox，落库后触发 `wakePoll()`，合并并发唤醒，每轮认领并发布最多 10 条命令。Broker 故障后的重试从 1 秒起指数退避，最多 30 秒。结果消费者成功注册且同一 Broker 完成当轮 outbox 检查和发布后恢复初始退避。相同 owner/requestId 和输入返回原 job，输入冲突返回 409。收到发布确认且消息未退回时才将 outbox 标为已送达。B 在 journal 中持久化结果事件后发布，并在完成对应结果的确认后 ACK 命令。A 验证结果并提交 inbox 去重、资产及状态后 ACK 结果。连接中断后按稳定 messageId 幂等重投。

视频任务状态为 accepted、queued、running、succeeded、failed。A 对 jobId、commandId、当前 attemptId 与 attempt 序号做一致核对，以数据库条件更新；running 不能覆盖终态，旧 attempt 的 running、failed 或 succeeded 均不回退或重试当前任务。unknown 不伪装失败或成功，保留待对账且不自动增加 attempt。终态后重复同事件无副作用。`mio_compute_jobs` 的 `accepted`/`queued`/`running` 与 `mio_media_jobs` 的未终态合计每用户最多 10、全局最多 500。新增活动任务在同一 PostgreSQL 事务内先取既有准入锁，再核对幂等请求与合计配额。活动中的原任务重试复用名额，图片使用独立配额。

消息由独立 broker 身份隔离：A 可发布命令和消费结果，B 可消费命令和发布结果；限制 exchange/queue/vhost 权限，远程链路使用 TLS。发布者必须设置 AMQP `userId` 为自己的专用身份，消费者要求该属性存在且等于预期，禁止授予 `impersonator`；RabbitMQ 只在该属性存在时验证它与连接身份一致。消费者还须核验本地 attempt，不能信任正文的 worker 名；凭据泄露后的伪造不由字段格式单独解决。

quorum 的可靠死信转发不能沿用默认 at-most-once：源队列需显式配置 `dead-letter-strategy=at-least-once`、`overflow=reject-publish`、目标 DLX 和必要 feature flag，验证目标不可用时源队列保留待转发消息。把策略降为 at-most-once 或 drop-head 可能删除尚未确认的死信，恢复和运维不得静默降级。

## 通用媒体处理与 Worker 观测协议

通用媒体使用共享包中 `MEDIA_PROFILE = "standard-media"` 及 [16 种操作的参数和资源类定义](../../../contracts/compute/src/media-types.ts)。请求包含 `requestId`、`operation`、有序不重复的 `inputs` 和严格的 `parameters`。沿 wire 原始 UTF-8 字节核对 256 KiB 上限，并在解码时拒绝非法 UTF-8；输入最多 64 个，内部输入快照冻结对象键、大小及 ETag。媒体操作不接收用户指定的对象键、URL、任意路径或命令。

独立消息的 `version` 为整数 `1`。`media.request` 以 UUID `messageId`、`jobId`、`attemptId`、`attempt` 和 `profile` 绑定快照。`media.control` 以独立 `messageId`、`jobId`、`attemptId` 和 `action` 表达 `cancel` 或 `recover`。`media.result` 带原 `commandId`、任务/尝试身份及状态 `running`、`succeeded`、`failed`、`reconciling` 或 `cancelled`。`running` 只附合法阶段和 0–1 进度；`succeeded` 只附 2 MiB 内的 SHA-256 manifest 描述；`failed`、`reconciling` 只附对应错误枚举。manifest 最多 4096 个对象，`name`、`key`、摘要、长度与 `mio/media/<jobId>/<attemptId>/` 归属都须核对。详细业务边界见[通用媒体处理设计](media-compute.md)。

通用媒体 Worker 启动时读取 `MIO_COMPUTE_FFMPEG_THREADS`，未设置时取 4，值必须为正整数。输入和编码的 `-threads`、`-filter_threads` 与 `-filter_complex_threads` 均使用该值。此配置不参与在线调限，也不限制进程总线程数或 CPU 占用。

B 上传通用媒体产物和最后的 `manifest.json` 时，按 [COS 契约](../../integrations/cos.md)指定 `private` ACL、`Content-MD5`、`x-cos-meta-sha256` 与 `x-cos-forbid-overwrite: true`。首次 PUT 和补传收到 HTTP 200 和有效 ETag 后，用一次 HEAD 核对长度、SHA-256 元数据与该 ETag，三项一致即确认，无需回读。ETag 只关联本次上传的对象。缺少有效回执或核对不符时不得确认。

B 对 `UPLOAD_UNKNOWN` 沿原 attempt 串行核对未确认的上传意图，先等待本进程同键 PUT 结束再 HEAD 原键。

- 对象存在时，核对长度与 SHA-256 元数据，再用 HEAD 的 ETag 作 `If-Match` 条件 GET，全量校验字节长度和 SHA-256。首次上传或补传遇 409 时同样执行 HEAD 和条件 GET。
- 只有 HEAD 返回 404、未取消且同批无 `rejected` 时才重读本地输出。长度和 SHA-256 须与原意图相符，按重算的 MD5 在 PUT 前再次检查取消和中止信号，禁止覆盖地补传原键。已有确认回执直接复用，未开始的产物继续上传，manifest 始终最后提交。缺失本地输出或摘要冲突进入 `OUTPUT_MISMATCH`。网络故障、5xx、超时或写入仍未知时保留意图与本地文件。
- PUT 收到 400、401、403 或 404 时持久记录 `rejected`。任务已取消或有明确拒绝时，不再发起 PUT。对其余意图仍核验已有对象，暂存 HEAD 404 的产物名，整批核清后在同一 journal 事务中移除缺失意图并写入终态。取消优先结算为 `cancelled`，否则明确拒绝结算为 `failed(EXECUTION_FAILED)`。中途核验失败保留未决意图。确认发布终态后清理本地目录。

B 进程启动时立即对账。每 60 秒先清理过期终态目录，再检查未取消、无明确拒绝、无未知进程且未被占用的 `reconciling / UPLOAD_UNKNOWN` 任务。按 1、2、5、15、30 分钟退避，到期后的首次维护执行恢复。每个 attempt 最多自动恢复五轮，达到上限保留现场。计数只保存在进程内，MQ 重连和命令重投仍排空待发布事件，不绕过已有退避。显式 `recover` 重置退避并立即对账。单次存储故障不触发 MQ 重连，已发布终态的本地目录暂忙时留待下轮清理。

上传错误事件 `MEDIA_UPLOAD_FAILED` 仅记录任务和尝试 ID、受控相对产物名、阶段（`put`、`head`、`verify`）、错误码与类型、HTTP 状态和请求 ID，不记录完整对象键、URL、签名、凭据或响应正文。条件 GET 的 412 按 `OUTPUT_MISMATCH` 处理并保留可用的请求 ID。`MEDIA_UPLOAD_TIMING` 仍只记录耗时。

`media.encode`、`media.probe`、`media.control` 绑定既有命令交换机，`media.result` 绑定既有结果交换机，目标队列分别为 `mio.compute.media.encode`、`mio.compute.media.probe`、`mio.compute.media.control`、`mio.compute.media.results`。每条队列有专属 `.dlq`，死信沿既有方向的 DLX 可靠转发。`media.probe`、`scenes.detect` 和 `audio.waveform` 使用 probe 槽，其余使用 encode 槽。B 的单路转码和音频检测从同一进程内的 `total`、`encode`、`probe` 计数准入，占用保持至收尾，默认与最低部署硬上限为 `2/1/1`。各分类与总上限分别约束。

Worker 控制使用 `worker.limits.command.<instanceId>` 绑定到对应实例的独立命令队列。`worker.telemetry` 结果路由同时承载 `worker.telemetry` 和 `worker.limits.result` 两种消息。两类回报均有 `instanceId`、`bootId`、`bootSequence`、`sequence` 和采样时间；遥测可携带实际执行身份、类别、占槽、待槽、HOLD 和事件。调限命令包含正整数 `revision`、操作者、请求时间和三维上限，回报绑定 `commandId` 及所处理的 `revision`。`applied` 的 `reason` 为 null，`rejected` 的 `reason` 使用枚举。Worker 协议消息以原始 UTF-8 字节计最多 64 KiB。发布与接收仍需 AMQP 身份校验，实例归属由实际接收方与部署身份核对。详见 [RabbitMQ 契约](../../integrations/rabbitmq.md#拓扑与权限)。

独立视频探测的遥测执行身份使用 `protocol: "video.probe.v1"`、命令的 `jobId` 和 `attemptId`、`inspectionId: null`、`resource: "probe"` 与 `slots: 1`。进入待槽、取得和释放来自实际准入，阶段记录下载、探测和收尾。

[通用媒体 HTTP](../../apis/compute.md#通用媒体处理)使用单独的媒体结果消费者，按发布顺序处理进度与终态。B 的媒体 encode、probe 和 control 各有自己的预取为一的通道。连接中断撤回该轮尚未占槽的等待并保留原任务身份，重新投递可继续原 attempt。待对账的早期副作用由同一 journal 接管。恢复已有输出占用同类容量，无需启动 FFmpeg。运行时遥测采集与持久调限的实现见相应开发单元。

## 历史图片链路

迁移前，A 经 outbox 将 `image.request`、`image.query`、`image.recover` 以 `image.v1` 路由到 `mio.compute.image.commands.v1`，B 独立消费并以 SQLite journal 记录执行和物化。旧图片队列、DLX/DLQ 与 B 额外的图片读取权限需要在切换时对账和显式退役。切换先暂停新提交并盘点旧 PG/outbox、队列消息、消费者、B journal 与尚未确认的图片上传，再按证据处理未排空的记录。历史任务数据与恢复原件继续保留。[图片生成切换步骤](../../local-environments.md#图片生成迁移与切换) · [历史验收记录](complete/report.md#image-io-concurrency)

## B 的持久 journal 与未知结果

首期单实例 B 将 SQLite journal 保存在独占持久卷 `/var/lib/mio-compute/journal.sqlite3`，使用 WAL 和 FULL 同步；该卷同时持有尚需恢复的输入、输出文件。启动须核对实例身份和现有 journal，缺失或损坏时停止消费并对账，不能自动当成新 worker。保留卷与数据库、WAL/SHM 的一致性；本地临时路径不得来自消息。SQLite 同步写的延迟、锁及损坏恢复须在目标环境验证。

B 每轮在 5 秒内建立消费和发布两条 AMQP 连接、通道及预取设置。收到停止信号时终止尚未完成的建立和重连等待。连接可用后，停机先停止接纳新命令，等待已接纳的 handler 和正在运行的 journal 对账完成。随后关闭 AMQP 连接，等待关闭回执最多 5 秒。

每个 attempt 在启动 FFmpeg 前持久写 launch intent，并且同一 attempt 最多 spawn 一次。A 最多创建三个 attempt；保守记账可能在 intent 已写但尚未证明 spawn 时消耗一次，不承诺恰好执行三次。`PROCESS_UNKNOWN` 时对应的 encode 类进入 HOLD，包括同类新命令与重投，直到确认旧 FFmpeg 已终止。独立的 probe 类保留自己的名额。已保存的旧 output 仍可按原键核验和恢复上传，这些对账操作计入容量且不重新启动 FFmpeg。若 journal 已持久记录 PID，须核对同一宿主、boot 和进程命名空间，并确认该 PID 不存在；PID 仍存在或身份无法核对则继续 HOLD。若崩溃发生在 PID 落盘前，只能由可证明覆盖该进程的隔离运行时记录或人工核实；worker 或容器重启自身不能当作进程已结束的证明。确认后才能报告 interrupted，由 A 决定是否创建下一个 attempt。

每个视频 attempt 使用上述固定 derived 键。B 先持久化输出文件、长度和 SHA-256，再发带禁止覆盖头的 PUT；成功或结果未知后均 HEAD 同一键。上传结果未知且对象存在时 GET 同一键、流式重算 SHA-256 和长度再认领；不存在时仅用已持久输出重传同一键。同一进程中若 SDK PUT 因本地等待超时而仍未结束，对账须等待该请求真正结束，不能同时再次查询或写同一键；进程崩溃后只能按同键和摘要重新核验，不能声称旧请求已取消。对象内容不匹配、旧进程仍可能写入或本地输出丢失时保持 unknown，不无条件重新计算或更换键。unknown 事件持久并确认发布后可以 ACK 命令，但 journal 和必要本地文件必须保留；B 启动及有界定时对账可继续同一 attempt，解决后发布新的稳定事件，不能依赖已 ACK 消息再次投递。对账与命令重投共用 journal 排他控制，每次最多处理一个 attempt，定时扫描和失败退避须有界，不能并发对同一键恢复。

定期对账可持续较长时间，因此 B 开始对账前同步关闭新命令入场、排空已接纳的 handler，再关闭该次 consumer channel；不能让已投递的新命令在对账锁后等待而消耗其 ACK 期限。关门后迟到的投递不进入 Worker、不创建 attempt 或启动计算，也不 ACK；关闭该旧 channel 后由 broker 重排。旧 channel 的迟到回调不得在新 channel 上应答或误触发重连。publisher 使用独立连接及 channel；对账结束且进场条件满足后新建 consumer channel 并重新订阅。存在 `PROCESS_UNKNOWN` 或磁盘背压时继续暂停订阅，直到相应条件恢复。

结果终态与结果事件已持久化、发布确认且未退回后，可依据 journal 幂等清理本次 worker 本地文件，然后派发命令 ACK；无论进程在清理、ACK 派发或 journal 更新之间何时退出，重启和重投都能从持久终态重放结果或 ACK，清理也可重复。AMQP 消费者 ACK 没有服务端确认，派发与 broker 实际收到不能当作与 SQLite 原子提交；持久标记不能声称 broker 已收到。unknown 状态的必要文件仍须保留；登记的 COS 原件与成品不自动删除。

B 独占持久目录的初始总预算为 10 GiB，所在文件系统至少保留 2 GiB 空闲；计算入场前检查本目录已有占用和剩余空间，运行中持续检查。触及阈值停止新工作，按实际情况终止或等待在途执行，保留 journal 和仍需对账的文件；不能为了腾空间删除已登记 COS 资产或丢失 unknown 证据。这是本机初始护栏，须按实际负载验证，和 RabbitMQ 存储预算分开。

单路视频转码的每次 attempt 从取得输入到生成并提交结果按 60 分钟总预算停止新工作。该链路 FFmpeg 的输入/编码 `-threads`、`-filter_threads` 与 `-filter_complex_threads` 参数固定为 2，并非进程总线程数或 CPU 硬上限。单次上传对账另有最多 60 分钟预算，SDK 的 60 秒连接或空闲超时不是整个 1 GiB 流传输的总期限。75 分钟 broker ACK 超时为恢复余量。若结果无法确认，保留 journal/outbox 并容许重投，不能把本地超时当作消息或 COS 副作用已取消。正常、超时、断线、重启、重复和异常来源须分别经真实入口验证。
