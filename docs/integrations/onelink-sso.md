# 万联 OneLink SSO 集成契约

## 适用范围与接入事实

本契约适用于 Mio 服务端接入万联 OneLink SSO 的环境配置读取、管理端运行期热开关、客户端注册出站调用、AES-256-GCM Web 授权、服务端令牌验真、手机号归属与只读策略快照边界。实际接入入口为[OneLink SSO 集成模块](../../src/integrations/onelink/sso.ts)、[管理端配置与服务](../../src/admin/service.ts)、[管理端持久化](../../src/admin/store.ts)、[认证只读策略与配置](../../src/auth/config.ts)、[认证 OneLink 插件](../../src/auth/onelink.ts)、[认证待处理存储](../../src/auth/onelink-store.ts)与[插件装配](../../src/plugin.ts)；管理 HTTP 入口见[管理后台契约](../apis/admin.md)，C 端认证入口见[认证 HTTP 契约](../apis/auth.md#post-apiauthonelinkstart)，完整需求与安全边界见[万联第三方登录 PRD](../tasks/onelink-login/prd.md)。

登录和绑定均从 `POST /api/auth/onelink/start` 发起。服务端生成授权地址并设置待处理 Cookie。回调只识别候选或登录已绑定账号。需要写入永久身份或手机号时，由同一浏览器调用 `POST /api/auth/onelink/complete`。

## 必须遵守的约束

- **环境变量与 fail-closed 校验**：必需配置组为 `MIO_ONELINK_SSO_ENC_KEY`、`MIO_ONELINK_SSO_AUTHORIZE_URL` 与 `MIO_ONELINK_SSO_REGISTER_URL`，模板占位见[.env.example](../../.env.example)。三项均未定义时视为未配置并返回 `undefined`；任一项已定义时三项均须非空且合法，否则以 `ONELINK_SSO_CONFIG` 拒绝启动。`MIO_ONELINK_SSO_ENC_KEY` 须为精确 32 位可打印非空白 ASCII 字符（`/^[\x21-\x7e]{32}$/`，精确 32 字节 UTF-8，用于 AES-256-GCM 加密，拒绝非 32 位、空白、控制字符与多字节 UTF-8）；授权与注册 URL 须为无用户凭据的 `https:` 地址（仅测试回环主机 `localhost`、`127.0.0.1`、`[::1]` 允许 `http:`）。可选变量 `MIO_ONELINK_SSO_CLIENT_NAME`（默认 `miioo`，`1..50` 字符、无空白/控制字符且禁止 `routerClientId`）、`MIO_ONELINK_SSO_APP_NAME`（默认 `Miioo`，`1..50` 非空字符、无控制字符）与 `MIO_ONELINK_SSO_ENV`（默认取 `MIO_ENVIRONMENT` 或 `dev`，匹配 `^[A-Za-z0-9_.-]{1,32}$`）。已配置 OneLink SSO 但未启用认证域时拒绝装载插件。
- **固定出站客户端注册**：`registerOneLinkSsoClient` 仅向配置的 `registerUrl` 发送 `POST`，请求头为 `application/json`，正文固定为 `{"clientName": "<config.clientName>"}`。单次请求强制 10 秒真实中止期限（与外部取消信号组合，服务关闭时立即中止在途请求）、响应体上限 32 KiB（超限取消读取）、`redirect: 'error'` 且零自动重试。管理端以进程内单飞守卫阻止并发注册（并发请求返回 `409 ONELINK_REGISTER_IN_PROGRESS`）。
- **响应判别与状态保留**：仅当 HTTP 为 2xx、业务码 `code === 200`、存在合法非空 `data.clientId`（`1..128` 字符、无空白/控制字符、非 `routerClientId` 且不含密钥）且可选 `data.clientName` 与本环境 `clientName` 一致时判定为 `registered`；业务码 `362` 判定为 `already_exists`（不阻塞，保留既有 `enabled`、`expectedClientId` 与已有 `clientId`，尚无 `clientId` 时按 `expectedClientId ?? clientName` 标记为 `trusted_existing`）；`363` 与 `364` 映射为脱敏拒绝码 `ONELINK_CLIENT_NAME_INVALID` / `ONELINK_CLIENT_TEMPLATE_MISSING`；其余 HTTP/业务/网络/体积/超时/重定向异常统一归类为 `ONELINK_REGISTER_UPSTREAM_FAILED`。`rejected` 与 `failed` 绝不覆盖现有可用配置或登记状态。
- **AES-256-GCM 授权地址构造（`buildOneLinkAuthorizeUrl`）**：明文 JSON 包含 6 个基础字段，分别为 `clientType: "web"`、`clientName`（取当前运行期策略的 `clientName`）、`name`（`config.appName`）、`url`（精确 `MIO_AUTH_BASE_URL` origin）、`callback`（`${baseURL}/api/auth/callback/onelink`）与 `timestamp`（非负安全毫秒时间戳）。`MIO_ONELINK_SSO_LOGIN_MODE` 缺省为 `direct`，额外包含 `loginMode:"direct"` 和 `authScopes:{profile:true,phone:true,realName:false}`。选择 `legacy` 时仅发送基础字段。使用来自服务端 `.env` 的 32 字节 UTF-8 密钥与 12 字节随机 IV（测试可注入固定 12 字节 IV）执行 AES-256-GCM 加密与 16 字节认证标签，按 `${base64(iv)}:${base64(authTag)}:${base64(ciphertext)}` 拼接并经 URL 编码写入 `authorizeUrl` 的 `enc` 查询参数；密钥绝不进入 URL、异常消息、日志或数据库。
- **本地 JWT 结构校验（`parseOneLinkAccessToken`）**：仅接受 `1..16384` 字符、精确 3 段非空 Base64URL（`/^[A-Za-z0-9_-]+$/`）的 `access_token` 字符串；对第 2 段执行严格 UTF-8 Base64URL 解码并解析为普通 JSON 对象；要求 `sub` 为 `1..256` 字符、无首尾空白与控制字符的字符串；若存在 `exp` 字段，要求其为有限数值且 `exp * 1000 > nowMs`；客户端按 `client_id`、`clientId`、`azp` 顺序读取，若存在，要求为非空字符串、显式拒绝中间态 `routerClientId`（`router_client_rejected`），且须命中本环境 `allowedClientIds` 集合（否则 `client_id_mismatch`）。上游 `access_token` 与 `refresh_token` 仅在回调当次内存使用，绝不入库、写入 Cookie、进入重定向 URL、返回给客户端或写入日志；对外展示的脱敏主体由 `maskOneLinkSub` 生成。
- **严格脱敏与密钥隔离**：`MIO_ONELINK_SSO_ENC_KEY` 仅停留在服务端进程配置中，严禁入库、写入仓库、进入日志、审计或任何 HTTP 响应（管理接口仅回传布尔值 `hasEncryptionKey` 与不含凭据的 `authorizeOrigin` / `registerOrigin`）。上游原始响应正文与错误消息绝不透传或入库；失败审计 `onelink.sso.register_failed` 仅记录 `code` 与经脱敏校验的 `traceId`。
- **模块边界与默认关闭热开关**：`src/auth/*` 绝不导入 `src/admin/*`。管理域负责持久化配置表并在启动及每次读写/注册提交后刷新内存策略快照，`src/plugin.ts` 将窄只读回调 `OneLinkSsoPolicyReader` 注入认证域。各环境热开关默认 `enabled: false`；未配置服务端 `.env` 必需组时管理端拒绝开启（`400 ONELINK_SSO_NOT_CONFIGURED`），且策略快照始终要求配置就绪与 `enabled === true` 同时成立。允许的客户端标识集合由 `resolveAllowedOneLinkClientIds` 统一解析，任何情况下排除中间态 `routerClientId`。

## 使用经验与适用条件

`MIO_ONELINK_SSO_VERIFIER_MODE` 决定 `verifyOneLinkAccessToken` 的行为，管理端通过 `runtime.tokenVerificationMode` 查看当前模式。

| 模式               | 回调处理                                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `strict`（默认）   | 拒绝所有令牌。启用管理端热开关也不会放行。                                                                                                  |
| `introspect`       | 向 `MIO_ONELINK_SSO_INTROSPECT_URL` 在线验真。仅 `data.active === true` 且身份检查通过时返回 `verified`。                                   |
| `local_unverified` | 仅限受控环境。检查 JWT 结构、有效期与身份字段，不验签。忽略手机号和资料，返回 `unverified`。环境名为 `production`（忽略大小写）时拒绝令牌。 |

在线模式必须配置 `MIO_ONELINK_SSO_INTROSPECT_URL`，其他模式如指定也按授权 URL 的协议和凭据规则校验。服务端依次取去重的 `clientName`、`router`、`web` 作为 `clientType`，发送 JSON `POST {token,clientType}`。仅在未得到有效的 `active:true` 时尝试下一类型。整个过程共用 8 秒超时，每份响应最多 64 KiB，重定向、网络错误、非 2xx、超限或非法 JSON 立即终止。所有类型均未激活时拒绝令牌。

在线验真选择主体、客户端和签发方时，仅跳过缺失值、`null` 和空字符串。首个非空值若非法或错配，立即拒绝，不再尝试其他别名或来源。依次从 `data.userDetails` 的 `userId/user_id/id/openId/open_id`、`data.tokenDetails` 的 `subject/sub/userId/user_id`、可解码的 JWT 声明 `sub/subject/userId/user_id` 读取主体，沿用本地主体长度与字符限制。客户端优先取 `tokenDetails.clientId/client_id`，再取 JWT 客户端，缺失时取允许列表首项或 `null`。客户端名大小写不敏感地匹配当前 `clientName` 时归一到允许列表首项。非空客户端必须在允许列表中，始终拒绝 `routerClientId`。签发方优先取 `tokenDetails.issuer/iss`，再取 JWT 的 `iss/issuer`，均缺失时采用配置值或自省 URL 的 origin。可选 `MIO_ONELINK_SSO_ISSUER` 去首尾空白并禁止控制字符，配置后须精确匹配。本地模式必须由令牌提供匹配值。

手机号、昵称和头像仅按服务端响应中的 `userDetails`、`data`、`tokenDetails` 顺序提取，不回退到未验签的 JWT 声明。每个字段按来源和别名顺序跳过空串、纯空白及格式非法值，取首个合法值。大陆手机号规范为 `+86` 加 11 位号码，昵称去首尾空白并限 50 字符，头像仅接受 500 字符以内的 HTTPS URL，昵称与头像均不接受控制字符。`MIO_ONELINK_SSO_PHONE_AUTO_ACCOUNT` 仅接受 `true`（默认）或 `false`。开启时仅经在线验真的登录候选可按手机号自动完成，详见[账号归属](../auth.md#万联-onelink-登录回调与账号归属)。

回调查询串可能含上游令牌。部署时须确认反向代理和网关不记录该查询串。

- **表迁移与热开关一致性**：`mio_admin_onelink_sso_config` 由显式迁移脚本 `pnpm admin:migrate --apply` 创建，启动阶段由 `checkAdminSchema` 核对全部列类型，启动不自动建表。`PATCH /api/v1/admin/onelink/sso` 采用基于 `revision` 的乐观锁并在事务提交后即时更新内存快照，无需重启服务。

## 验证入口与变更影响

- [OneLink SSO 集成单测](../../tests/integrations/onelink-sso.test.ts)使用本地 HTTP 替身与加解密往返验证，覆盖环境变量解析（未配置、缺项 fail-closed、非法 URL/密钥、合法配置）、注册请求（`200`/`362`/`363`/`364`、非法 `200` 缺 `clientId`、重定向拒绝、超过 32 KiB 响应拒绝、超时中止与零密钥泄露）、`direct` 和 `legacy` 加解密往返、在线模式共享超时与响应上限、身份匹配与手机号规范化、`parseOneLinkAccessToken` 全边界（合法 `miioo`/`miiooClientId`/缺省 `client_id`、坏 JWT、非法 Base64URL/非 JSON、空或控制字符 `sub`、过期/非数值 `exp`、`routerClientId` 与错配 `client_id`）及 `maskOneLinkSub`。
- [管理端 OneLink SSO 测试](../../tests/admin/onelink-sso.test.ts)使用隔离 PostgreSQL、真实管理 HTTP 路由与可注入注册传输，覆盖默认只读状态、乐观锁与并发冲突 `409`、未配置拒开 `400`、`routerClientId` 拒绝、内存策略快照即时刷新、重启 Hydration、单飞互斥 `409`、脱敏审计及未认证/普通用户/非法 `Origin` 拒绝。
- [认证域 OneLink 发起、回调与账号归属测试](../../tests/auth/onelink.test.ts)使用隔离 PostgreSQL 与真实认证 HTTP 路由，覆盖 `mioOneLinkPending` 迁移检查、热开关关闭与未配置拒访 `503`、`login`/`bind` 发起校验与 Cookie 属性、`unauthorized=true`、坏/过期/中间态/错配令牌、已绑定活跃用户登录与禁用账号拒绝、未绑定登录与绑定候选暂存（GET 零永久 `user`/`account` 写入）、`candidate_ready` 迟到与并发回调不可覆盖保护、取消清理，并发回调占位、自动归属与同号争用、过期清理及手动账号归属路径（`create`、可选手机补绑、`existing/send-otp` + `link_existing` 支持 `live`/`bypass`/`disabled` 短信模式与无注册枚举/零自动建人/3 次错误锁定/跨用途与跨待处理隔离、`bind_current` 近期会话复核与同用户幂等、`onelinkBound` 资料字段、锁后过期复核、并发建人/绑定/手机绑定防死锁、重放拒绝与会话写入失败清理）。
- 上述自动化测试均不访问真实万联线上或测试环境，也不证明真实浏览器 Cookie 隔离、内网穿透 HTTPS 回调或线上验签契约。变更环境变量命名、授权加密格式、JWT payload 解析规则、注册请求/响应协议、`allowedClientIds` 解析或 `mio_admin_onelink_sso_config` / `mioOneLinkPending` 表结构时，须同步更新本契约、[认证底座](../auth.md)、[认证 HTTP 契约](../apis/auth.md)、[管理后台契约](../apis/admin.md)及对应回归测试。
