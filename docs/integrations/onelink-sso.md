# 万联 OneLink SSO 集成契约

## 适用范围与接入事实

本契约适用于 Mio 服务端接入万联 OneLink SSO 的配置读取、管理端客户端登记、发起授权 payload、浏览器直达后端回调、令牌验真、流程存储、账号归属与跨前端 token 模式。实际入口为[OneLink 集成模块](../../src/integrations/onelink/sso.ts)、[认证 OneLink 插件](../../src/auth/onelink.ts)、[流程与身份存储](../../src/auth/onelink-store.ts)、[认证配置](../../src/auth/config.ts)、[管理服务](../../src/admin/service.ts)与[插件装配](../../src/plugin.ts)；C 端 HTTP 见[认证 HTTP 契约](../apis/auth.md#post-apiauthonelinkstart)，管理端见[管理后台契约](../apis/admin.md)，需求与偏差见[对齐 PRD](../tasks/onelink-sso-parity/prd.md)。

当前实现对齐 `mio1.5.1` 的 Cookie 回调模式，并纳入 2026-12-04 设计记录中的 token 绑定模式。运行期仍受服务端配置就绪度与管理端热开关双重门控；热开关是 mio 的额外启用护栏，不是 1.5.1 源码行为。

## 必须遵守的约束

- **配置组 fail-closed**：`MIO_ONELINK_SSO_AUTHORIZE_URL`、`MIO_ONELINK_SSO_REGISTER_URL`、`MIO_ONELINK_SSO_CALLBACK_URL`、`MIO_ONELINK_SSO_FRONTEND_ORIGIN` 四项全部未定义时视为未配置；任一项已定义时四项均须为合法 HTTPS（仅测试回环允许 HTTP）且不含用户凭据，`FRONTEND_ORIGIN` 必须是精确 origin。`MIO_ONELINK_SSO_VERIFIER_MODE=introspect` 时 `MIO_ONELINK_SSO_INTROSPECT_URL` 必填。`MIO_ONELINK_SSO_ENC_KEY` 仅作为旧部署兼容读取，不再要求；发起授权由浏览器用 32 字节 `VITE_DECRYPTION_KEY` 完成 AES-256-GCM。
- **固定出站注册**：`registerOneLinkSsoClient` 仅向配置的 `registerUrl` 发送 `POST {"clientName":"miioo"}`，10 秒真实中止期限、32 KiB 响应上限、`redirect: 'error'`、零自动重试。业务码 `200` 且 `data.clientId` 非空、`data.clientName` 与本环境一致 → `registered`；`362` → `already_exists`；`363`／`364` → `ONELINK_CLIENT_NAME_INVALID`／`ONELINK_CLIENT_TEMPLATE_MISSING`；其余（含网络、HTTP、缺字段、超大响应、重定向）→ `ONELINK_REGISTER_UPSTREAM_FAILED`。既有可用 `clientId` 不被失败或 `362` 覆盖。
- **发起 payload**：`POST /api/auth/onelink/start` 返回 `{authorizeUrl,payload}`。`payload` 精确含 `clientType="web"`、`clientName`、`name`、`url`（固定前端 origin）、`callback`（回调地址追加本次 `state`）、毫秒 `timestamp`、`state`；`loginMode=direct` 时另带 `loginMode` 与 `authScopes`（默认 `profile,phone`，`realName` 默认关闭），`legacy` 时字段缺席。`timestamp` 使用当前 UTC 毫秒，万联按 5 分钟窗口校验，客户端不得缓存 start 结果。
- **浏览器直达回调**：`GET /api/auth/callback/onelink` 由万联 `302` 直接进入后端。Cookie 模式比较 query `state` 与 state Cookie；冲突或只有 query 无 Cookie 为 `state_mismatch`，两者皆无为 `state_missing`。无 state 且带 `access_token` 的万联主动跳转为 provider-initiated 登录。流程 `pending → verifying → verified → consumed` 单次转换；验真前先置 `verifying`，并发与重放不能复用同一 state。成功时 `303` 到固定前端 `/onelink/callback?status=continue`；失败按固定 `status` 收敛。响应统一 `Cache-Control: no-store`、`Pragma: no-cache`、`Referrer-Policy: no-referrer`。
- **验真模式**：`strict`（默认）在缺少可验证合同时拒绝；`introspect` 向 `MIO_ONELINK_SSO_INTROSPECT_URL` 发送 `{token,clientType}`，依次尝试 `miioo`、`router`、`web`，仅 `data.active === true` 放行，身份从 `userDetails`／`tokenDetails`／JWT claims 提取；`local_unverified` 只解码 JWT payload，不验签、不校验过期，`MIO_ONELINK_SSO_ENV=production` 且未开 bootstrap 时拒绝。上游令牌只在当次内存使用，不落普通日志、重定向 URL 或会话表。
- **身份字段**：用户标识优先 `userDetails.userId|user_id|id|openId|open_id`，其次 `tokenDetails.subject|sub|userId|user_id`，再 claims `sub|subject|userId|user_id`；客户端标识优先 `tokenDetails.clientId|client_id`，其次 claims `client_id|clientId|azp|aud`，再本地登记；上游回 `miioo` 名称时归一为登记 `clientId`。issuer 优先显式配置，其次验真响应／claims，最后验真接口 origin。手机号按 `phone`／`phoneNumber`／`mobile` 等键提取并规范化为 `+86` 大陆号；昵称与 HTTPS 头像只用于新账号展示。
- **流程与 Cookie**：Cookie 模式 state Cookie 为 HttpOnly、SameSite=Lax、`Path=/api/auth/callback/onelink`，期限与 `MIO_ONELINK_SSO_STATE_TTL_SECONDS` 一致；完成 Cookie 为 HttpOnly、`Path=/api/auth/onelink`，`COOKIE_SECURE=true` 时 SameSite=None+Secure，否则 Lax；配置 `MIO_ONELINK_SSO_COMPLETION_COOKIE_DOMAIN` 时使用共享名称。token 模式不下发 state／完成 Cookie，回调 `303` 到 `returnOrigin` 并附 `flow`。
- **token 绑定模式**：`start` 接受 `{mode:"token",returnOrigin}`，调用方凭证优先 `Authorization: Bearer`，其次 `X-OnLink-Request-Token`；流程保存 `credential_mode`、`owner_hash`、`return_origin`、`client_key`。回调按 state 解析流程并忽略残留 Cookie；`complete` 必须带同一凭证与 `flow`，`owner_hash` 不匹配拒绝。Cookie 流程不能凭 `flow` 绕过凭证。`MIO_ONELINK_SSO_TOKEN_MODE_ENABLED` 默认 true，仅显式 `mode:"token"` 生效；`returnOrigin` 必须在 `MIO_ONELINK_SSO_ALLOWED_RETURN_ORIGINS` 精确白名单内。
- **账号归属**：万联身份唯一键为 `(issuer, client_id, subject)` 的 SHA-256 摘要，一个用户至多一个身份。已绑定活跃用户登录；手机号自动合并开启时同号账号写身份（`merged`）、无账号建号（`created`）、身份账号补号（`bound_phone`）、号码属于他人则 `merge_blocked`；拿不到手机号时要求 `create` 或 `link_existing`。`link_existing` 只消费登录验证码并关联已有号码账号，不建号；`bind` 只允许原账号。禁用、注销、并发、重放与迟到回调不能覆盖原归属。
- **日志与密钥**：回调 query 含令牌，访问日志、反向代理与 APM 不得记录完整 query；注册与验真异常只保留脱敏业务码、`traceId` 和字段名，不记录密钥、原始令牌、验证码或完整手机号。前端 `VITE_DECRYPTION_KEY` 随构建产物分发，不是服务端秘密，生产验真不得依赖它。

## 使用经验与适用条件

- **生产建议**：`MIO_ONELINK_SSO_VERIFIER_MODE=introspect`，`BOOTSTRAP_MODE=false`，`ALLOW_UNVERIFIED_PROVIDER_LOGIN=false`，`ALLOW_UNVERIFIED_PHONE_AUTO_ACCOUNT=false`；`local_unverified` 只用于受控测试。`MIO_ONELINK_SSO_LOGIN_MODE=auto` 时 `MIO_ONELINK_SSO_ENV=production` 解析为 `legacy`，其余解析为 `direct`。
- **客户端登记**：万联返回 `362` 且不回传 `clientId` 时需管理员人工补录；bootstrap 模式只用于测试环境，首次成功回调可用令牌里的 clientId 回填，生产禁止。
- **手机号字段**：1.5.1 与当前实现按多键兜底；真实 `getUserInfo` 字段名仍需联调核实，缺失时只回退到二选一，不把未验证号码当作已验证。
- **远程退出**：本期不保存上游会话令牌，不实现刷新、活跃上报或远程退出；相关能力另立 PRD。

## 验证入口与变更影响

- [OneLink 集成单测](../../tests/integrations/onelink-sso.test.ts)覆盖配置组、注册 `200/362/363/364`、加密路径、JWT payload 解析与客户端标识过滤；不访问真实万联。
- [认证 OneLink 测试](../../tests/auth/onelink.test.ts)使用隔离 PostgreSQL 与真实认证 HTTP，覆盖发起、state／Cookie 矩阵、直达回调、验真失败、已绑定登录、显式建号、手机号自动合并、登录验证码关联、绑定／解绑、token 模式与旧身份可见性。
- [管理端 OneLink 测试](../../tests/admin/onelink-sso.test.ts)覆盖状态、注册、轮换与启动失败；真实万联注册、验真合同、浏览器跨域与手机号字段仍需单独记录。
- 变更配置组、验真模式、payload 字段、流程／身份表结构、Cookie 属性或 token 模式时，须同步本契约、[认证底座](../auth.md)、[认证 HTTP 契约](../apis/auth.md)、[管理后台契约](../apis/admin.md)与对应回归测试。
