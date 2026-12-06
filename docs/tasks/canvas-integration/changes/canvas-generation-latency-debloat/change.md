# 画布生成与媒体物化链路去防御提速

```mio-change
{"version":1,"type":"adjustment","section":"跨期接口约定"}
```

## 背景、实证基线与已采纳拍板

2026-12-06 对自由画布“生图／改图／生视频／配音／裁剪抽帧／文本”端到端调用链做代码审计、前端性能复现与本地开发库（`mio_assets_dev`／`mio_dev`，2026-12-02 至 2026-12-04 样本）毫秒级对账，并经独立反方盲审确认：在不更换模型与供应商的前提下，上游推理仍占长任务主导耗时，但**模型推理之外的确定性等待、全账号锁竞争、重复 COS 往返与前端盲轮询重绘**存在显著可压缩空间。

### 实测基线（主仓 `main@f874e24`，前端 `feat/frontend_V2.0@99666e3`）

| 路径与样本                                          | 总耗时（库内）    | 已证实的非推理主要损耗                                                                                                                                                                                                                                                              |
| --------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `video.trim`（1 次，`8dc58edb`）                    | `3.396s`          | 媒体任务本身 `1.345s`，**画布盲等结算 `1.962s`（占 58%）**。                                                                                                                                                                                                                        |
| `audio.generate`（1 次，`60c7823c`）                | `3.191s`          | 原生 TTS + 探测 `2.072s`（含 3 次冗余 `COS HEAD`），**画布盲等结算 `1.091s`（占 34%）**。                                                                                                                                                                                           |
| `video.generate`（4 次成功，522–783 KB 小视频）     | `107.8s – 184.6s` | 拿回上游结果后仍耗时 **`6.215s – 15.573s`**；以画布单 `eca97441`（653 KB）为例：A 下载/刷盘/上传 staging/HEAD `4.478s` + B HEAD/重下 `0.754s` + B 4 进程探测 `0.409s` + A copy/HEAD/落库 `0.841s` + 画布盲等 `1.222s` = **`7.716s`**；单参考图受理至提交由 `0.034s` 增至 `0.773s`。 |
| `image.generate`（4 次成功，`image-kling-v3-omni`） | `21.96s – 279.9s` | `279.889s` 样本含 `253.128s` 人工恢复空档；异步生图 42.8s 轮询与全像素解码已在 [image-async-polling-debloat](../../../onelink-image-generation/changes/image-async-polling-debloat/change.md) 收口，余下画布盲等 **`0.683s – 1.473s`** 与多参考图串行 COS 读取。                    |
| 画布前端大画布与多历史节点                          | 局部复现          | 每节点重扫全图保护（1000 节点 `9.42ms → 0.028ms`，已在前端工作区局部优化未提交）；每 1.4s 轮询无条件造新 `nodes` 重绘全画布；完工串行 `GET /results` + `POST /assets/resolve`。                                                                                                     |

### 已采纳推荐决定（`1-A / 2-B / 3-A`）与显式保留红线

