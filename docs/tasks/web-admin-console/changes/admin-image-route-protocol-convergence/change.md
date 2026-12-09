# 图片路由协议参数收敛与管理台界面瘦身

```mio-change
{"version":1,"type":"adjustment","section":"3.1 Unit 1：web-admin-console（后台管理 API、模型策略与独立 Web 控制台）"}
```

> **文档状态**　本实施文档已按 `/spec-debloat` 与 `/ui-debloat` 及人工拍板（选项 A + 1A + 2A + UI 减负 AAAA）定稿落盘，仅记录本期实施边界、单元拆解与验收标准；尚待进入代码实施、自动化验证与真实接受，不代表实现已完成或已接受。

## 背景与实测证据

2026-12-09 在本地 `mio_dev` 接入火山方舟 `doubao-seedream-5-5-261028` 时，两次工作台生图任务（`c80e2acc-16e2-47b6-a730-6cd7f9f6535b`、`5b084528-7647-4663-b4ca-3f7e83563be2`）均在几百毫秒内以 `rejected / IMAGE_REJECTED` 失败。受控单次复放与对照探测确认了直接根因：

1. **原样复放失败请求**（`req_id: 14067261302964357`，`POST /volc/api/v3/images/generations`）：上游返回 **HTTP 400**，`The parameter 'sequential_image_generation' specified in the request are not valid: the parameter 'sequential_image_generation' is not supported by the current model.`
2. **仅移除 `sequential_image_generation` 后复测**（`req_id: 14067262720508037`，`size: "1K"`、`response_format: "b64_json"`、`watermark: false`）：上游返回 **HTTP 200**，正常返回 `1024x1024` PNG `b64_json`。

对照 OneLink 公开接入文档（`9726144m0.md`、`8655248m0.md`、`8729248m0.md`、`8653497m0.md`、`8653257m0.md`）与四家图片原厂协议核查，并经 `/ui-debloat` 审计当前管理台抽屉，暴露出两类共性问题：

- **驱动层硬编码兜底发送冗余/冲突字段**：`src/integrations/onelink/volcengine/index.ts` 对单图请求无条件兜底发送 `sequential_image_generation: 'disabled'` 与 `stream: false`（即便管理台清空也会发出）；而 Seedream 5.0 Pro / 5.5 明确不支持这两个参数，4.0 / 4.5 / 5.0-lite 省略时默认即非组图与非流式，OneLink 文档亦明确标注不支持流式响应。
- **管理台默认铺满确定性协议字段与数据库内部字段**：`ImageRouteProtocolSections.tsx` 底部 `DriverSpecificOptions` 默认展开各厂商协议参数；`ImageRouteForm.tsx` 将可按驱动唯一推导的 `vendor`、路径、同步/异步开关、轮询参数、固定输出格式与 24 格像素表全部平铺；`RouteModalityForm.tsx` 常驻展示 3 列来源依据必填框；`RouteEditorDrawer.tsx` 左侧暴露 `originSource` 原始枚举与重复归属厂商，顶部平铺 6 个操作 Tab，底部发布前每次强制展开两块原始 JSON 对比。

## 已拍板边界与契约（选项 A + 1A + 2A + UI AAAA）

本期严格闭合在 **4 个图片协议驱动**（`volcengine-ark-images`、`openai-images`、`kling-images`、`vidu-images`）与管理台路由配置抽屉。核心原则：**上游不需要的字段绝不发送；按驱动或端点可确定性推导的协议字段不参与表单设定；管理台 L1 只保留完成主任务必需的业务能力选项。**

### 1. 后端发包、模板与存量兼容边界（`mio`）

1. **`volcengine-ark-images` 驱动发包收敛（`src/integrations/onelink/volcengine/index.ts`）**：
   - `sequential_image_generation`：单图（`requestedCount <= 1`）**一律不发送**（即使历史路由存有 `sequentialImageGeneration: 'disabled'` 亦忽略）；仅当 `requestedCount > 1`（由准入层按 `maxN` 放行）时发送 `sequential_image_generation: 'auto'` 与 `sequential_image_generation_options: { max_images: requestedCount }`。
   - `stream`：**一律不发送**（无论历史路由是否存有 `stream: false`）。
   - `response_format`：固定按 `route.requestDefaults.responseFormat ?? 'b64_json'` 发送（上游默认返回 24 小时过期的 `url`，缺省确定性发 `'b64_json'`）。
   - `watermark`：保持既有语义 `route.effectiveWatermark ?? route.requestDefaults.watermark`（布尔值时发送，不破坏既有单测及历史锁水印路由）。
