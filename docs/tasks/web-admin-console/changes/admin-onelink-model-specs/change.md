# OneLink 模型规格手动按需拉取

```mio-change
{"version":1,"type":"feature","section":"3.1 Unit 1：web-admin-console（后台管理 API、模型策略与独立 Web 控制台）"}
```

> **文档状态**：规划与洗稿结论已确认落盘（待 `feat/admin-model-management` 合并后单开新任务实施；本文件不代表开发就绪或实现已接受，本期尚未改动任何业务源码或现行规范正文）。

管理员在「基础模型配置」通过 Key 探测 `/v1/models` 并导入模型后，当前仍需手动前往 OneLink 官网或运行本地脚本查取对话模型的上下文窗口（`contextWindow`）、最大输出（`maxOutputTokens`）及视觉输入能力（`inputModalities`）。本变更将“模型规格拉取”拆分为独立的手动按需只读动作：由 `mio` 后端内化轻量 HTTP 客户端直连固定 OneLink 官网公开模型接口并做数据体检，前端支持单模型抽屉预填与多模型批量预览确认，最终一律经既有路由发布与审计链路落库。

## 已拍板边界与契约

1. **两段解耦与只读安全边界**：
   - 保持现有 Key 探测（`GET /v1/models`）只管成员关系，不混入官网详情查询；
   - 规格拉取仅由管理员手动点击触发，后端接口**纯只读不写库**、不建规格缓存表、不做内存 TTL 缓存、不自动重试、不触发定时轮询；
   - 固定出站目标 `ONELINK_ORIGIN = 'https://api.onelinkai.cloud'`，`redirect: 'error'`，复用 `src/integrations/onelink/models.ts` 的 `ModelTransport` 与流式字节上限模式（单模型详情上限 `512 KiB`，全量列表上限 `4 MiB`），单次请求超时常量 `10_000ms` 并串联关闭取消信号 `AbortSignal.any`；严禁子进程调用外部 `.mjs` 脚本、开放自定义 `--base` 地址或将常量外置为环境变量。
2. **精确匹配与请求策略**：
   - 仅按已入库的精确 `rawModelId` 请求 `GET /api/v1/models/${encodeURIComponent(rawModelId)}`（跳过 `/metrics` 72h 性能接口与同系列接口，不做模糊名称打分匹配）；
   - 仅当目标模型详情与线路均未返回有效 `contextWindow` 时，在单次 API 请求作用域内**最多补拉 1 次** `GET /api/v1/models?listRequest.getAll=true` 补充列表级 `contextWindow`（单次请求内局部复用，不跨请求缓存）；
   - 批量查询固定并发上限常量 `MAX_CONCURRENCY = 4`，单批上限常量 `MAX_BATCH_IDS = 20`。
3. **字段范围、多线路保守取值与脏数据拦截（已拍板策略：AAA）**：
   - 仅提取 `mio` 对话路由实际消费的 3 项规格：`contextWindow`、`maxOutputTokens` 与 `supportsVision`（来自有效线路 `resources[].supportsImageRecognition`）；单位换算按 `k = 1e3`、`m = 1e6`。
   - **多活跃线路上限不一致时保守取最小值**：当同一模型存在多条有效线路且声明上限不同，预填值取全部有效线路的**最小值**（防止漫剧分块或高输出请求路由到小窗口线路报上游 `400`），同时返回 `contextRange: [min, max]` / `maxOutputRange: [min, max]` 与 `CHANNEL_LIMITS_DIVERGED` 提示供人工按需调整。
   - **明显脏数据拒填仅展告警**：仅输出 4 类闭合告警码——`MAX_OUTPUT_MISSING`（全部有效线路最大输出为 `0` 或缺失）、`CONTEXT_UNIT_SUSPECT`（上下文单位为 `k` 且数值 `<= 8`，疑似把 `M` 录成 `k`）、`MAX_OUTPUT_EXCEEDS_CONTEXT`（有效线路存在 `maxOutputTokens > contextWindow`）、`CHANNEL_LIMITS_DIVERGED`（多有效线路上限不一致）。命中 `CONTEXT_UNIT_SUSPECT` 或 `MAX_OUTPUT_EXCEEDS_CONTEXT` 等明显脏数据时，对应异常字段返回 `null`（不覆盖表单已有值，批量预览中默认不勾选），仅把告警原因展示给人工核对填写。
4. **管理端 HTTP 契约（`POST /api/v1/admin/onelink/model-specs`）**：
   - 沿用 `mio.admin_session` Cookie、精确 `Origin` 与 `assertExactKeys(body, ['rawModelIds'])`；
   - 入参：`{ rawModelIds: string[] }`（去重后 `1..20` 条，复用既有 `rawModelId` 格式校验，非法返 `400 ADMIN_INPUT_INVALID`）；
   - 返回：`{ fetchedAt: string, items: OneLinkModelSpecItem[] }`，每条输入 `rawModelId` 必须一一对应以下三态判别联合（严禁全可选 DTO、布尔标志汤或静默丢项）：
     - `{ rawModelId, status: 'ok', contextWindow: number | null, maxOutputTokens: number | null, supportsVision: boolean | null, contextRange: [number, number] | null, maxOutputRange: [number, number] | null, activeChannelCount: number, warnings: SpecWarningCode[] }`
     - `{ rawModelId, status: 'not_found' }`
     - `{ rawModelId, status: 'failed', errorCode: 'UPSTREAM_TIMEOUT' | 'UPSTREAM_RATE_LIMITED' | 'UPSTREAM_UNAVAILABLE' | 'UPSTREAM_RESPONSE_INVALID' }`
