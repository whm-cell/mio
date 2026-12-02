# 漫剧调度三通道隔离与事件唤醒降频

```mio-change
{"version":1,"type":"adjustment","section":"结构化任务与剧本对话"}
```

## 背景与问题

按 `/spec-debloat` 审计 [drama/service.ts](../../../../../src/drama/service.ts)，当前漫剧后台调度存在两处结构性缺陷：

1. **严重队头阻塞（Head-of-Line Blocking）**：全部 8 个子域调度（`copies`、`runner` 结构化 LLM 任务、`imageRunner`、`shotMediaRunner`、`shotVideoRunner`、`shotMediaEdits`、`compositionMedia`、`jianyingExports`）被串行塞在同一个 `polling` 防重入锁内顺序 `await`。一旦任意用户触发耗时 30–120 秒的剧本/分镜 LLM 任务，或耗时最长 90 秒的剪映 ZIP 打包上传，**其余 7 类漫剧业务会被整条卡死**，且单个子域抛错会中断同轮后续子域（并误打 `DRAMA_COPY_ROUND_FAILED`）。
2. **高频率纯空转轰炸 PG 且写入口未主动唤醒**：后台硬设 `setInterval(wake, 250)`，即使系统 0 活跃任务也每秒 4 次扫描 8 张表（含复杂的 `LATERAL jsonb_array_elements` 查询，空转即产生 **32+ QPS** 无效查询）；而除 `submitStoryboard` 与 `getJianyingExport(unknown)` 外，其余全部漫剧任务创建入口都未主动触发唤醒，只能被动等定时器。

本变更作为轻量维护原地推进，不改变对外漫剧 HTTP 契约、乐观锁语义或任务状态机。

## 范围、设计方案与非目标

### 本期范围（改 / 增）

1. **将单串行 `polling` 拆分为 3 条完全独立的调度通道**（各通道持独立防重入 `Promise` 句柄与独立错误捕获/日志事件，互不阻塞）：
   - **`dispatch` 通道（快调度）**：串行推进 `copies.round()`、`imageRunner?.round()`、`shotMediaRunner?.round()`、`shotVideoRunner?.round()`、`shotMediaEdits.round(media)`、`compositionMedia.round(media)`，且各子项独立 `try/catch`（单一子项异常不阻塞同通道其他子项，日志事件按实际模块名区分）；
   - **`llm` 通道（慢模型调用）**：独立推进 `runner?.round()`（剧本拆分、主体提取、智能分镜等长耗时结构化 LLM 调用），绝不阻塞图片/视频/配音/复制/导出；
   - **`export` 通道（慢媒体打包上传）**：独立推进 `jianyingExports.round(objects, media)`，绝不阻塞 LLM 与快调度。
2. **定时兜底降频 8 倍 + 写入口精准事件唤醒**：
   - 将 `setInterval` 兜底周期由 `250ms` 降频至 **`2000ms`**（空转 PG 查询降幅约 **87.5%**）；
   - 所有漫剧写入口在任务/操作成功落库后立即触发对应通道的精准唤醒：
     - 唤醒 `llm`：`createTask`、`createSubjectTask`、`submitStoryboard`（其中 `submitStoryboard` 仅等待 `llm` 通道与 750ms 超时竞速，不再被剪映导出阻塞）；
     - 唤醒 `export`：`createJianyingExport`、`getJianyingExport`（当状态为 `unknown` 时）；
     - 唤醒 `dispatch`：`generateSubjects`、`editCandidate`（非 `uploaded`）、`createShotImages`、`createShotAudios`、`createShotVideos`、`extractShotFrame`、`trimShotVideo`、`createCompositionRender`、`editShotImage`（`mode === 'model'`），以及经 `src/drama/http.ts` 触发的项目复制 `copies.create`（通过 `service` 暴露显式 `createCopy` 或在复制完成后调用 `wake('dispatch')`）。
   - 保留公开的 `service.wake()` 无参调用兼容（无参时同时唤醒全部 3 条通道），保持既有测试无缝兼容；`service.close()` 停止定时器并等待全部 3 条在途通道收敛后再关闭数据库连接池。

### 非目标

- 不改变漫剧任何 HTTP 路径、请求/响应字段、数据库 Schema、advisory lock 编号或并发配额。
- 不引入 Redis 队列、外部消息中间件或复杂自适应退避状态机。

## 开发反防御硬约束

- **零额外基础设施**：仅在 `src/drama/service.ts`（及 `copies.create` 唤醒接线）内做 3 通道解耦与精准 `wake(lane)`，不引入抽象调度框架、插件注册表或动态配置开关。
- **保留全部既有并发与停机不变量**：每条通道仍保持进程内单防重入（避免重复并发扫库）与数据库 advisory lock 互斥；`close()` 必须排空所有活跃通道与请求再关池。

## 验收与规范

- 新增确定性回归测试验证：
  1. `jianyingExports.round()` 挂起时，`llm` 与 `dispatch` 通道仍可立即独立完成任务，零队头阻塞；
  2. `runner.round()`（LLM）挂起时，`dispatch` 与 `export` 通道仍可立即独立完成任务；
  3. 写入口（如 `createTask`、`createShotImages`、`createJianyingExport`、`copies.create`）提交后立即唤醒对应通道，无需等待 2000ms 定时兜底；
  4. `dispatch` 通道内某个子域 `.round()` 异常时，不影响同通道其他子域推进；
  5. `close()` 停止 2000ms 定时器并等待在途 3 通道全部收敛；
  6. 既有全部 `tests/drama/**` 回归、`pnpm check`、`quality-review` 与 `norms-review` 全绿。
- 关联规范：[漫剧工作流 API](../../../../apis/drama.md)（对外 HTTP 契约不变）。