2. **存量校验只读兼容（`src/generations/image/routes.ts`）**：
   - 保持 `validRequestDefaults` 对历史库中已存 `sequentialImageGeneration`、`stream`、`responseFormat` 可选键的读取放行，避免存量 `mio_provider_model_routes` 记录与历史 `mio_image_jobs.route_snapshot` 校验失败；仅在运行时驱动层忽略冗余字段，不执行全表清洗业务路由的高危数据迁移。
3. **系统快捷模板与幂等种子更新（`src/admin/schema.ts`）**：
   - 更新 `seedream-5`、`seedream-5-pro` 种子模板：删除 `requestDefaults.sequentialImageGeneration` 与 `requestDefaults.stream`，移除冗余 `requestDefaults.responseFormat`（由驱动默认 `'b64_json'`），保留 `defaultSize` 与 `watermark: false`。
   - 更新 `openai-images` 种子模板：删除死字段 `requestDefaults.responseFormat`。
   - 新增 1 条幂等 `mio_admin_seed_history` 记录，仅清理 `updated_by = 'system-seed'` 的上述 3 个图片模板中的对应废弃键，不覆盖管理员已手工修改的模板或已发布业务路由。
4. **其余三驱动发包契约保持不变**：
   - `openai-images`（`/v1/images/generations` 本身不发 `response_format`；`/v1/images/edits` 暂保持既有契约不变）、`kling-images`、`vidu-images` 发包逻辑本轮不改动。

### 2. 管理台表单收敛与界面瘦身（`mio-admin-web`，选项 A + 1A + UI AAAA）

1. **彻底移除「供应商专属协议参数」与重复输入项（选项 A）**：
   - 删除 `ImageRouteProtocolSections.tsx` 中的 `DriverSpecificOptions` 及其在 `ImageRouteForm.tsx` 中的渲染：可视化表单不再展示 Volcengine 的 `watermark` / `sequentialImageGeneration` / `responseFormat`、OpenAI 的 `responseFormat` 与 Kling 的 `referenceFormat`（极少数特殊老模型需覆盖时走抽屉既有「JSON 模式」）。
   - 移除图片表单 L1 中的 `原厂标识 (vendor)` 手填输入框：由 4 个图片驱动 100% 自动推导（`volcengine` / `openai` / `kling` / `vidu`）。
   - `vidu-images` 隐藏（或锁定为 `1`）`最大输出张数`，固定 `maxN = 1`、`allowExplicitN = false`。
2. **确定性字段自动推导与旧键清理（`normalizeImageRouteDraft` 与 `handleDriverChange`）**：
   - 任意图片驱动在标准化时均清除 `requestDefaults.sequentialImageGeneration` 与 `requestDefaults.stream`；非 `volcengine-ark-images` 清除 `watermark` 与 `responseFormat`；`openai-images` 清除 `responseFormat`。
   - 按 4 个驱动确定性自动推导协议字段：

| 驱动                    | 自动 `vendor` | 默认 `submitPath`                                                               | `editPath`                                                                 | `requiresAsync` & `queryPathTemplate`                                          | 协议内部确定项（表单不展示）                                                                                                                                                                  |
| :---------------------- | :------------ | :------------------------------------------------------------------------------ | :------------------------------------------------------------------------- | :----------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `volcengine-ark-images` | `volcengine`  | `/volc/api/v3/images/generations`                                               | 无（清除）                                                                 | 固定 `false` / 清除                                                            | 新建或切入且未显式设置时自动填 `allowWatermarkOverride = true`、`requestDefaults.watermark = false`（已有显式布尔值则保留）；不写入 `sequentialImageGeneration` / `stream` / `responseFormat` |
| `openai-images`         | `openai`      | `/v1/images/generations`                                                        | `maxReferenceImages > 0` 时自动填 `/v1/images/edits`（若空），`= 0` 时清除 | 固定 `false` / 清除                                                            | 不写入 `responseFormat`                                                                                                                                                                       |
| `kling-images`          | `kling`       | 闭合端点二选一：`/kling/v1/images/generations` 或 `/kling/v1/images/omni-image` | 无（清除）                                                                 | 固定 `true`；`queryPathTemplate` 自动派生为 `${submitPath}/{task_id}`          | `maxReferenceImages > 0` 时按闭合端点自动推导 `referenceFormat`（`generations` → `'image'` 且参考图上限限制为 `1`；`omni-image` → `'image_list'`）；`= 0` 时清除 `referenceFormat`            |
| `vidu-images`           | `vidu`        | `/vidu/ent/v2/reference2image`                                                  | 无（清除）                                                                 | 固定 `true`；`queryPathTemplate` 固定 `/vidu/ent/v2/tasks/{task_id}/creations` | 固定 `maxN = 1`、`allowExplicitN = false`                                                                                                                                                     |