5. **非目标**：
   - 不拉取、解析或展示 OneLink 价格表/折扣、72h 性能指标（`/metrics`）、同系列模型、代码示例及无关体检噪声；
   - 不提取 `reasoning` 或 `cacheRetention`（上游模型级 `feature*` 全库为 `false`，线路级无对应开关）；
   - 不修改既有 `BatchChatContextModal` 统一设置固定窗口值的职责边界；批量拉取采用独立轻弹窗。

## 实施安排

生命周期沿用[当前任务的生命周期](../../../../coordination.md#当前任务的生命周期)。本变更拆分为 2 个串行开发单元，在 [模型管理模块重构](../admin-model-management-redesign/change.md) 合并入主干后启动：

| 单元       | 目标仓库        | 交付结果与范围                                                                                                                                                                                                                                                                                                                                                        | 前置依赖与 C0 缺口                                                                                                                                                                                      |
| :--------- | :-------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Unit A** | `mio`           | 新增 `src/integrations/onelink/model-specs.ts` 轻量只读抓取与归一化/4 项体检模块；在 `src/admin/{contracts,service,http}.ts` 暴露 `POST /api/v1/admin/onelink/model-specs`；同步补充 [管理 API](../../../../apis/admin.md) 与 [万联集成](../../../../integrations/onelink.md) 规范正文                                                                                | 依赖 `feat/admin-model-management` 合入 `main`；**C0 前置 1 项核验**：C1 实施前执行 1 次单型号只读查询 `GET https://api.onelinkai.cloud/api/v1/models/{id}`，确认 `resources[].status` 活跃态精确枚举值 |
| **Unit B** | `mio-admin-web` | 扩展 `src/types.ts` 与 `src/api.ts` 对接 `POST /api/v1/admin/onelink/model-specs`；在 `ChatRouteForm.tsx` / `RouteEditorDrawer.tsx` 增加单模型「从 OneLink 拉取规格」预填与告警展示；在 `ModelTableWorkspace.tsx` 增加勾选对话模型后的独立批量拉取预览弹窗 `BatchFetchSpecsModal.tsx`（逐行核对旧值/拉取建议值/告警，勾选确认后走既有 `publishBatchRoutes` 原子发布） | 依赖 Unit A 契约冻结与后端实现就绪，以及前端 `feat/admin-model-management` 分支合入                                                                                                                     |

### C1 实施要点与反防御硬约束

- **Unit A（`mio` 后端）**：
  - 边界单次解析：`http.ts` 与 `service.ts` 做 1 次键白名单与 `rawModelIds`（`1..20`）校验；`src/integrations/onelink/model-specs.ts` 做 1 次上游非标准 JSON 严格解析并输出三态判别联合，下游不重复判空；
  - 严格遵守流式字节上限、`redirect: 'error'`、精确 `modelId` 匹配与单次请求内列表最多补查 1 次；禁止新增表/缓存/重试/外部脚本调用。
- **Unit B（`mio-admin-web` 前端）**：
  - 遵守 `mio-admin-web` AST 护栏（零硬编码模型/规格常量、仅 `src/api.ts` 调 `fetch`、单文件 `<= 800` 行）与 UI 去肥规则（拉取按钮使用次级样式、原位零位移反馈、拉取失败保留已有草稿不清空、不把批量拉取塞进现有 `BatchChatContextModal`）；
  - 异常告警字段返回 `null` 时不覆写当前表单已有值；批量预览弹窗中命中脏数据告警的行默认不勾选，允许管理员手改或跳过。

## 验收与规范

- **Unit A 自动化验收（AI 必跑）**：`pnpm check:static` 及 `tests/admin/`、`tests/integrations/` 回归，通过公开 HTTP 入口与注入 fake `ModelTransport` 覆盖：精确匹配与 `not_found`、列表补查最多 1 次、多活跃线路取最小值与区间返回、4 类体检告警与脏数据字段返回 `null`、`1..20` 批量上限与 `400` 拒绝、并发上限与 `AbortSignal` 取消、超字节/重定向/超时/429/5xx/损坏 JSON 错误映射，以及权限/Origin 校验。
- **Unit B 自动化验收（AI 必跑）**：`mio-admin-web` 全量 `pnpm check` 通过；Vitest 组件测试覆盖抽屉内拉取预填、告警展示、失败保留旧草稿，以及 `BatchFetchSpecsModal` 逐行预览、告警行默认不勾选、手改后走 `publishBatchRoutes` 原子发布。
- **人工后置点测清单**：合并实施后，在浏览器对 1 个真实 OneLink 对话模型点「从 OneLink 拉取规格」核对与官网一致后发布；再勾选多个对话模型跑一次批量拉取预览确认发布。
- **现行规范基线**（实施 C1 期间同步更新正文）：[管理 API](../../../../apis/admin.md)、[万联集成](../../../../integrations/onelink.md)。
