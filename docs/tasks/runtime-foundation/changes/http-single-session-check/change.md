# HTTP 写入口收敛为单次会话鉴权

```mio-change
{"version":1,"type":"adjustment","section":"C1 实施与验收"}
```

## 背景与问题

按 `/spec-debloat` 审计结果，Service A 的 18 个 HTTP 写入口当前在单次请求中均执行 **2 次**数据库会话查询（`await identity(headers)` 或 `await requireAdmin()`）：一次在读取 JSON 正文前，另一次在几百字节至数 KiB 正文读完后的毫秒级间隙内重复查询（`src/http-route-guard.ts` 还为此额外封装了 `readJsonAndRecheck`）。

由于所有业务写入口已先完成精确 `Origin`、`Content-Type: application/json`、方法白名单及入口首次会话鉴权（未登录直接返回 401，不读正文），且正文读取本身带有严格字节上限与 10 秒硬超时，对正常毫秒级短写请求再做第二次会话表查库属于无证据收益的套娃重复查询，直接把全站写接口的认证数据库负载翻倍。

本变更作为轻量维护原地推进，不改写[共享运行时底座成果](../../complete/report.md)的历史接受记录。

## 范围、保留红线与非目标

### 本期范围（删 / 改）

1. **所有 18 个短写 HTTP 入口收敛为单次鉴权**：
   - 在通过 `Origin`、方法、媒体类型检查后、调用 `readJsonBody`（或 `readBody`）**之前**执行唯一 1 次 `identity(headers)` / `requireAdmin()`；
   - 删除正文读取完成后紧跟的第 2 次 `identity(headers)` / `requireAdmin()` 调用，直接沿用首次鉴权得到的只读 `actor` / `principal`；
   - 覆盖范围（18 个文件）：
     - 直接双调 `identity(headers)`（12 个）：`src/providers/http.ts`、`src/personal-library/http.ts`、`src/notifications/http.ts`、`src/notifications/creation-http.ts`（含 `delete` 分支 `transfer-encoding` 读空体后的重复鉴权与 JSON 写分支）、`src/materials/http.ts`、`src/conversations/http.ts`（仅删正文读取后的第 2 次 `identity`，保留 SSE 长流定期复核）、`src/asset-library/http.ts`、`src/assets/http.ts`、`src/assets/storage-http.ts`、`src/drama/http.ts`、`src/audio/http.ts`、`src/generations/image/http.ts`；
     - 经 `readJsonAndRecheck` 双调（5 个 + 1 辅助文件）：`src/generations/video/http.ts`、`src/compute/transcode/http.ts`、`src/compute/observability/http.ts`、`src/compute/media/http.ts`、`src/canvas/http.ts`，以及删除 `src/http-route-guard.ts` 中不再使用的 `readJsonAndRecheck`（改由调用方直接使用 `readJsonBody`）；
     - 管理端双调 `requireAdmin()`（1 个）：`src/admin/http.ts`（`readAuthJson` 仅在读正文前调用 1 次 `requireAdmin()` 并直接返回该 `principal`）。
2. **同步更新现行 API 契约与回归测试**：
   - 将受影响 API 契约中的“读取正文后再次核对／复核会话”收敛为“读取正文前完成单次 Cookie 会话鉴权”；
   - 将原断言 `identity` 被调用 2 次的测试同步改为断言“单次会话鉴权即可放行、未登录在读取正文前即返回 401 且不触发业务写入”。

### 必须保留的真实保护（严禁误删）

- **对话 SSE 长连接定期登录复核**（`GET /api/v1/conversations/{id}/events`）：长连接跨越数分钟，保留订阅期会话失效断开机制与既有测试。
- **账号敏感事务锁内会话核对**（`src/auth/phone-store.ts` 绑定手机号行锁内复核会话有效期、`src/auth/http.ts` 本身已为单次鉴权的入口）：不属于 HTTP 正文后冗余查库，保持原样。
- **未登录零正文读取**：首次鉴权留在 `readJsonBody` 之前，确保未登录请求即使发送超大或畸形正文也直接返回 401。

## 开发反防御硬约束

- **单点鉴权下传**：每个普通 HTTP 写请求在边界入口仅调用 1 次 `identity(headers)` 或 `requireAdmin()`，将得到的不可变 `actor` / `principal` 向下传递，严禁在读完 JSON 正文后再次查库复核，严禁保留未使用的 `readJsonAndRecheck` 包装函数。
- **严禁放松前置门禁**：`Origin` 白名单、方法白名单、`application/json` 媒体类型、正文上限与 10 秒超时全部保持不变。

## 验收与规范

- 定向与全量离线测试覆盖上述全部 18 个 HTTP 入口：未登录写请求在读正文前即 401 且 `identity` / `requireAdmin` 调用次数严格为 1；正常写请求单次鉴权通过且调用次数严格为 1；SSE 长连接复核与手机号绑定事务复核回归全绿；`pnpm check`、`quality-review` 与 `norms-review` 全绿。
- 同步维护规范：[API 导航与运行时公共能力](../../../../apis/index.md#运行时公共能力)及各领域 HTTP 契约（`providers.md`、`assets.md`、`materials.md`、`canvas.md`、`audio.md`、`drama.md`、`compute.md`、`notifications.md`、`admin.md`）。