3. **火山「直传尺寸」禁止勾选画幅比例（1A）＋ 矩阵编辑器快捷开关与像素明细折叠（UI 2A）**：
   - 当 `driver === 'volcengine-ark-images'` 且处于「直传尺寸」模式（无 `resolutionSizeMap`）时，`DirectSizeRatioEditor` 隐藏画幅比例选择并提示“需要画幅比例请切换到「档位 × 比例映射矩阵」”，`normalizeImageRouteDraft` 同步清空该模式下的 `allowedAspectRatios`。
   - `ImageResolutionMatrixEditor.tsx` 改为双层展示：上方 L1 用直观的**分辨率档位芯片**与**画幅比例芯片**快速开关启用项（同会话内取消后重新勾选自动恢复原像素值，避免手打丢失）；下方原始 `WxH` 像素明细表默认折叠在 `<details>` 内（新增未知档位/比例或需要微调像素时展开编辑）。
4. **高级协议参数与来源依据统一默认折叠（UI 1A）**：
   - `ImageRouteForm.tsx` 将 `submitPath`、`editPath`（仅 OpenAI）、异步只读状态与 `queryPathTemplate`、异步最大轮询次数 / 最长等待秒数、`fixedOutputFormat` 收进默认折叠的「高级协议与路径设置」`<details>`（摘要行展示当前生效路径与同步/异步模式）。
   - `RouteModalityForm.tsx` 将 `sourceKind` / `source` / `sourceVersion` 3 列收进默认折叠的「依据与来源设置」`<details>`，并在空缺时自动补齐合法默认值（`protocol-reference` / `admin-console` / 当前 `YYYY-MM`），避免管理员新建路由被无用来源校验卡住。
5. **抽屉外围减负与发布确认精简（UI 3A + 4A）**：
   - `RouteEditorDrawer.tsx` 左侧清理 `originSource` 原始技术枚举、重复的 `归属厂商` 以及 `0 人发现 · 0 人实测`，保留「快捷配置模板」与「上游原始描述」（仅当上游有描述时展示）。
   - 区块 `2` 顶部不再把 6 个操作 Tab（对话/图片/视频/配音/复刻/音色）全部平铺：默认直接聚焦当前操作，改用紧凑下拉选择器切换其他操作；消除界面与确认框中的内部黑话（`ADAPTER_PENDING`、`templateKey`、`存入模板表`）。
   - `PublishDiffBox`（`RouteDrawerSections.tsx`）精简为「1 行人话变更摘要 + 可选变更说明输入 + 确认发布」，将前后原始 JSON 对比收进默认折叠的「查看前后 JSON 差异」`<details>`（已有独立 L3 `RevisionsPage` 审计页）。

### 3. 非目标（2A，本期不做）

- 不改动 `VideoRouteForm.tsx`、`ChatRouteForm.tsx`、`AudioRouteForm.tsx` 内部字段逻辑及对应后端驱动。
- 不修改 `rejectSyncHttp` 对 HTTP 400/422 响应体的读取策略与日志字段白名单。
- 不修改 `openai/index.ts` 中 `/v1/images/edits` 的既有 `response_format=b64_json` 契约。
- 不对数据库存量用户自定义路由执行全表清洗 SQL。
- 不修改仓库全局护栏规则（`harness.config.json`、`scripts/harness/`、`mio-admin-web/scripts/guard.ts`、`eslint.config.mjs`）。
- 仅按 4 个图片驱动闭合实现，不新建抽象策略工厂、`DriverRegistry` 或环境变量开关；Kling 若配置了闭合端点表之外的自定义路径且 `maxReferenceImages > 0`，前端不盲猜 `referenceFormat`，交由后端 `routes.ts` 既有校验返回 `ROUTE_INVALID`。

## 实施安排（C0/C1 规划）