1. **决策 1（选 A — 保持 Worker B 探测深度）**：保留 `compute/src/adapters/media.ts` 现有 `requireMp4File` + `ffprobe` + 首尾帧解码，仅移除 Worker B 读前冗余 `COS HEAD`（切换为 `#readMedia` 同款 `cos.getObject` 监听 `'response'` 头校验）。
2. **决策 2（选 B — 视频参考图单次条件 `Range GET`）**：当 `asset.raw_etag`（准入）或 `expected`（出站）已提供 ETag 且 `size >= 2` 时，合并 `HEAD + Range GET` 为单次带 `If-Match` 的 `readPrefix`（同波修复 `src/integrations/cos.ts` 缩容误报 503，并同步更新 [计算 API](../../../../apis/compute.md#post-apiv1computevideos) 与 `tests/generations/video-http.test.ts`）；旧上传 `raw_etag === null` 或 `size < 2` 仍回退 `HEAD`。
3. **决策 3（选 A — 保留视频上游 5 秒轮询节拍）**：维持 `VIDEO_EXECUTOR_QUERY_INTERVAL_MS = 5000` 及租约接管窗口契约不变。
4. **经盲审否决砍除的真实保护（显式保留）**：
   - 保留视频 `staging → Worker B 探测 → COS COPY → raw` 架构（`contracts/compute` 强校验 `stagingKey` 格式，且 `rememberAssetObjects` 仅销户清理，直写 `raw` 会导致探测拒收的 512 MiB 视频在 COS 永久泄漏）；
   - 保留 `video/<jobId>` 新建目录时的 `syncDirectory(videoDirectory)`（仅将 `syncDirectory(dataDirectory)` 移至启动 1 次，同任务多输出不重复刷父目录）；
   - 不引入 SSE 推送基建（前端改用短任务阶梯短轮询即可收敛至 ~0.3s）；
   - 不跳过前端完工 `GET /nodes/{id}/results`（必须读取权威 `outputVersion` 与 `currentResultId`）。

> 本文件交付规划与冻结契约；文档落地不代表代码已实施或已接受，实际编码须在隔离工作区建档并遵循[当前任务的生命周期](../../../../coordination.md#当前任务的生命周期)与[规划交付要求](../../../../coordination.md#规划交付要求)完成验证与交付。

---

## 本期开发单元与 C0/C1 安排

后端两个单元（U1、U2）落在 Mio 仓库隔离分支 `codex/canvas-generation-latency-debloat`；前端单元（U3）落在独立前端仓库 `feat/frontend_V2.0`。U1/U2 与 U3 **不改变任何画布对外 HTTP 响应结构**，零接口破坏依赖，可并行或顺序交付。

### 单元 U1 · 画布调度无锁快路径、四路完工唤醒与视频受理去重拉正文

- **范围**：`src/canvas/execution-contracts.ts`、`src/canvas/execution-worker.ts`、`src/canvas/execution-store.ts`、`src/canvas/prepare-execution.ts`、`src/canvas/store.ts`、`src/plugin.ts`，以及 4 个原生下游的事务后完工回调入口（`src/generations/image/store.ts`、`src/generations/video/execution-store.ts`、`src/audio/jobs/execution.ts`／`store.ts`、`src/compute/media/service.ts`／`store.ts`）。
- **非目标**：不改画布 HTTP 路由／状态码／响应体，不新增任务状态表或 Redis 锁，不触碰 `text-worker.ts` 流式取消语义。
- **C0 冻结契约与前置决定**：
  1. **无锁快路径精确门控**：`ExecutionRow` 补 `recovery_until: Date | null`。仅当 `row.recovery_checkpoint === null && row.status === 'running' && row.downstream_id !== null && outcome.status === 'running' && outcome.downstreamId === row.downstream_id && outcome.outputs.length === 0 && outcome.canRecover === row.can_recover && outcome.errorCode === row.error_code && (outcome.recoveryUntil?.getTime() ?? null) === (row.recovery_until?.getTime() ?? null)` 全部成立时，跳过 `settleExecution` 与 `lockAssetOwner`，仅走带 `lease_id` 与闭号屏障校验的 `deferExecution(store, row, 1)`（表上 `mio_closed_account_write` 触发器兜底闭号拦截）。任何恢复检查点非空、存在部分输出或字段变化均照常走 `settleExecution`。
  2. **四路下游统一唤醒与部分索引命中**：
     - 触发点必须覆盖：图片（`terminal`、`settleOutputs` 终态及新部分输出）；视频（`terminal`、`settleInvalidRoute`、`receive` 中 `waiting === false && submitting` 转 `unknown`）；音频（`publish`、`defer` 终态或可恢复 `materializing`、`cancel`、过期租约 `claim`）；媒体（`accept` 终态或 `reconciling`、`cancel`）。
     - 回调在各存储事务提交之后以**即发即忘（`.catch(() => {})`）**执行（兼容音频独立库及停机关闭池），且闭包延迟读取 `canvasExecutions`／`canvasMediaExecutions`（兼容 `src/plugin.ts` 启动装配顺序）。
     - 唤醒 SQL 必须带 `operation = ANY($1::text[])` 命中既有部分索引 `mio_canvas_executions_operation_due`：
       `UPDATE mio_canvas_executions SET run_after = now() WHERE operation = ANY($1::text[]) AND status IN ('queued','running') AND downstream_id = $2`（并保留闭号过滤）。
     - 在 `startExecutionReconciler` 内以轻量内存 `Set<string>` 记录 `wokenDownstreamIds`：若唤醒撞上同一 `downstream_id` 正在执行中的旧 lease，本轮快路径 `deferExecution` 见命中该集合即立刻以 `0s` 释放并重认领，不白等 1 秒；原 1 秒定时器保留为丢通知兜底。
  3. **有限并发与连接池保护**：`startExecutionReconciler` 改为有界并发（单调和器上限 `2`，`CanvasStore.pool` `max` 由 `5` 调至 `10`，避免同账号多 `settleExecution` 竞争 `lockAssetOwner` 饿死 HTTP），`run()` 始终在无 DB 事务外执行，`close()` 等待 `Promise.allSettled([...active])`，认领异常加退避防空转。
  4. **视频事务内轻读上游**：`readExecutionSources` 新增可选参数 `includeText = true`；`createExecution` 的 `video.generate` 分支传 `false`（SQL 返回 `NULL::text AS text`，保留 `nodeId`、`resultId`、`outputVersion`、`granted` 与 2 MiB `oversized` 校验；`mio_canvas_results` 不可变）。
- **C1 实施顺序**：`ExecutionRow` 与 `readExecutionSources` → `execution-store.ts`（`wakeDownstream`）与 `execution-worker.ts`（无锁快路径 + 并发 + 租约竞态吸收）→ 四路原生 Store 回调与 `plugin.ts` 装配 → 隔离 PG 测试。
- **验收与接受条件**：
  - 模拟图片／视频／音频／裁剪 4 类下游在画布 `run_after` 未来 1 秒窗口内完工，画布结算在 `< 250ms` 内完成（含撞上活动 lease 竞态场景）；
  - `running` 无变化轮次不调用 `lockAssetOwner`、不改 `updated_at`，但 `recovery_checkpoint` 非空或异步多图部分输出必走 `settleExecution`；
  - 视频受理第二遍 `readExecutionSources` 仍准确触发 `UPSTREAM_RESULT_CHANGED`、`UPSTREAM_RESULT_REQUIRED`、`CANVAS_EXECUTION_SNAPSHOT_TOO_LARGE` 与 `CANVAS_GRANTED_MEDIA_READ_ONLY`；
  - 多节点并发提交与关停排空无连接池超时与泄漏。

---

### 单元 U2 · 原生媒体 I/O 瘦身、Worker B 去冗余 HEAD、`VIDEO_STEP` 观测与 Kling 视频在途态对齐

- **范围**：`packages/foundation/src/logging.ts`、`src/integrations/cos.ts`、`src/generations/video/{media.ts,inputs.ts,runner.ts,service.ts}`、`src/generations/image/runner.ts`、`src/audio/jobs/execution.ts`、`src/integrations/onelink/video/response.ts`、`src/plugin.ts`、`compute/src/adapters/cos.ts`、`compute/src/audio-worker.ts`、`compute/src/worker.ts`、`docs/apis/compute.md`。
- **非目标**：不改视频 `staging → probe → COPY → raw` 架构、不改 `contracts/compute` v1 协议、不减 Worker B MP4 首尾帧解码深度（决策 1-A）、不改视频 5 秒上游轮询间隔（决策 3-A）、不碰 `harness.config.json` 与护栏放宽。
- **C0 冻结契约与前置决定**：
  1. **基础日志白名单扩展**：在 `packages/foundation/src/logging.ts` 的 `LogContext` 与 `safeContext` 增加可选非负整数字段 `outputIndex`、`probeMs`、`cosCopyMs`（复用已有 `jobId`、`queryAttempt`、`queryOutcome`、`queryMs`、`downloadMs`、`downloadTtfbMs`、`downloadBodyMs`、`cosPutMs`、`totalBytes`），严禁任何自由字符串、URL、对象键或凭据；改完后重建 `@mio/foundation`。
  2. **COS 写入校验收紧与缩容响应修复**（`src/integrations/cos.ts`）：
     - `putVideo` 与 `copy` 补齐 `statusCode === HTTP_STATUS.OK && validObjectETag(etag)` 校验；
     - `prefixResponseError` 调整判断顺序：若 `total !== objectSize`（含对象缩容导致 `Content-Range` 结束字节小于请求长度，例如 `bytes 0-99/100` 对期望 `500`）先返回 `AssetError(409, 'ASSET_SOURCE_CHANGED')`，不再误判为 `503 ASSET_RANGE_RESPONSE`。
  3. **视频物化瘦身（A + B）**：
     - `src/plugin.ts` 为视频下载创建服务级 `createPublicHttpsDownloader()`，传给 `createVideoMaterializer`，并在 `closeVideo` 等待 `videoExecutor.close()` 完成后统一 `close()`（含启动 catch 清理）；
     - `src/generations/video/media.ts`：全新 `putStagingVideo` 成功（未触发 409 碰撞）直接采用返回的 `stagedEtag`，跳过紧跟的 `readHead(key)`；全新 `copyVideo` 成功（未触发 409 碰撞）直接采用返回的 `copiedEtag`，跳过紧跟的 `readHead(rawKey)`（409 碰撞、历史恢复及 `raw → staging` 恢复仍保留 `HEAD`）；`syncDirectory(dataDirectory)` 仅在启动初始化 `video/` 时做 1 次，`syncDirectory(videoDirectory)` 仅在 `mkdir(video/<jobId>)` 真实新建目录时执行；
     - `compute/src/adapters/cos.ts`：`downloadVideoProbe` 弃用 `head() + getObjectStream()`，改为 `#readMedia` 同款 `cos.getObject({ Bucket, Region, Key, IfMatch, Output })` + `'response'` 事件先检查 `statusCode`（`404 / 412 → SOURCE_CHANGED`，`408 / 429 / 5xx → STORAGE_FAILURE`）及 `content-length`、`etag`、`x-cos-meta-sha256`，再流式写入并校验完整字节与 SHA-256（同步核对 `compute/src/worker.ts:96` 错误映射，彻底消除 5xx 错误 XML 被流式误判为 `SOURCE_CHANGED`）；
     - `src/generations/video/runner.ts` 与 `media.ts` 在关键节点输出结构化 `info` 日志 `VIDEO_STEP`（仅允许白名单 UUID、闭集 `queryOutcome` 与纯整数耗时／字节字段）。
  4. **视频参考图单次条件 `Range GET` + 并发（决策 2-B）**（`src/generations/video/inputs.ts`）：
     - 发起任何 COS 请求前先校验 `expected && frozen?.key !== asset.raw_key` 与 `asset.raw_etag && expected && asset.raw_etag !== frozen.etag` 及 `size < 1 || size > MAX_ASSET_BYTES`（不符返 `409 VIDEO_INPUT_CHANGED`）；
     - `size < 2` 或已知 `knownEtag`（`expected ? frozen.etag : asset.raw_etag`）为 `null` 时走 `HEAD`（确保 1 字节文件继续准确返 `400 VIDEO_INPUT_INVALID`）；当 `knownEtag` 非空且 `size >= 2` 时直接单次 `objects.readPrefix(asset.raw_key, knownEtag, size, MAX_SIGNATURE_BYTES, signal)` 完成存在性、ETag、总长与 1 KiB 魔数核验；
     - 跨不同 `ids` 采用有界并发（上限 4），保持 `identities` 按原 `ids` 顺序构造，并在并发出错时不提前截断低小标任务，按**原输入最小下标**抛出首个确定性错误。
     - 同步更新 [计算 API](../../../../apis/compute.md#post-apiv1computevideos) 的输入核验与出站复核段落及 `tests/generations/video-http.test.ts`。
  5. **图片多参考并发读取**（`src/generations/image/runner.ts`）：按 `assetId` 去重后以有界并发（上限 4）并行 `reader(ref, bounded)`，按原输入顺序结算错误（避免单张失败取消兄弟请求把 `IMAGE_INPUT_INVALID` 掩盖成 `AbortError`），同步更新 `tests/generations/lifecycle.test.ts` 的串行次数断言。
  6. **新配音去冗余 `COS HEAD`**（`src/audio/jobs/execution.ts`、`compute/src/audio-worker.ts`）：
     - 仅当 `freshSubmission = (original.status === 'queued')` 时，跳过写前 `objects.head`（遇 `409` 碰撞回退 `HEAD + reused = true`），并采用 `putAudio` 返回的 `etag` 跳过写后 `HEAD`；凡 `original.status === 'materializing'` 的恢复任务保持 `HEAD` + 旧 ACL 校验不变；
     - `compute/src/audio-worker.ts` 若同波移除读前 `this.store.head`，须改为 `#readMedia` 式 `cos.getObject` 从 `'response'` 事件读取 `statusCode`、`content-length`、`etag` 与 `x-cos-meta-sha256`（不得在保留 `getObjectStream` 下直删 `head`）。
  7. **Kling 视频在途状态对齐**（`src/integrations/onelink/video/response.ts`）：保持 `typeof status !== 'string' || !status.trim()` 先判 `VIDEO_RESPONSE_INVALID`，再仅对纯字母下划线且全小写或全大写的状态做小写化，将 `created / not_start / submitted / queued / queueing / in_progress / processing / running` 识别为 `processing`（含空格等非规范串如 `'awaiting worker'` 仍落 `VIDEO_QUERY_STATUS_UNKNOWN`）。
- **C1 实施顺序**：`@mio/foundation` 日志扩展并重建 → `src/integrations/cos.ts` 与 `compute/src/adapters/cos.ts`／`audio-worker.ts` → `video/media.ts`、`video/inputs.ts`、`video/runner.ts`、`video/response.ts`、`plugin.ts` → `image/runner.ts`、`audio/jobs/execution.ts` → 更新 `docs/apis/compute.md` 与对应单测／集成测试。
- **验收与接受条件**：
  - 新视频物化 0 次写后 `HEAD`、0 次复制后 `HEAD`、Worker B 0 次读前 `HEAD`（且 404/412/5xx 响应体精确映射为 `SOURCE_CHANGED` / `STORAGE_FAILURE`），输出脱敏纯数字 `VIDEO_STEP` 日志；409 碰撞与历史恢复路径仍全绿；
  - 视频多参考已知 ETag 时单轮每文件仅 1 次 `readPrefix`、并发 4、乱序失败仍按最小下标报错、1 字节返 `400 VIDEO_INPUT_INVALID`、缩容返 `409 VIDEO_INPUT_CHANGED`、旧资产 `raw_etag=null` 自动回退 `HEAD`；
  - 新配音 `queued` 路径 0 次冗余 `HEAD`，恢复 `materializing` 路径仍执行 `HEAD` + `ensureAudioPrivate`；
  - 图片多参考并发读取通过，Kling 视频 `created`/`queued` 归 `processing`、`'awaiting worker'` 仍归 `VIDEO_QUERY_STATUS_UNKNOWN`。

---

### 单元 U3 · 前端收口 Codex 遗留 2 处 Bug、消除无变化重绘与阶梯并发回显（独立前端仓）

- **目标仓库与分支**：独立前端仓库 `frontend/`（分支 `feat/frontend_V2.0`，承接已有 7 个未提交文件改动，**禁丢弃已有保护集合 `useMemo` 与历史延迟解析成果**）。
- **范围**：`src/components/canvas/UseCanvasServerState.js`、`src/components/canvas/CanvasAssetResolver.js`、`src/components/canvas/UseCanvasExecutions.js` 及对应前端回归脚本。
- **非目标**：不改后端契约、不新增画布 UI 面板或审计字段、不引入 SSE。
- **C0/C1 实施要点**：
  1. **修 Codex 未提交 diff 的 2 处 Bug**：
     - `UseCanvasServerState.js:197` 选结果遇 `OUTPUT_VERSION_CONFLICT` 冲突重读时改为 `loadResults(nodeId, owner.signal, { includeHistory: true })`；
     - `CanvasAssetResolver.js:74` 改为整项替换 `views[id] = fresh[id]`（消除重试成功后旧 `status: 'error'` 残留及 `missing` 态残留旧元数据），并对齐第 60 行与第 70 行的 `base?.liveMaterialAssetId` 读取。
  2. **无变化轮询零重绘**：`UseCanvasExecutions.js` 的 `show()` 在 `setNodes` 回调中对比真正渲染依赖字段（`executionId / status / canCancel / canRecover / errorCode / errorMessage / resultReadPending / targetNodeId / createdAt` 及 `outputs` 长度与 ID，忽略 `updatedAt`），未变化时返回原 `nodes` 数组引用。
  3. **确定性 4xx 快速失败**：`watch()` 除 `401/403/404` 与 `AbortError` 外，对所有确定性 4xx（`400 <= status < 500` 且非 `408/429`）立即停止 1.4s 循环，清理节点 `generating` 态并提示“重新查询原任务”；保留网络错误、无状态解析中断、`408/429/5xx` 的同 ID 续查。
  4. **快任务阶梯首查 + 完工并发预解析**：
     - 对 `text.generate / audio.generate / video.trim / video.extract_frame` 使用 `400ms → 800ms → 1400ms` 阶梯轮询（`abort` 时即时 `clearTimeout`）；
     - `synchronize()` 对同节点完工改为 `Promise.all([apiGetCanvasNodeResults(...), 预解析(当前媒体 + execution.outputs)])`，先落 `canvasNodeStateFromBatches` 再合并预解析结果；若跨窗口改选导致权威 `currentResultId` 未在预解析集合中，补发 1 次增量 `refreshMedia`。
- **验收与接受条件**：离线单测覆盖上述 2 处 Bug 回归、无变化轮询 `setNodes` 返回原引用、400 永久错退出循环、跨窗口改选下并发预解析不丢权威当前图、`npm run build`／`lint`／`check:architecture`／`check:mio-migration` 通过。

---

## 开发反防御硬约束（实施必须遵守）

- **边界单次解析与无锁快路径**：外部输入仅在 `src/canvas/http.ts`、`src/integrations/onelink/**` 与各生成准入层完成 1 次解析；画布调和器在无变化 `running` 轮次禁止开 `settleExecution` 事务与 `lockAssetOwner`，且必须严格校验 `recovery_checkpoint === null && outcome.outputs.length === 0`；视频受理第二遍禁止回传不可变 `text_body`。
- **零冗余 HEAD 与流式安全底线**：新写入携带 `Content-MD5` + `x-cos-forbid-overwrite` 并确认 `200 + validObjectETag` 后禁止紧跟二次 `COS HEAD`；Worker B 去读前 `HEAD` 必须使用 `cos.getObject` 监听 `'response'` 头再消费流，严禁在 `getObjectStream` 上直接删 `HEAD`；音频免写前 `HEAD` 严格限定在 `original.status === 'queued'`。
- **付费写副作用与孤儿防护不变**：生成 POST 前持久化意图，结果未知严禁自动重发；保留视频 `staging → probe → COPY → raw` 流程与 `video/<jobId>` 新建目录 `syncDirectory`；不引入 SSE、Redis 分布式锁、补偿扫表或全配置化开关。
- **前端引用稳定与真实报错**：`show()` 无变化返回原 `nodes` 数组引用；`views[id]` 整项覆盖不残留旧 `error` 态；确定性 4xx 轮询快速失败不死转；不跳 `GET /nodes/{id}/results` 保持 `outputVersion` 权威性。
- **禁止放宽护栏与假通过测试**：严禁修改 `harness.config.json`、`eslint.config.mjs`、`scripts/harness/**` 放宽规则，严禁通过 `.skip`、删断言或本地注入 `CI=true`/`GITHUB_ACTIONS=true` 绕过门禁。

---

## 验证分流与接受口径

| 执行主体                                | 验证命令与范围                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **本地 AI 必跑（Mio 后端 + Worker B）** | `pnpm check:static`（含 `format:check`、`typecheck`、`lint`、`guard`、`build`）＋ `pnpm test tests/canvas tests/generations tests/audio tests/compute compute/tests` ＋ `pnpm test:smoke` ＋ `pnpm work documents`。                                                                                                                    |
| **远端 CI 承接（Mio 后端，本地禁跑）**  | `pnpm check`（GitHub Actions `.github/workflows/check.yml` 的 `harness` 与 `service` 全量分组回归）；本地提交时如实记录远端全量 `pending`。                                                                                                                                                                                             |
| **本地 AI 必跑（前端仓）**              | `npm run build && npm run lint && npm run check:architecture && npm run check:mio-migration` ＋ 定向画布回归（`canvas-node-result-controls`、`canvas-result-document`、`mio-w5-canvas`、`canvas-failure-feedback`、`canvas-generation-progress`、`canvas-video-generation`、`canvas-audio-generation`、`canvas-image-generation` 等）。 |
| **人工后置点测（不阻塞本地提交）**      | 重启常驻 A/B 与前端后，在正式画布（`VITE_CANVAS_DEV_MOCK=false`）点测 1 次配音、1 次视频裁剪、1 次多参考生图与 1 次最小规格生视频，核对画布结算间隔 `< 0.3s`、`VIDEO_STEP`／`IMAGE_ASYNC_STEP` 纯数字耗时日志、多图历史弹窗切换与跨窗口改选无闪烁。                                                                                     |

关联文档：[画布接入 PRD](../../prd.md) · [计算 API](../../../../apis/compute.md) · [COS 契约](../../../../integrations/cos.md) · [OneLink 契约](../../../../integrations/onelink.md) · [异步生图瘦身变更](../../../onelink-image-generation/changes/image-async-polling-debloat/change.md)
