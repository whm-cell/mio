# 万联 OneLink SSO 1.5.1 实现对齐 PRD

**评审稿 · 2026-12-11。** 本 PRD 只覆盖万联 OneLink SSO（下称“万联登录”）。目标是把 `mio1.5.1` 当前实现的发起授权、第三方浏览器直接回调后端、完成登录／绑定、账号归属与手机号自动合并、管理端客户端登记，以及跨前端 token 绑定回调模式，按相同的处理方式移植到 `mio`。微信扫码及其他第三方登录不在本期（2026-12-11 已确认只做万联）。

`mio` 已有 v1 万联登录实现及其已接受成果；本 PRD 不是在其上叠加第二套入口，而是按 1.5.1 的实现方式替换 C 端与相关管理端契约。旧成果保留历史，不回写已接受事实。规划单元按[规划交付要求](../../coordination.md#规划交付要求)编写；本文通过评审不等于授予代码实施权限。

**2026-12-11 实施记录。** 已完成配置组、`mioOnelinkSsoFlow`／`mioOnelinkIdentity` 显式迁移与启动核对、C 端发起／直达后端回调／完成、`create`／`link_existing`／手机号自动合并、绑定与解绑、token 绑定模式、旧 v1 待处理表退役及认证／管理／集成规范更新。管理端保留 mio 现有热开关与 `PATCH`，`PUT client-id` 与 `needs_client_id_confirmation` 状态仍待后续实现；完成响应采用 Better Auth 会话 Cookie，不返回 Mio JWT；身份采用独立表方案 A；上游令牌不落库。当前验证为隔离 PostgreSQL 与真实认证 HTTP 的定向测试，真实万联环境与浏览器证据仍 pending。

## 1. 摘要与成功判据

万联作为第三方身份源，用户在万联授权页完成登录或拒绝后，浏览器**直接回到 Mio 后端回调地址**。后端用 state 与流程记录收口回调，按 1.5.1 的验真模式确认万联身份，签发 Mio 登录态；首次使用者可按上游已验证手机号自动合并或开号，也可显式创建新账号或验证已有手机号账号；已登录用户可把万联身份绑定到当前 Mio 账号。对于不由 Mio 自己承载页面的第三方前端，后端支持一条以调用方凭证绑定流程的 token 模式：第三方浏览器直接回调后端后，按登记的 `returnOrigin` 回到第三方页面，并用同一凭证完成登录。

**成功判据**

- 同站 Cookie 模式：从 Mio 发起万联授权，浏览器回跳 `/api/auth/callback/onelink`，后端 `303` 到 `/onelink/callback?status=continue`；前端调用 `/api/auth/onelink/complete` 后，已绑定用户回到原 `userId`，首次用户按手机号自动合并／开号或显式选择，绑定意图返回 `status=bound`。
- 第三方前端 token 模式：第三方页面发起授权时携带自身请求凭证与 `returnOrigin`；回调不依赖 Mio 域的 state Cookie，直接 `303` 回第三方登记的 origin，并携带 `flow`；第三方用同一凭证完成登录。跨域、换浏览器、无 Cookie 场景不出现 `state_missing`／`state_mismatch` 死循环。
- 身份与账号安全：并发或重放回调不会重复建号、重复绑定或签发错误账号；同一万联身份至多归属一个 Mio 用户，同一用户至多绑定一个万联身份；手机号已被其他账号占用时不自动搬移数据。
- 管理端：管理员可读取当前环境登记状态、发起客户端注册、在万联返回“客户端已存在”且无 `clientId` 时人工补录一次；普通用户不能调用管理接口。
- 可验收的边界：回调查询串不进入访问日志；上游令牌不写入重定向 URL、普通日志或前端存储；不产生第二套用户或与 Better Auth 并行的身份体系；完成响应是否桥接 `access_token`／`refresh_token` 由 U3 的 C0 决定并在 §12.2 记录。

## 2. 参与方与决定

| 参与方               | 负责的决定或交付                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------------------------- |
| Mio 产品负责人       | 确认本期只做万联、按 1.5.1 实现方式对齐、纳入跨前端 token 模式，并组织验收。                          |
| 万联 SSO 接口负责人  | 确认 `miioo` 客户端登记、`clientId` 补录、回调地址白名单、`getUserInfo` 验真响应与手机号字段。        |
| Mio 后端             | 交付配置与迁移、发起与回调、验真、账号归属、管理端登记、token 模式、日志脱敏与规范更新。              |
| 测试与部署负责人     | 配置测试／生产 `.env`、HTTPS 回调域与前端 origin，执行真实浏览器、双域与异常回归；生产启用单独确认。  |
| 第三方前端（消费方） | 按本文第 5、6 节实现 `payload` 加密跳转、`status` 分流、`complete` 调用与登录态落地；不在本仓库交付。 |
| `mio-admin-web`      | 按新的管理端字段与一次性补录流程调整；本期可作为后续消费方，不在本 PRD 的代码单元内。                 |

## 3. 源实现基线与证据边界

### 3.1 1.5.1 Cookie 回调模式（可直接对照源码）

2026-12-11 核对 `mio1.5.1` 当前工作区（分支 `integration/2026-12-01`，HEAD `d807438d`，含 2026-12-07／08 的 OneLink 兼容整合）：

| 来源文件（`mio1.5.1/backend/app/`）                                | 本 PRD 采用的行为                                                                                      |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `routers/onelink_sso.py`                                           | `start`、`callback/onelink`、`complete` 的路由、Cookie、状态机、`303` 落点与错误码。                   |
| `services/onelink_sso.py`                                          | 环境标识、`loginMode`／`authScopes`、客户端登记、`getUserInfo` 验真、身份字段提取、手机号与资料提取。  |
| `models/onelink_sso.py`                                            | `onelink_sso_client_configs`、`onelink_sso_flows`、`onelink_identities`、`onelink_sso_sessions` 结构。 |
| `schemas/onelink_sso.py`                                           | 请求／响应字段与枚举，包括 `choice`、`smsCode`、`account_action`。                                     |
| `middleware/onelink_callback_sanitize.py`                          | 回调查询串在访问日志开始响应前清空。                                                                   |
| `config.py`                                                        | `ONELINK_SSO_*` 配置项与默认值。                                                                       |
| `alembic/versions/zz_router_sso_01.py` 等                          | 客户端配置、流程、身份与会话表的显式迁移。                                                             |
| `mio1.5.1/docs/handoff/onelink-sso-frontend-handoff-2026-11-25.md` | 前端四段式时序、`credentials: 'include'`、`status` 分支与错误码消费方式。                              |

### 3.2 跨前端 token 绑定模式（设计已确认，源码未入库）

1.5.1 在 2026-12-04 完成过一版 token 绑定实现并部署到 152 测试环境，但该批代码未进入当前 1.5.1 源码（当前分支无 `credential_mode`／`owner_hash`／`return_origin`／`client_key` 字段）。本 PRD 以该次设计记录为来源，要求：

- `start` 支持 `mode="token"`、`returnOrigin` 与调用方凭证；
- 回调在 token 流程下忽略 state Cookie，按 state 解析流程，`303` 回 `returnOrigin` 并带 `?flow=<id>`，不下发完成 Cookie；
- `complete` 用 `flow` 与同一凭证校验 `owner_hash` 后完成；
- Cookie 流程不能凭 `flow` 绕过；token 流程忽略残留旧 Cookie。

该模式的字段名、凭证形态与错误码没有可对照的已提交源码，必须在 C0 冻结；不得把 152 的历史部署结果当作当前 1.5.1 源码事实。

### 3.3 mio 当前基线

`mio` 现行 v1 已实现一套不同的万联登录：

| 关注点   | 1.5.1                                                            | mio 现行 v1                                                                               |
| -------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 发起响应 | `{authorizeUrl, payload}`，前端加密 `enc`                        | `{url}`，后端 AES-256-GCM 加密                                                            |
| 跨站关联 | `state` query + state Cookie + 流程表                            | `mioOneLinkPending` + 待处理 Cookie                                                       |
| 回调     | 浏览器直达后端，`303` 到固定前端 `/onelink/callback?status=…`    | 浏览器直达后端，`303` 到 `returnPath` 并带 `onelink_result`                               |
| 验真     | `strict`／`introspect`／`local_unverified`，服务端 `getUserInfo` | 仅 Base64URL JWT payload 解析，`payload_sub_unverified`                                   |
| 完成     | 完成 Cookie + `create`／`link_existing`／手机号自动合并          | 待处理 Cookie + `candidateToken` + `create`／`link_existing`／`bind_current`              |
| 身份存储 | 独立 `onelink_identities`，唯一键 `(issuer, client_id, subject)` | Better Auth `account`，`accountId=sub`，唯一键 `(providerId, accountId)`                  |
| 登录态   | 返回 Mio JWT `access_token`／`refresh_token` 并写 Cookie         | 仅 Better Auth 会话 Cookie，不返回 token 对                                               |
| 跨前端   | token 绑定模式（设计）                                           | 无                                                                                        |
| 管理端   | `GET status`、`POST register`、`PUT client-id`；无独立热开关     | `GET/PATCH /api/v1/admin/onelink/sso`、`POST register`，带 `enabled` 与 `revision` 热开关 |

现行实现与规范入口：[认证插件](../../../src/auth/onelink.ts)、[待处理存储](../../../src/auth/onelink-store.ts)、[集成适配](../../../src/integrations/onelink/sso.ts)、[认证底座](../../auth.md)、[认证 HTTP 契约](../../apis/auth.md)、[万联 SSO 集成契约](../../integrations/onelink-sso.md)。已接受的 v1 成果见[万联登录 PRD](../onelink-login/prd.md)与[成果报告](../onelink-login/complete/report.md)。

### 3.4 本期对齐口径

- **对齐功能语义**：用户可见路径、接口字段、状态机、验真与账号归属、回调落点、错误码按 1.5.1；不把 mio v1 的 `pending`／`candidateToken`／`onelink_result` 继续暴露给新客户端。
- **保留 mio 安全护栏**：认证入口限流、Origin 与正文校验、显式迁移、启动结构核对、日志脱敏、HTTPS Cookie 前缀、禁用账号统一拒绝继续适用；这些不视为功能偏差。
- **命名适配**：Cookie 使用 mio 前缀（`mio.onelink_state`／`mio.onelink_completion`，HTTPS 带 `__Secure-`）；管理端路径沿用 `/api/v1/admin/onelink/sso`；环境变量使用 `MIO_ONELINK_SSO_*`。仅命名适配，不改变 1.5.1 的时序与语义。
- **必须显式记录的偏差**：令牌响应桥接、身份表选择、热开关去留、远程退出范围，均在 §11 的 C0 或 §13 列明，不得静默保留两套行为。

## 4. 目标与非目标

**本期目标**

1. 同站 Cookie 模式完整闭环：发起、授权、直达后端回调、`303`、完成登录／绑定、手机号自动合并／开号、错误分流。
2. 第三方浏览器直接回调后端的 token 绑定模式：跨 origin、无 Cookie、同凭证完成，不依赖 Mio 域 Cookie。
3. 服务端令牌验真：`introspect` 为生产推荐，`strict` fail-closed，`local_unverified` 仅限受控测试；身份字段、clientId、issuer、手机号与资料提取按 1.5.1。
4. 管理端：状态读取、客户端注册、`362` 后人工补录 `clientId`，字段与 1.5.1 对齐。
5. 数据与迁移：流程、身份、客户端配置的显式迁移；回调日志脱敏；旧 v1 待处理数据与关联数据的迁移或退役。
6. 规范与测试：认证底座、认证 HTTP、管理 HTTP、万联集成契约同步；自动化测试覆盖正常、拒绝、并发、重放、跨域与迁移。

**本期非目标**

- 微信扫码登录、微信绑定／解绑及其他第三方登录。
- 前端页面、`mio-admin-web` 页面与 `miioo` 前端代码；只交付后端契约与消费方必需说明。
- 万联上游令牌的长期保管、刷新、活跃上报、远程退出与会话下线（1.5.1 的 `onelink_sso_sessions`、`remote_logout` 相关能力另立 PRD）。
- 两个已存在 Mio 账号之间的人员／资产合并；手机号自动合并仅指“同号即同一账号”的登录归属。
- 旧用户、旧资产、旧会话的数据迁移与生产部署；生产启用需单独确认。
- 翻新旧 v1 的 `pending`／`cancel` 接口兼容层；旧接口按 §8.4 退役。

## 5. 端到端流程

### 5.1 同站 Cookie 模式

1. 用户在前端点“万联登录”。前端 `POST /api/auth/onelink/start`，传 `{intent:"login"}` 或 `{intent:"bind"}`，请求带 `credentials: 'include'`。
2. 后端校验意图与配置，生成一次性 `state`，创建 `pending` 流程，写 state Cookie（`Path=/api/auth/callback/onelink`，10 分钟），返回 `{authorizeUrl, payload}`。`payload` 含 `clientType=web`、`clientName=miioo`、`name=miioo`、`url`（前端 origin）、`callback`（含 `state` 的后端回调地址）、`timestamp`（毫秒）、`state`；`loginMode=direct` 时另带 `loginMode` 与 `authScopes`。
3. 前端用 32 字节 `VITE_DECRYPTION_KEY` 对 `payload` JSON 做 AES-256-GCM，得到 `iv:authTag:ciphertext` 的 Base64 串，作为 `enc` 拼到 `authorizeUrl`，跳转万联授权页。
4. 用户在万联登录或拒绝。万联 `302` 到 `payload.callback`，追加 `access_token`、`refresh_token`、`unauthorized`，可能回传 `state`。
5. 浏览器**直接请求 Mio 后端** `GET /api/auth/callback/onelink`。后端比较 query `state` 与 state Cookie，按流程状态处理：用户拒绝、缺 state、state 不匹配、无效／重放／过期、无令牌、跨客户端、验真不可用／失败、身份不匹配，分别收敛为固定 `status`。
6. 成功时后端完成验真，把流程置为 `verified`，生成完成 Cookie（`Path=/api/auth/onelink`，10 分钟），`303` 到 `${frontendOrigin}/onelink/callback?status=continue`，响应带 `Cache-Control: no-store`、`Referrer-Policy: no-referrer`。
7. 前端回调页按 `status` 分流；`continue` 时立刻 `POST /api/auth/onelink/complete`，带完成 Cookie 与 `credentials: 'include'`。
8. `complete` 按流程与身份决定：已绑定用户直接登录；首次用户按上游手机号自动合并／开号，或返回 `ONELINK_ACCOUNT_CHOICE_REQUIRED` 让用户选择；`bind` 意图只写绑定。成功后签发 Mio 登录态并清理完成 Cookie。

### 5.2 跨前端 token 模式

1. 第三方前端 `POST /api/auth/onelink/start`，传 `{intent, mode:"token", returnOrigin}`，并携带自身请求凭证：优先 `Authorization`，其次 `X-OnLink-Request-Token`。
2. 后端校验 `returnOrigin` 在 `MIO_ONELINK_SSO_ALLOWED_RETURN_ORIGINS` 白名单内，创建带 `credential_mode="token"`、`owner_hash`、`return_origin`、`client_key` 的流程；不下发 state／完成 Cookie。
3. 第三方前端同样用 `enc` 跳转万联。万联回调仍直达 Mio 后端。
4. 回调按 `state` 解析流程；token 流程忽略浏览器残留 Cookie，验真成功后 `303` 到 `${returnOrigin}/onelink/callback?status=…&flow=<flowId>`，不下发完成 Cookie。
5. 第三方前端用 `flow` 与**同一请求凭证**调用 `POST /api/auth/onelink/complete`。后端校验 `owner_hash`、`credential_mode` 与流程状态，完成登录／绑定。
6. Cookie 流程的 `flow` 不能被 token 流程使用，反之亦然；凭证不匹配、流程已消费、origin 不在白名单分别拒绝。

### 5.3 回调状态与落地页

回调统一 `303`，`Location` 只含固定路径与 `status`（token 模式另含 `flow`），绝不携带 `access_token`、`refresh_token`、`sub`、手机号或 `candidateToken`。

| status                     | 含义                                             | 前端动作                          |
| -------------------------- | ------------------------------------------------ | --------------------------------- |
| `continue`                 | 授权与验真成功，可完成登录                       | 立即调用 `complete`               |
| `unauthorized`             | 用户拒绝授权                                     | 提示后可重新发起                  |
| `state_missing`            | query 与 Cookie 都没有 state                     | 重新发起；检查 Cookie／存储       |
| `state_mismatch`           | query 与 Cookie 不一致，或只有 query 没有 Cookie | 重新发起；跨域场景改用 token 模式 |
| `state_invalid`            | state 查不到流程                                 | 重新发起                          |
| `state_replayed`           | 同一 state 已被使用                              | 重新发起                          |
| `state_expired`            | 超过 10 分钟                                     | 重新发起                          |
| `invalid_response`         | 万联未回传可用令牌                               | 重新发起                          |
| `cross_client_unsupported` | 只回传 `openId`+`secret`，无可用令牌             | 提示联系管理员                    |
| `verification_unavailable` | 验真合同缺失或验真服务不可用                     | 联系管理员检查配置                |
| `verification_failed`      | 令牌被万联明确拒绝或验真执行失败                 | 重新发起；持续失败查日志          |
| `identity_mismatch`        | issuer／clientId 与本环境登记不符                | 联系管理员核对登记                |

`complete` 阶段的账号禁用、会话切换、验证码错误、身份冲突等不再回写 URL，只通过结构化 JSON 返回（见 §6.3）。

## 6. HTTP 契约

### 6.1 POST /api/auth/onelink/start

**身份**：`login` 允许匿名；`bind` 要求当前浏览器持有有效 Mio 会话。token 模式还要求调用方凭证。

**输入**（严格 JSON，拒绝额外字段）：

- Cookie 模式：`{intent:"login"|"bind"}`。
- token 模式：`{intent:"login"|"bind", mode:"token", returnOrigin:"https://third.example.com"}`。

**成功 200**：

```json
{
  "authorizeUrl": "https://www.onelinkai.cloud/authorize",
  "payload": {
    "clientType": "web",
    "clientName": "miioo",
    "name": "miioo",
    "url": "https://mio.example.com",
    "callback": "https://mio.example.com/api/auth/callback/onelink?state=…",
    "timestamp": 1765000000000,
    "state": "…",
    "loginMode": "direct",
    "authScopes": { "profile": true, "phone": true, "realName": false }
  }
}
```

- `loginMode` 与 `authScopes` 仅在 `direct` 模式出现；`legacy` 模式整个字段缺席，不返回 `null`。
- `timestamp` 为当前毫秒 epoch；万联按 5 分钟窗口校验，前端不得缓存 `start` 结果。
- `callback` 保留 `MIO_ONELINK_SSO_CALLBACK_URL` 原有 query，仅替换／追加 `state`。

**副作用**：创建 10 分钟有效的 `pending` 流程；Cookie 模式写 state Cookie（`mio.onelink_state`，`Path=/api/auth/callback/onelink`，HttpOnly，SameSite=Lax，HTTPS 带 Secure）；token 模式默认不写 Cookie，写 `credential_mode`／`owner_hash`／`return_origin`／`client_key`，是否额外下发 state Cookie 由 U4 的 C0 冻结，回调始终忽略残留旧 Cookie。

**错误**：非法输入 400；`bind` 无有效会话 401；未配置或客户端未登记 503；回调地址／前端 origin 非法 503。

### 6.2 GET /api/auth/callback/onelink

**身份**：发起浏览器的 state Cookie（Cookie 模式）或调用方凭证（token 模式）。不要求 Mio 会话。

**输入 query**：`access_token`、`refresh_token`、`openId`（别名 `open_id`）、`secret`、`unauthorized`、`state`。未知 query 不参与决策。

**处理顺序**：

1. 清理到期流程中的手机号与令牌密文（有界，最多 100 条）。
2. 读取 state Cookie；`effective_state = query.state || cookie`。query 与 cookie 同时存在且不一致 → `state_mismatch`；只有 query、没有 cookie 且非 provider-initiated → `state_mismatch`。
3. 无 state 且无 Cookie：带 `access_token` → provider-initiated 登录流程（只允许 `login`）；不带 `access_token` → `state_missing`。
4. 其他情况按 `state_hash` 锁定流程：不存在 → `state_invalid`；不是 `pending` → `state_replayed`；过期 → `state_expired`；`unauthorized=true` → `rejected`；无 access_token 但有 `openId`+`secret` → `cross_client_unsupported`；无 access_token → `invalid_response`。
5. 先置 `verifying` 并提交，阻止并发／重放使用同一 state；再执行验真。验真不可用／拒绝／异常分别收敛为 `verification_unavailable`／`verification_failed`。
6. 校验 issuer、clientId、subject；clientId 与登记值不一致（bootstrap 模式除外）或 issuer 不匹配 → `identity_mismatch`。
7. 成功：流程置 `verified`，写 issuer／client_id／subject／手机号（明文仅用于完成，消费时清空）／脱敏手机号／昵称／头像／`identity_trust`；Cookie 模式生成完成 Cookie 并 `303` `status=continue`；token 模式 `303` 到 `returnOrigin/onelink/callback?status=continue&flow=<id>`。

**成功／失败响应**：始终 `303`，带 `Cache-Control: no-store`、`Pragma: no-cache`、`Referrer-Policy: no-referrer`。Cookie 模式回调成功时设置完成 Cookie（`mio.onelink_completion`，`Path=/api/auth/onelink`，10 分钟，HttpOnly；`COOKIE_SECURE=true` 时用 `SameSite=None; Secure`，否则 `SameSite=Lax`；配置 `MIO_ONELINK_SSO_COMPLETION_COOKIE_DOMAIN` 时改用 `mio.onelink_completion_shared`）。token 模式不设置完成 Cookie。

**日志**：该路径的 query 在响应开始时从共享 ASGI scope 清空，访问日志不得记录 `access_token`、`refresh_token`、`openId` 或 `secret`。

### 6.3 POST /api/auth/onelink/complete

**身份**：Cookie 模式要求完成 Cookie；token 模式要求 `flow` 与同一调用方凭证。`bind` 还要求当前 Mio 会话与流程发起用户一致。

**输入**（严格 JSON，拒绝额外字段）：

- 已绑定用户直接登录：`{}` 或 `{flow:"<id>"}`（token 模式必须带 `flow`）。
- 首次创建：`{choice:"create"}`。
- 关联已有手机号账号：`{choice:"link_existing", phone:"13800138000", smsCode:"123456"}`（`phone` 为 11 位大陆号，`smsCode` 为 4–6 位）。
- token 模式：以上字段加 `flow`；凭证头必须与 `start` 相同。

**成功**：

```json
{
  "status": "authenticated",
  "access_token": "…",
  "refresh_token": "…",
  "token_type": "bearer",
  "phone_bound": false,
  "account_action": "merged"
}
```

`bind` 意图成功返回 `{ "status": "bound" }`。`access_token`／`refresh_token` 的 mio 实现方式见 §11 U3 的 C0 决定；无论采用何种桥接，前端消费语义必须与 1.5.1 一致。

**错误（结构化 `detail.code`）**：

| HTTP | code                                             | 含义                                     |
| ---- | ------------------------------------------------ | ---------------------------------------- |
| 400  | `ONELINK_FLOW_NOT_FOUND`                         | 缺完成 Cookie／flow，或流程失效、过期    |
| 400  | `ONELINK_FLOW_REPLAYED`                          | 流程已被消费                             |
| 400  | `ONELINK_IDENTITY_UNVERIFIED`                    | 流程缺少服务端验真身份                   |
| 403  | `ONELINK_ACCOUNT_UNAVAILABLE`                    | 身份对应的 Mio 账号被停用                |
| 403  | `ONELINK_BIND_SESSION_CHANGED`                   | 绑定时当前登录账号已变化                 |
| 409  | `ONELINK_ACCOUNT_CHOICE_REQUIRED`                | 首次登录，需选择创建或关联               |
| 409  | `ONELINK_IDENTITY_ALREADY_BOUND`                 | 该万联身份已绑定其他 Mio 账号            |
| 409  | `ONELINK_USER_ALREADY_BOUND`                     | 当前 Mio 账号已绑定其他万联身份          |
| 409  | `ONELINK_ACCOUNT_MERGE_BLOCKED`                  | 手机号已属于其他账号，自动合并被阻止     |
| 409  | `ONELINK_IDENTITY_CONFLICT`                      | 并发唯一约束冲突                         |
| 422  | `ONELINK_EXISTING_ACCOUNT_VERIFICATION_REQUIRED` | 选择关联但缺手机号／验证码               |
| 404  | `ONELINK_EXISTING_ACCOUNT_NOT_FOUND`             | 手机号没有可关联的活跃账号               |
| 400  | `ONELINK_SMS_CODE_INVALID`                       | 验证码错误                               |
| 429  | `ONELINK_SMS_CODE_TOO_MANY_ATTEMPTS`             | 验证码错误次数过多                       |
| 400  | `ONELINK_SMS_CODE_EXPIRED`                       | 验证码失效                               |
| 503  | `ONELINK_SMS_SERVICE_UNAVAILABLE`                | 短信服务不可用                           |
| 503  | `ONELINK_UNAVAILABLE`                            | 万联未配置／未登记（与现行门控语义对齐） |

### 6.4 管理端

路径沿用 mio 现行 `/api/v1/admin/onelink/sso`，方法与字段按 1.5.1：

| 方法 | 路径                                  | 用途                                                                                                                          |
| ---- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| GET  | `/api/v1/admin/onelink/sso`           | 读取 `environment`、`clientName`、`clientId`、`status`、最近错误、`loginMode`、`authScopes`、`phoneAutoAccount`。不返回密钥。 |
| POST | `/api/v1/admin/onelink/sso/register`  | 固定 `{"clientName":"miioo"}` 注册；处理 `200`／`362`／`363`／`364` 与异常。                                                  |
| PUT  | `/api/v1/admin/onelink/sso/client-id` | 仅在 `status=needs_client_id_confirmation` 且无 `clientId` 时补录一次。                                                       |

`status` 取值：`unregistered`、`registered`、`needs_client_id_confirmation`。注册响应业务码 `200`（HTTP 2xx）且 `data.clientId` 非空、`data.clientName=miioo` → `registered`；`362` 且本地已有 `clientId` → 保持 `registered`，否则 `needs_client_id_confirmation`；`363`／`364` 与网络、HTTP、响应缺字段统一脱敏为 502，不覆盖已有可用配置。管理接口仅管理员可调用，审计只记录操作、环境、业务码与 `traceId`。

### 6.5 客户端必须满足

- `start` 与 `complete` 必须带 `credentials: 'include'`；不得缓存 `start` 返回的 `payload` 或 `authorizeUrl`，每次点击重新发起。
- 用 32 字节 `VITE_DECRYPTION_KEY` 对 `payload` 做 AES-256-GCM，`enc` 格式为 `base64(iv):base64(authTag):base64(ciphertext)`；密钥长度不符时本地报错，不发送请求。
- 回调页只读取 `status`（token 模式另读 `flow`），不尝试从 URL 读取令牌；处理后清理 query，防止刷新重复执行。
- `continue` 后立即 `complete`；收到 `409 ONELINK_ACCOUNT_CHOICE_REQUIRED` 再展示“创建新账号／关联已有账号”；成功后按返回的登录态落地，并回读 `/api/v1/me` 或 `/api/v1/me/profile` 确认身份。
- token 模式把调用方凭证保存在自身安全存储中，`start` 与 `complete` 使用同一凭证；不得把凭证放入 URL、日志或第三方可见的埋点。

## 7. 令牌验真、身份与账号归属

### 7.1 验真模式

| 模式               | 行为                                                                                                                                                 | 适用                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `strict`（默认）   | 万联未提供可用的 JWKS／公钥／issuer 合同时拒绝一切令牌；`ONELINK_SSO_ISSUER` 必须显式配置。                                                          | 生产 fail-closed           |
| `introspect`       | `POST MIO_ONELINK_SSO_INTROSPECT_URL`，正文 `{token, clientType}`，依次尝试 `miioo`、`router`、`web`；仅 `data.active === true` 放行；身份取自响应。 | 生产推荐                   |
| `local_unverified` | 只解码 JWT payload，不验签、不校验过期；`APP_ENV=production` 且未开 bootstrap 时拒绝。                                                               | 仅受控测试／联调，生产禁止 |

`introspect` 请求使用服务端配置的超时（默认 8 秒）、禁止重定向、限制响应体积；失败不重试，返回脱敏错误。验真响应身份字段优先级：

- 用户标识：`userDetails.userId|user_id|id|openId|open_id` → `tokenDetails.subject|sub|userId|user_id` → JWT claims `sub|subject|userId|user_id`。
- 客户端标识：`tokenDetails.clientId|client_id` → claims `client_id|clientId|azp|aud` → 本地登记 `clientId`；上游回 `miioo` 名称时归一为本地登记 `clientId`。
- issuer：`tokenDetails.issuer|iss` → claims `iss|issuer` → 上游 origin。
- 手机号：`phone|phoneNumber|phone_number|mobile|mobilePhone|mobile_phone|tel|telephone`，规范化为大陆 11 位；不能从昵称、邮箱推断同人。
- 昵称／头像：`nickname|nickName|userName|username|name|displayName` 与 HTTPS 头像字段；只用于新账号展示，不覆盖已有用户自行编辑的资料。
- 上游会话／设备：仅在后续远程退出范围启用；本期不落库。

`provider-initiated`（无 state 的主动登录）在 `local_unverified` 下默认拒绝，只有显式 `MIO_ONELINK_SSO_ALLOW_UNVERIFIED_PROVIDER_LOGIN=true` 才放行；`local_unverified` 的手机号自动合并还需 `MIO_ONELINK_SSO_ALLOW_UNVERIFIED_PHONE_AUTO_ACCOUNT=true`，缺号补查需 `MIO_ONELINK_SSO_PHONE_PROFILE_LOOKUP=true`。生产建议只开 `introspect`，上述降级开关保持关闭。

### 7.2 身份唯一性

万联身份由 `(issuer, client_id, subject)` 唯一确定，不按手机号、昵称或邮箱推断同人；一个 Mio 用户至多一个万联身份。1.5.1 使用独立 `onelink_identities` 表；mio 现行使用 Better Auth `account(providerId='onelink', accountId=sub)`，无法表达 issuer／clientId 维度。本期 C0 必须在以下两种方案中选定并写入规范：

- **方案 A（推荐，按 1.5.1）**：新增 `mioOnelinkIdentity` 独立表，唯一键 `(issuer, client_id, subject)` 与 `user_id`；`onelinkBound`、解绑与管理端查询改为读写该表；旧 `account` 中的万联行迁移后删除。
- **方案 B**：扩展 `account`，把 `accountId` 设为 `(issuer, client_id, subject)` 的可逆稳定编码（如 JSON 数组的 Base64URL，避免分隔符冲突）；需要同时迁移旧行并提供展示用 `sub` 的读取映射。

未选定前不得同时写两张表或保留双读。

### 7.3 手机号自动合并／开号

`introspect` 返回可用手机号且 `MIO_ONELINK_SSO_PHONE_AUTO_ACCOUNT=true` 时，按 1.5.1 处理：

| 结果            | 条件与行为                                                                                         |
| --------------- | -------------------------------------------------------------------------------------------------- |
| `merged`        | 手机号已属于一个活跃、未注销的 Mio 账号；为该账号写万联身份，更新最近登录，不覆盖资料、不搬资产。  |
| `created`       | 手机号没有账号；创建新用户，`phoneNumber` 为该号、`phoneNumberVerified=true`、`phone_bound=true`。 |
| `bound_phone`   | 万联身份已绑定某账号，但该账号缺手机号，且号码未被他人占用；补写手机号。                           |
| `merge_blocked` | 号码属于其他账号；不并号、不改号，照常登录，返回 `account_action="merge_blocked"`。                |

手机号已属于另一账号且该账号已绑定其他万联身份 → `409 ONELINK_ACCOUNT_MERGE_BLOCKED`，不自动合并两个既有账号。拿不到手机号或开关关闭 → 回到 `ONELINK_ACCOUNT_CHOICE_REQUIRED` 的显式选择流程。

### 7.4 显式选择与绑定

- `create`：同一事务内创建 `name="万联用户"`、占位邮箱、空手机号、`phoneNumberVerified=false` 的新用户，写身份关联，签发会话；后续可经现有 `/api/auth/phone-binding/*` 补绑空闲手机号。
- `link_existing`：必须提供手机号与验证码；只查找已存在、已验证、未禁用、未注销的账号，绝不建号；验证码按本流程专用挑战单次消费，错误／过期／次数过多的错误码见 §6.3。
- `bind`：只允许把身份写到 `start` 时的原账号；发起与完成之间切换账号返回 `ONELINK_BIND_SESSION_CHANGED`；已绑定其他万联身份返回 `ONELINK_USER_ALREADY_BOUND`；身份已属于他人返回 `ONELINK_IDENTITY_ALREADY_BOUND`。
- 所有最终写入使用单事务与用户／身份锁；唯一约束冲突完整回滚，不留孤儿用户或半个绑定。

## 8. 数据、Cookie 与迁移

### 8.1 表与字段

按 1.5.1 结构建立（表名在 C0 冻结，建议保留 `mioOnelink*` 前缀）：

| 表（1.5.1 名称）             | 关键字段                                                                                                                                                                                                                                                                                          | 约束／索引                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `onelink_sso_client_configs` | `environment`、`client_name`、`client_id`、`status`、`last_error_code`、`last_error_message`、`last_trace_id`、`updated_by`、时间戳                                                                                                                                                               | 唯一 `(environment, client_name)`；`environment` 索引                                      |
| `onelink_sso_flows`          | `state_hash`、`intent`、`user_id`、`status`、`completion_hash`、`issuer`、`client_id`、`subject`、`phone`、`phone_masked`、`profile_nickname`、`profile_avatar_url`、`identity_trust`、`expires_at`、`consumed_at`；token 模式另加 `credential_mode`、`owner_hash`、`return_origin`、`client_key` | 唯一 `state_hash`、`completion_hash`；`state_hash`／`status`／`expires_at`／`user_id` 索引 |
| `onelink_identities`         | `issuer`、`client_id`、`subject`、`user_id`、`created_at`                                                                                                                                                                                                                                         | 唯一 `(issuer, client_id, subject)`、唯一 `user_id`                                        |

`status` 至少覆盖 `pending`、`verifying`、`verified`、`consumed`、`rejected`、`failed`、`expired`。流程表只存 state／completion 的 SHA-256 摘要，不存明文 Cookie；手机号仅在完成前临时保存，消费时置空；本期不保存上游 access／refresh token 或 `onelink_sso_sessions`。

### 8.2 Cookie

| Cookie                          | 路径                         | 期限 | 属性                                                                |
| ------------------------------- | ---------------------------- | ---- | ------------------------------------------------------------------- |
| `mio.onelink_state`             | `/api/auth/callback/onelink` | 600s | HttpOnly、SameSite=Lax、HTTPS Secure；`Max-Age` 与流程一致          |
| `mio.onelink_completion`        | `/api/auth/onelink`          | 600s | HttpOnly；`COOKIE_SECURE=true` 时 `SameSite=None; Secure`，否则 Lax |
| `mio.onelink_completion_shared` | `/api/auth/onelink`          | 600s | 跨域共享完成域时替代上项；清理时同时清理普通名称与遗留 host-only 值 |

token 模式不设置上述 Cookie。Cookie 名称在 HTTPS 下带 `__Secure-` 前缀，实际部署按 `MIO_AUTH_BASE_URL` 与现有认证适配器规则生成。

### 8.3 迁移与启动

- 客户端配置、流程、身份表由显式迁移创建；`pnpm auth:migrate` 或对应认证迁移入口应用，启动时只做结构核对，不自动建表。
- 旧 `mioOneLinkPending` 的存量行：未完成且未过期的登录／绑定候选如何迁移到新流程表，或直接失效并清理，须在 C0 决定；不得把旧 `candidateToken` 当作新完成凭证。
- 旧 `account(providerId='onelink')` 行按 §7.2 选定方案迁移；迁移失败保留冲突供人工处理，不静默删除或合并。
- 流程清理：创建时最多清理 100 条过期至少 10 分钟的记录；回调前清理到期流程中的敏感字段；不新增常驻清理 Worker。
- 迁移与回滚都要可重复执行；启动检查失败拒绝装载认证插件，而不是降级运行。

### 8.4 旧接口与旧数据退役

按 1.5.1 契约，以下 v1 入口不再对外提供：`GET /api/auth/onelink/pending`、`POST /api/auth/onelink/cancel`、`PATCH /api/v1/admin/onelink/sso`、`GET/POST` 旧 `pending`／`candidateToken` 消费方式。退役需在同一变更内完成路由删除、规范更新、测试替换与旧表清理；不为旧客户端保留双写或静默兼容层。若评审要求保留过渡期，必须单独列出旧接口的期限、负责人和删除条件。

## 9. 配置

变量名按 mio 前缀映射 1.5.1 同名语义；默认值与 1.5.1 一致，部署环境可覆盖。C0 冻结最终名称并写入 `.env.example`。

| 1.5.1 变量                                        | mio 变量（建议）                           | 默认／语义                                                                  |
| ------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------- |
| `ONELINK_SSO_REGISTER_URL`                        | `MIO_ONELINK_SSO_REGISTER_URL`             | 默认生产注册地址；HTTPS                                                     |
| `ONELINK_SSO_AUTHORIZE_URL`                       | `MIO_ONELINK_SSO_AUTHORIZE_URL`            | 默认生产授权地址；HTTPS                                                     |
| `ONELINK_SSO_INTROSPECT_URL`                      | `MIO_ONELINK_SSO_INTROSPECT_URL`           | 默认生产 `getUserInfo`；`introspect` 模式必需                               |
| `ONELINK_SSO_CALLBACK_URL`                        | `MIO_ONELINK_SSO_CALLBACK_URL`             | 必填，固定 HTTPS 回调地址                                                   |
| `ONELINK_SSO_FRONTEND_ORIGIN`                     | `MIO_ONELINK_SSO_FRONTEND_ORIGIN`          | 必填，固定前端 origin；`303` 落点                                           |
| `ONELINK_SSO_ISSUER`                              | `MIO_ONELINK_SSO_ISSUER`                   | 可选；`strict` 模式必须显式配置                                             |
| `ONELINK_SSO_VERIFIER_MODE`                       | `MIO_ONELINK_SSO_VERIFIER_MODE`            | 默认 `strict`；可选 `introspect`／`local_unverified`                        |
| `ONELINK_SSO_BOOTSTRAP_MODE`                      | `MIO_ONELINK_SSO_BOOTSTRAP_MODE`           | 默认 `false`；仅测试用于 362 后自动回填 clientId，生产禁止                  |
| `ONELINK_SSO_LOGIN_MODE`                          | `MIO_ONELINK_SSO_LOGIN_MODE`               | 默认 `auto`；`auto` 时生产 `legacy`、其余 `direct`；可选 `direct`／`legacy` |
| `ONELINK_SSO_AUTH_SCOPES`                         | `MIO_ONELINK_SSO_AUTH_SCOPES`              | 默认 `profile,phone`；解析逗号／分号／竖线，未知项忽略                      |
| `ONELINK_SSO_PHONE_AUTO_ACCOUNT`                  | `MIO_ONELINK_SSO_PHONE_AUTO_ACCOUNT`       | 默认 `true`                                                                 |
| `ONELINK_SSO_ALLOW_UNVERIFIED_PHONE_AUTO_ACCOUNT` | 同名 `MIO_` 前缀                           | 默认 `false`；仅 `local_unverified` 使用                                    |
| `ONELINK_SSO_PHONE_PROFILE_LOOKUP`                | `MIO_ONELINK_SSO_PHONE_PROFILE_LOOKUP`     | 默认 `false`；未验签模式补手机号                                            |
| `ONELINK_SSO_ALLOW_UNVERIFIED_PROVIDER_LOGIN`     | 同名 `MIO_` 前缀                           | 默认 `false`；provider-initiated 登录的未验签例外                           |
| `ONELINK_SSO_STATE_TTL_SECONDS`                   | `MIO_ONELINK_SSO_STATE_TTL_SECONDS`        | 默认 `600`                                                                  |
| `ONELINK_SSO_COMPLETION_TTL_SECONDS`              | `MIO_ONELINK_SSO_COMPLETION_TTL_SECONDS`   | 默认 `600`                                                                  |
| `ONELINK_SSO_COMPLETION_COOKIE_DOMAIN`            | `MIO_ONELINK_SSO_COMPLETION_COOKIE_DOMAIN` | 默认空；跨域完成域                                                          |
| `ONELINK_SSO_REQUEST_TIMEOUT_SECONDS`             | `MIO_ONELINK_SSO_REQUEST_TIMEOUT_SECONDS`  | 默认 `8`                                                                    |
| `ONELINK_SSO_TOKEN_MODE_ENABLED`                  | `MIO_ONELINK_SSO_TOKEN_MODE_ENABLED`       | 默认 `true`，仅显式 `mode:"token"` 生效                                     |
| `ONELINK_SSO_ALLOWED_RETURN_ORIGINS`              | `MIO_ONELINK_SSO_ALLOWED_RETURN_ORIGINS`   | 默认空；逗号分隔的精确 origin，token 模式必需                               |

`COOKIE_SECURE`／`COOKIE_DOMAIN` 等通用 Cookie 配置沿用认证底座；生产必须 HTTPS。任何 URL 必须是 `https:` 且不含用户凭据；测试回环允许 `http://localhost`／`127.0.0.1`。

按 1.5.1，发起授权的 `enc` 由前端完成，服务端不再持有 `MIO_ONELINK_SSO_ENC_KEY`；该变量、管理端 `hasEncryptionKey`／`authorizeOrigin` 等旧视图字段随本期退役，`.env.example` 与 `docs/apis/admin.md` 同步删除。前端构建密钥统一为 `VITE_DECRYPTION_KEY`，不得写入仓库或服务端日志。

## 10. 安全边界

- **前端 `enc` 密钥不是服务端秘密**：1.5.1 将 32 字节 AES-256-GCM 密钥注入前端构建（`VITE_DECRYPTION_KEY`）。它只能防止明文参数直读，不能防御拿到前端包的攻击者。PRD 保留该方式以对齐 1.5.1，但不得把它宣传为机密性保障；生产密钥轮换需与万联同步。
- **回调查询串含令牌**：必须启用等价于 1.5.1 的访问日志脱敏；反向代理、APM、埋点也不得记录完整 query。`303` 落点只带 `status`（token 模式另带 `flow`）。
- **state 与完成凭证分离**：state Cookie 只用于回调；完成 Cookie 只用于 `complete`；二者都是 HttpOnly、短时、单次消费。token 模式用调用方凭证与 `owner_hash` 代替 Cookie，不允许用 `flow` 绕过凭证。
- **验真 fail-closed**：`strict` 在缺少合同前拒绝；`local_unverified` 生产禁止；provider-initiated 登录默认只允许服务端验真。`identity_trust` 记录 `verified`／`unverified`，不得把未验签身份写成已验证。
- **身份唯一与并发**：双重唯一约束 + 行锁 + 单次状态转换；并发、重放、迟到回调不得覆盖已完成的归属。
- **账号安全**：禁用／注销账号统一拒绝；不自动合并两个既有账号；不按手机号暗中建号（仅自动合并／开号分支按 §7.3）；`link_existing` 绝不建号。
- **日志与审计**：不记录上游令牌、原始手机号、AES 密钥、Cookie 原文；管理端审计只保留操作、环境、业务码、`traceId`。

## 11. 本期开发单元与 C0／C1

生命周期定义沿[当前任务的生命周期](../../coordination.md#当前任务的生命周期)。各单元须在取得对应实施授权后进入 `C1_IMPLEMENTATION`；本文评审通过不自动授予代码实施权限。建议顺序：U1 → U2 → U3；U4 依赖 U2/U3 的流程与完成契约，可与 U3 并行开发、在装配前对齐。

| 单元与顺序                          | 结果与范围／非目标                                                                                                                                                                                                                                                     | C0 就绪条件（决定、授权、依赖、缺口）                                                                                                                                                                                                                                                                      | C1 实施要点、验收与接受条件                                                                                                                                                                                                                   |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1 `onelink-sso-foundation`         | **结果**：环境变量解析与校验、客户端配置表、流程表、身份表、显式迁移、启动结构检查、管理端 `GET status`／`POST register`／`PUT client-id`、回调日志脱敏骨架、旧 v1 表与接口退役方案。<br>**非目标**：不实现发起、回调、完成业务。                                      | **决定**：配置名与默认值、表名／列／索引、身份方案 A/B、旧数据迁移或失效策略、管理端是否保留热开关（按 1.5.1 默认退役）、管理端路径沿用 `/api/v1`。<br>**依赖**：认证 PostgreSQL、现有管理员会话与审计。<br>**缺口**：生产 `clientId` 获取方式、完成域名。                                                 | 迁移可重复执行并通过启动核对；管理端 `200/362/363/364`、非法 `clientId`、普通用户拒绝、旧配置保留；旧表不再被读写；`pnpm guard` 模块边界通过；规范与 `.env.example` 更新。                                                                    |
| U2 `onelink-start-callback`         | **结果**：`POST /start` 返回 `{authorizeUrl,payload}`；state／完成 Cookie；`GET /callback/onelink` 状态机、provider-initiated、跨客户端、固定 `303` 与日志脱敏。<br>**非目标**：不写永久身份、不建号、不发会话。                                                       | **决定**：`payload` 字段与 `loginMode`／`authScopes` 规则、Cookie 名称／属性、`status` 枚举、`303` 固定落点、`frontendOrigin` 与回调地址校验。<br>**依赖**：U1 的流程表与配置；万联 `getUserInfo` 合同。<br>**缺口**：真实回调域名登记。                                                                   | 覆盖同意／拒绝／缺 state／不匹配／无效／重放／过期／无令牌／跨客户端／验真不可用／验真失败／身份不匹配；并发 callback 只允许一次进入 `verifying`；GET 零永久 `user`／`account` 写入；访问日志无 query 令牌；真实浏览器回跳与 `303` 落点核对。 |
| U3 `onelink-complete-identity`      | **结果**：完成 Cookie／token 凭证、已绑定登录、`create`／`link_existing`、手机号自动合并／开号、`bind`、身份唯一与并发、`onelinkBound` 与解绑适配、登录态签发与令牌响应桥接。<br>**非目标**：不实现远程退出／刷新／上游会话保管。                                      | **决定**：令牌响应桥接（Better Auth 会话 token 作为 `access_token` 还是仅 Cookie）、身份方案 A/B、手机号字段与 `account_action`、短信模式、旧 `account` 迁移。<br>**依赖**：U2 的 `verified` 流程；现有手机挑战与短信预算；Better Auth 会话签发。<br>**缺口**：生产手机号字段名待真实 `getUserInfo` 核实。 | 覆盖已绑定／首次创建／关联已有／自动合并四种 `account_action`、拿不到手机号回退二选一、禁用／注销拒绝、验证码三态、绑定串号、并发建号与绑定、重放、重复提交幂等、旧数据迁移；签发后 `/api/v1/me` 与 `/api/v1/me/profile` 身份一致。           |
| U4 `onelink-token-mode`             | **结果**：`start` 的 `mode="token"`／`returnOrigin`／调用方凭证；流程 `credential_mode`／`owner_hash`／`return_origin`／`client_key`；回调按 origin `303` 带 `flow`；`complete` 同凭证解锁；Cookie 流程与 token 流程隔离。<br>**非目标**：不改变同站 Cookie 模式语义。 | **决定**：凭证形态（前端自持 request token 先上线，或服务端可验证 token 目标态）、头名、`owner_hash` 算法、白名单格式、错误码、是否下发 state Cookie。<br>**依赖**：U2／U3 的流程与完成契约；本模式无 1.5.1 已提交源码，须冻结设计。<br>**缺口**：第三方前端 origin 清单与凭证联调。                       | 覆盖无 Cookie、跨 origin、白名单外拒绝、凭证缺失／不一致／重放、`flow` 与 Cookie 互斥、残留旧 Cookie 忽略、`303` 只回登记 origin 且不带令牌；双域浏览器与第三方前端联调记录。                                                                 |
| U5 `onelink-norms-and-verification` | **结果**：规范正文、迁移/回滚说明、验收记录、旧成果对账；不改写已接受历史。<br>**非目标**：不新增业务能力。                                                                                                                                                            | **依赖**：U1–U4 的实际契约冻结。<br>**决定**：哪些规范章节替换、哪些旧成果保留历史。                                                                                                                                                                                                                       | `docs/auth.md`、`docs/apis/auth.md`、`docs/apis/admin.md`、`docs/integrations/onelink-sso.md`、`.env.example` 与实际实现对账；质量审查、规范对账、覆盖 `pnpm check` 的当前有效结论；真实万联环境与浏览器证据单独记录。                        |

## 12. 验收

### 12.1 自动化与人工审查

| 维度       | 必须覆盖                                                                                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 发起       | 匿名 `login`、已登录 `bind`、未登记／未配置、非法 `intent`／`returnOrigin`、`direct` 与 `legacy` 的 `payload` 差异、timestamp 为当前毫秒。                                                    |
| 回调       | 同意、拒绝、缺 state、query／Cookie 不匹配、只有 query 无 Cookie、无效／重放／过期、无令牌、`openId+secret`、provider-initiated、验真不可用／失败、issuer／clientId 不匹配。                  |
| 完成       | 已绑定登录、`create`、`link_existing`、手机号 `merged`／`created`／`bound_phone`／`merge_blocked`、无手机号回退二选一、禁用／注销、验证码错误／过期／次数过多、绑定串号、重放、并发唯一冲突。 |
| token 模式 | 无 Cookie 发起与完成、跨 origin、白名单外拒绝、凭证缺失／不一致、`flow` 重放、Cookie 流程不能用 `flow`、残留旧 Cookie 被忽略、`303` 不带令牌。                                                |
| 数据与迁移 | 显式迁移、启动结构检查、旧 `mioOneLinkPending` 与旧 `account` 万联行迁移／退役、流程清理、失败回滚、迁移重复执行。                                                                            |
| 安全       | 回调 query 不进入访问日志／APM；重定向不含令牌；上游令牌不落普通日志；Cookie 属性（HttpOnly／SameSite／Secure／Path／Max-Age）；普通用户不能调用管理接口。                                    |
| 回归       | 现有手机号、微信、邮箱密码、会话、`/api/v1/me`、`/api/v1/me/profile`、`DELETE /api/v1/me/onelink`、管理端登录与审计。                                                                         |
| 真实行为   | 真实万联测试环境：授权页、客户端登记或 `362` 补录、回调域、手机号字段、自动合并／开号、双域 token 模式；记录环境、候选、脱敏结果与未覆盖项。                                                  |
| 审查       | 源码 `quality-review`（算法成本、未使用公共函数、复用现有实现）、规范三方对账、`norms-review`；自动化通过不替代真实浏览器与人工接受。                                                         |

### 12.2 外部契约偏差清单（必须逐项确认）

| 偏差                                             | 原因                                                                | 默认处理                                                                                           |
| ------------------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 完成响应是否返回 `access_token`／`refresh_token` | mio 现行 Better Auth 只有会话 Cookie，1.5.1 返回 JWT 对             | 已实现：只设置 Better Auth 会话 Cookie，返回 `status`／`phone_bound`／`account_action`，不返回 JWT |
| 身份存储用独立表还是扩展 `account`               | 1.5.1 唯一键含 issuer／clientId；mio 现行只有 `sub`                 | 已实现方案 A：`mioOnelinkIdentity` 独立表，旧 `account` 万联行迁移                                 |
| 管理端路径与热开关                               | 1.5.1 无热开关，路径为 `/api/admin/...`；mio 为 `/api/v1/admin/...` | 路径沿用 `/api/v1/admin`；保留 mio 热开关与 `PATCH`；`PUT client-id` 待后续实现                    |
| 远程退出／刷新／上游会话                         | 1.5.1 的 `onelink_sso_sessions` 与 `remote_logout` 超出本期登录范围 | 本期不实现；另立 PRD                                                                               |
| 上游令牌保管                                     | 1.5.1 为远程退出加密保存 token bundle；本期不实现该能力             | 已实现：上游令牌只在回调／完成当次内存使用，不落库                                                 |
| Cookie 名称前缀                                  | 1.5.1 用 `miioo_onelink_*`；mio 统一 `mio.` 前缀                    | 已实现：`mio.onelink_*`，路径与属性按 1.5.1                                                        |
| 未登记／未配置的 503 错误形态                    | 1.5.1 返回字符串 detail；mio 现行使用 `ONELINK_UNAVAILABLE` 错误码  | 已实现：沿用 mio 错误码                                                                            |

### 12.3 文档验收

- 本 PRD 的每个开发单元均说明结果／范围、非目标、C0 就绪条件与 C1 验收，符合[规划交付要求](../../coordination.md#规划交付要求)。
- `documents.json` 登记本 PRD 的稳定身份；交付前运行 `pnpm work documents` 只读核对并保留结果；不更新 `docs/tasks/index.md` 等静态入口。
- 交付前对照用户要求核对用途、位置、入口引用与 Git 忽略状态；文档审阅通过不等于开发就绪或实现接受。

## 13. 风险、未决与后续

| 项                                    | 影响                                      | 处理                                                                     |
| ------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------ |
| 万联 `getUserInfo` 手机号字段名未实测 | 自动合并／开号可能不触发，只剩二选一      | 联调时用脱敏日志记录字段名；C0 不把未知字段当作已验证                    |
| `clientId` 只能人工补录               | 新环境无法自动完成登记                    | 管理端保留 `362` 与 `PUT client-id`；生产登记单独确认                    |
| 前端 `enc` 密钥随包分发               | 不能防御拿到前端包的伪造请求              | 保留服务端验真与 state；生产只用 `introspect`，公网前完成风险评审        |
| `local_unverified` 误用               | 可伪造 JWT 登录                           | 生产禁止；启动与配置检查 fail-closed；真实环境默认 `introspect`          |
| token 模式无已提交源码                | 字段、凭证、错误码可能与 152 历史实现不同 | C0 冻结；以本文与 1.5.1 2026-12-04 设计记录为准，不把历史部署当源码事实  |
| 完成响应令牌桥接                      | 与 Better Auth Cookie 单通道模型冲突      | U3 C0 决定；如改为仅 Cookie，必须在 §12.2 明确记录并取得评审接受         |
| 旧 v1 数据与接口退役                  | 旧客户端／管理端可能中断                  | 同一变更内完成迁移、退役与文档；过渡期如需要，单列期限、负责人与删除条件 |
| 生产老用户迁移                        | 万联身份与手机号归属可能与旧账号不一致    | 生产启用前按既有迁移 PRD 核对映射；开发／测试先用测试账号                |

## 14. 与现行规范、成果的关系

- 本 PRD 取代 [万联 OneLink 登录 PRD](../onelink-login/prd.md) 的 C 端契约与 v1 安全边界；旧 PRD 与其[已接受成果](../onelink-login/complete/report.md)保留历史，不追改。
- 规范更新落点：[认证底座](../../auth.md)（配置、迁移、身份与 Cookie）、[认证 HTTP 契约](../../apis/auth.md)（C 端三入口与状态）、[管理后台契约](../../apis/admin.md)（管理端三入口）、[万联 OneLink SSO 集成契约](../../integrations/onelink-sso.md)（验真、登记、加密与出站）、[集成契约目录](../../integrations/index.md)（入口登记）。
- 代码落点（实施时按实际结构调整）：[认证插件](../../../src/auth/onelink.ts)、[待处理／流程存储](../../../src/auth/onelink-store.ts)、[集成适配](../../../src/integrations/onelink/sso.ts)、[认证配置](../../../src/auth/config.ts)、[认证 HTTP](../../../src/auth/http.ts)、[插件装配](../../../src/plugin.ts)、[管理服务](../../../src/admin/service.ts)、[管理 HTTP](../../../src/admin/http.ts)、[管理存储](../../../src/admin/store.ts)、[管理 schema](../../../src/admin/schema.ts)；新增模块须进入 `harness.config.json` 的生产源码范围。
- 涉及外部依赖时按[集成契约目录](../../integrations/index.md)登记来源；本文涉及万联出站 HTTP、认证 PostgreSQL、短信与 Cookie 部署。

## 15. 评审约定

| 字段               | 本期约定                                                                                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| objective          | 把 1.5.1 的万联登录、第三方浏览器直达后端回调、完成归属与 token 绑定模式，按相同处理方式移植到 mio，并保持旧认证能力不退化。                                         |
| scope              | 万联 OneLink SSO 的配置、迁移、C 端发起／回调／完成、管理端登记、验真、手机号自动合并、token 模式、日志脱敏与规范。                                                  |
| obligations        | 身份唯一与并发安全；state／完成凭证分离；GET 回调零永久写入；上游令牌不入库、不入 URL、不入日志；手机号不暗中搬移账号；管理端仅管理员可用；真实失败不误报成功。      |
| review_dimensions  | 正确性、兼容性、安全、并发与重放、失败恢复、数据迁移、实现复杂度与运维成本。                                                                                         |
| required_evidence  | 隔离 PostgreSQL 与真实 HTTP 的正常／失败／并发／迁移；token 模式双域；真实万联测试环境与浏览器；质量与规范审查；覆盖 `pnpm check` 的当前有效结论。                   |
| prohibited_changes | 不引入第二套用户或独立 JWT 会话（除非 U3 C0 明确接受令牌桥接）；不静默保留 v1 双契约；不自动合并两个既有账号；不把 `local_unverified` 用于生产；不提交、推送或部署。 |
| human_confirmed    | 2026-12-11 项目负责人明确只做万联、严格按 1.5.1 实现方式、纳入跨前端 token 模式；该指令授权本次 PRD 编制与后续经 C0 确认的本地实施，不代表实现已接受。               |
| ai_proposed        | 单元拆分、身份方案 A/B、Cookie 前缀适配、管理端路径沿用、令牌桥接选项为满足上述目标的技术提案，须按实际 Diff 与验证审阅；不能据此扩大支持范围。                      |
| open_decisions     | 令牌响应桥接、身份表方案、热开关去留、旧数据迁移策略、token 模式凭证形态与字段、真实手机号字段名、生产 `clientId` 与回调域。                                         |
| stop_condition     | 交回可审阅候选、当前有效验证与明确缺口；真实证据或人工接受缺项时保持 pending，不伪造完成。                                                                           |