生命周期沿用[当前任务的生命周期](../../../../coordination.md#当前任务的生命周期)。本变更拆分为 2 个串行开发单元：

| 单元       | 目标仓库        | 交付范围与产物                                                                                                                                                                                                                                                                                                         | C0 就绪状态与前置依赖                                                                                   |
| :--------- | :-------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ |
| **Unit A** | `mio`           | 改造 `src/integrations/onelink/volcengine/index.ts` 发包逻辑；更新 `src/admin/schema.ts` 系统模板与幂等迁移；更新受影响测试与 [万联集成](../../../../integrations/onelink.md) / [管理 API](../../../../apis/admin.md) 规范正文；修复本地 `mio_dev` 的 `doubao-seedream-5-5-261028` 路由并执行 1 次最小规格 `16:9` 实测 | 选项 A / 1A / 2A / UI AAAA 已拍板；前置实测证据已闭环（待收到代码实施指令后更新 `.work` 范围并进入 C1） |
| **Unit B** | `mio-admin-web` | 删除 `DriverSpecificOptions`，改造 `ImageRouteForm.tsx`、`ImageRouteProtocolSections.tsx`、`ImageResolutionMatrixEditor.tsx`、`RouteModalityForm.tsx`、`RouteEditorDrawer.tsx` 与 `RouteDrawerSections.tsx` 落地选项 A + 1A + UI AAAA；同步更新 Vitest 测试                                                            | 依赖 Unit A 模板与驱动契约落定后实施（`mio-admin-web` 独立前端仓）                                      |

### C1 实施顺序

1. **Unit A（`mio` 后端）**：先改 `volcengine/index.ts` 去除单图 `sequential_image_generation` 与 `stream` 发送并补齐回归用例（含“历史路由带 `sequentialImageGeneration: 'disabled'` / `stream: false` 也不发送”及“`n > 1` 仍发送 `'auto'`”）；再改 `src/admin/schema.ts` 系统模板与幂等迁移及对应单测；同步更新规范正文。
2. **Unit B（`mio-admin-web` 前端）**：依次落地图片表单确定性推导与旧键清理、`ImageResolutionMatrixEditor` 快捷芯片与像素表折叠、`RouteModalityForm` 来源依据折叠与自动默认、`RouteEditorDrawer` 左侧清理与操作选择器收拢、`PublishDiffBox` 摘要精简与 JSON 折叠，并更新受影响的 Vitest 用例。
3. **本地 `mio_dev` 修复与单次联调**：执行 `pnpm build` 与 `pnpm migrate:dev admin --apply`，修复本地 `mio_dev` 中 `doubao-seedream-5-5-261028` 路由（恢复 `1K / 1.5K / 2K` `resolutionSizeMap` 与 `defaultSize: "2K"`，移除 `4K` / `sequentialImageGeneration` / `stream`），重启本地服务后经正式入口执行 1 次最小规格 `16:9` 生图验证。

## 验收与规范

- **Unit A 自动化验收（AI 必跑）**：`pnpm work documents`、`pnpm format:check`、`pnpm typecheck`、`pnpm lint`、`pnpm guard` 及 `pnpm test tests/generations/protocol.test.ts tests/admin/admin.test.ts tests/admin/platform-defaults.test.ts tests/providers/vendor-routing.test.ts` 全绿；覆盖单图省略 `sequential_image_generation` 与 `stream`（含存量旧路由快照）、多图（`n > 1`）正确发 `'auto'`、系统模板幂等迁移不复活/不覆盖手工模板，以及源码 `quality-review` 与 `norms-review`。
- **Unit B 自动化验收（AI 必跑）**：`mio-admin-web` 全量 `pnpm check`（含格式化、类型检查、lint、护栏、构建与单元测试）通过；覆盖移除 `DriverSpecificOptions`、保存自动剥离废弃键、四驱动默认路径与异步/参考格式推导、Vidu 锁定单图、Volcengine 直传模式隐藏并清空画幅比例、矩阵芯片开关与像素表折叠、来源依据自动填充与折叠、抽屉左侧清理与操作切换收拢、以及 `PublishDiffBox` 摘要精简与 JSON 折叠。
- **本地实测与人工后置点测**：
  - AI 侧：在本地 `mio_dev` 修正 `doubao-seedream-5-5-261028` 路由后执行 1 次最小规格 `16:9` 生图（单次 POST），验证状态 `completed` 且落库输出宽高比符合 `16:9`。
  - 人工侧：在浏览器打开管理台抽屉确认图片路由表单视觉简洁、折叠展开流畅，并在创作工作台选择 `doubao-seedream-5-5-261028` 验证出图。
- **现行规范基线**（Unit A 实施期间同步更新正文）：[万联集成](../../../../integrations/onelink.md)、[管理 API](../../../../apis/admin.md)、[供应商配置](../../../../providers.md)。
