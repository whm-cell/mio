# 管理后台 HTTP 契约

[API 导航](index.md)；模型路由与平台目录白名单存储见[用户万联配置](../providers.md)，万联 SSO 配置与注册约束见[万联 OneLink SSO 契约](../integrations/onelink-sso.md)，计算任务与 Worker 遥测规则见[计算任务 HTTP](compute.md)与[Worker 并发观测与动态上限 PRD](../tasks/compute-service/changes/worker-observability/change.md)，中间件只读监控约束见[Redis 契约](../integrations/redis.md)与[RabbitMQ 契约](../integrations/rabbitmq.md)，需求与架构背景见[Web 管理后台 PRD](../tasks/web-admin-console/prd.md)与[万联第三方登录 PRD](../tasks/onelink-login/prd.md)。仅在完整配置认证、供应商域并显式设置 `MIO_ADMIN_ENABLED=true` 后注册。

## 本域共同约定

管理员身份独立于普通用户会话，仅由 HttpOnly Cookie `mio.admin_session`（`SameSite=Lax; Path=/api/v1/admin`，HTTPS Origin 下附加 `Secure`）提供；普通用户登录 Cookie 与 Foundation 服务 Bearer 均不能替代管理员会话。

所有 `POST`、`PUT`、`PATCH`、`DELETE` 请求必须携带允许列表内的精确 `Origin`（合并 `MIO_AUTH_ALLOWED_ORIGINS`、`MIO_AUTH_BASE_URL` 与可选 `MIO_ADMIN_ALLOWED_ORIGINS`）；携带正文的接口要求 `application/json`，常规接口上限 16384 字节，计算 Worker 动态调限写入上限 4096 字节，路由与模板写入上限 65536 字节，批量模型导入上限 262144 字节，官方音色批量导入上限 1048576 字节，试听上传正文上限 6991532 字节，读取期限均为 10 秒。`GET` 提供 `Origin` 时也须匹配。`OPTIONS` 预检无需登录但须匹配允许的 `Origin`。携带正文的受保护入口在读取正文前完成单次管理员会话鉴权。

计算 Worker 观测与调限接口（`/api/v1/admin/compute/*`）均为纯 JSON 管理接口，由独立管理前端 `mio-admin-web`（「计算 Worker」一级菜单）消费，本后端不托管任何静态前端页。只要配置 `MIO_COMPUTE_WORKER_INSTANCE_IDS`，A 即持续消费并落盘 Worker 遥测以防队列积压；启用 `MIO_ADMIN_ENABLED=true` 后经同一 `/api/v1/admin` 前缀开放查询与动态调限。启用管理后台但未配置计算 Worker 实例时，`/api/v1/admin/compute/*` 的 `OPTIONS` 仍返回合法 CORS 预检，其余请求先完成管理员会话鉴权（未登录严格返回 401 `ADMIN_UNAUTHORIZED`，不泄露配置状态），鉴权通过后返回 503 `COMPUTE_OPS_UNAVAILABLE`。Worker 观测跟踪最近一次观测和 A 接收时间，按 5 秒采样与轮询，超过 15 秒为过期，超过 60 秒为离线；`PUT /api/v1/admin/compute/workers/{id}/limits` 的审计操作人 `requestedBy` 记录当前管理员用户名 `admin.username`。

所有响应携带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 与 `X-Request-Id`，错误统一为 `{error:{code,message,requestId}}`，绝不返回密码哈希、会话令牌明文、API Key 明文/密文、OneLink SSO 加密密钥、监控连接密码、数据库栈。首页示例管理和卡片读取仅可在成功响应的 `coverUrl` 返回已公开的系统封面图片签名。匿名预览成功时还允许在 `media[]` 的 `url`、`thumbnailUrl`、`posterUrl` 返回已公开的冻结媒体签名。所有 COS 签名均短时只读，禁止写入错误或审计。通用状态：400 `BODY_INVALID`/`QUERY_INVALID`/`ADMIN_INPUT_INVALID`/`ONELINK_SSO_NOT_CONFIGURED`/`WORKER_HARD_LIMIT_EXCEEDED`、401 `ADMIN_UNAUTHORIZED`/`ADMIN_INVALID_CREDENTIALS`/`ADMIN_PASSWORD_MISMATCH`、403 `ORIGIN_DENIED`/`ORIGIN_REQUIRED`、404 `NOT_FOUND`/`WORKER_NOT_FOUND`/`SCENE_NOT_FOUND`、405 `METHOD_NOT_ALLOWED`、408 `BODY_TIMEOUT`、409 `ADMIN_USERNAME_TAKEN`/`MODEL_ALREADY_EXISTS`/`TEMPLATE_KEY_TAKEN`/`SETTINGS_CONFLICT`/`SCENE_BINDING_IN_USE`/`ONELINK_REGISTER_IN_PROGRESS`/`WORKER_REVISION_CONFLICT`/`WORKER_NOT_OBSERVED`、413 `BODY_TOO_LARGE`、415 `JSON_REQUIRED`、503 `ADMIN_UNAVAILABLE`/`ONELINK_SSO_UNAVAILABLE`/`COMPUTE_OPS_UNAVAILABLE`。

永久注销属于认证独立终态，管理员会话与 `mio.admin_session` 仍隔离。全局认证策略和普通账号解禁均不能恢复已注销的旧 userId，不新增管理端“恢复注销”入口。全局设置写体仍仅 `{expectedRevision,auth}`，不以注销实现扩展该写体；审计不保存明文 smsBypassCode。注销任务监控与备份恢复走[认证运维规则](../auth.md#独立监控与灾备恢复)，不混入现有模型／Worker 运行期热配置。

### 首页示例

启用资产服务前，针对 `MIO_ASSETS_DATABASE_URL` 执行 `pnpm assets:migrate --apply`。四张表、领用记录的账号注销约束和进行中任务的部分唯一索引均在资产库内创建。服务启动只检查结构。

`slot` 仅取 `canvas` 或 `drama`。管理员写入沿用管理员 Cookie、精确 Origin 和 JSON 约定。以下示例接口缺少所需会话时返回 401 `UNAUTHORIZED`。非法或重复查询参数返回 400 `QUERY_INVALID`，管理写入体非法返回 400 `ADMIN_INPUT_INVALID`。管理库先记录请求审计，再执行业务库操作。实际结果以写入响应和发布任务为准。

## POST /api/v1/admin/auth/login

身份：匿名管理员登录入口。

输入：`{username,password}`；`username` 为 3 至 64 位 `[A-Za-z0-9_.-]` 字符串，`password` 为 8 至 128 位非空字符串，拒绝额外字段。

成功：200 `{admin:{id,username,isSuperAdmin,createdAt,updatedAt}}`，并签发 7 天有效期的 `mio.admin_session` Cookie（数据库仅存 `sha256Utf8` 令牌摘要）。

错误：账号不存在或密码不符统一返回 401 `ADMIN_INVALID_CREDENTIALS`；其余见共同约定。

副作用：创建一条管理员会话并顺带清理已过期会话。

## POST /api/v1/admin/auth/logout

身份：当前登录管理员（或携带待清除 Cookie）。

输入：`{}`。

成功：200 `{ok:true}`，并清除 `mio.admin_session` Cookie。

错误：见共同约定。

副作用：删除当前匹配的管理员会话记录。

## GET /api/v1/admin/auth/me

身份：当前登录管理员。

输入：无查询参数。

成功：200 `{admin:{id,username,isSuperAdmin,createdAt,updatedAt}}`。

错误：未登录或会话已过期/撤销返回 401 `ADMIN_UNAUTHORIZED`；其余见共同约定。

副作用：只读校验管理员会话，不续期或解密任何供应商凭据。

## PATCH /api/v1/admin/account

身份：当前登录管理员。

输入：`{username?,currentPassword?,newPassword?}`，至少提供 `username` 或 `newPassword` 之一。`username` 遵循 3 至 64 位 `[A-Za-z0-9_.-]`；提供 `newPassword`（8 至 128 位）时必须同时提供非空 `currentPassword`。

成功：200 `{admin:{id,username,isSuperAdmin,createdAt,updatedAt}}`。

错误：原密码不符为 401 `ADMIN_PASSWORD_MISMATCH`，新用户名已被占用为 409 `ADMIN_USERNAME_TAKEN`，缺少原密码或格式非法为 400 `ADMIN_INPUT_INVALID`；其余见共同约定。

副作用：在同一事务内更新用户名或密码哈希、写入管理员操作审计；修改密码成功后撤销该管理员除当前会话外的全部其他会话。

## GET /api/v1/admin/users

身份：当前登录管理员。下列[人员管理](../tasks/web-admin-console/changes/admin-user-management/change.md)接口共用 `mio.admin_session`。除预检外，先校验会话，再解析路径参数、查询和正文。写入要求允许列表内的精确 `Origin` 和 `application/json`。

输入：仅接受以下可选查询参数，各键最多出现一次。

| 参数       | 规则                                                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `q`        | 去除首尾空白后 1 至 100 个 Unicode 字符。对 `name`、`phoneNumber`、`displayId` 和非占位 `email` 做不区分大小写的子串匹配。`\`、`%` 和 `_` 按字面匹配。 |
| `status`   | `active`、`disabled` 或 `deleted`。省略时返回全部状态。                                                                                                |
| `page`     | 正整数，默认 1，最大 1000000。                                                                                                                         |
| `pageSize` | 正整数，默认 20，最大 100。                                                                                                                            |

成功：200 `{items,total,page,pageSize,hasMore}`。按 `"createdAt" DESC, id DESC` 排序。`total` 为筛选后的总数，超出末页返回空数组并保留总数。`hasMore` 为是否还有下一页。

每项仅含 `{userId,displayId,name,phoneNumber,email,loginMethods,status,createdAt}`。`userId` 为 Better Auth 字符串主键，`name` 为名称，`createdAt` 为 ISO 8601 UTC 字符串。`displayId`、`phoneNumber`、`email` 均为字符串或 `null`。内部 `*@auth.mio.invalid` 邮箱统一返回 `null`，不参与搜索。

- `status` 在 `deletedAt` 非空时为 `deleted`，其余账号按 `disabled` 真假分别为 `disabled` 和 `active`。
- `loginMethods` 按 `phone`、`email`、`wechat`、`onelink` 的顺序列出并去重。手机号非空时列出 `phone`，有非占位邮箱且绑定 `credential` 时列出 `email`。微信与万联各按相应 `account.providerId` 是否存在列出。没有匹配项时返回 `[]`。

错误：未知、重复或非法查询参数返回 400 `QUERY_INVALID`。人员管理接口均沿用共同约定，包括 401 `ADMIN_UNAUTHORIZED`、403 `ORIGIN_REQUIRED` 或 `ORIGIN_DENIED`、405 `METHOD_NOT_ALLOWED` 和 503 `ADMIN_UNAVAILABLE`。写请求非 JSON 返回 415 `JSON_REQUIRED`，非法 JSON 或非对象正文返回 400 `BODY_INVALID`。

副作用：只读。列表和下列单用户接口均不返回会话令牌、密码哈希或第三方凭据。

## GET /api/v1/admin/users/{userId}

身份：当前登录管理员。

输入：无查询参数。所有单用户接口的 `userId` 仅匹配 `^[A-Za-z0-9_-]{1,128}$`，不要求 UUID。

成功：200 `{user}`。在[列表项](#get-apiv1adminusers)上仅增加以下字段。已注销用户也可查看。

| 字段                      | 含义                                                                           |
| ------------------------- | ------------------------------------------------------------------------------ |
| `wechatNickname`          | 微信昵称字符串或 `null`。                                                      |
| `disabledAt`、`deletedAt` | 禁用、注销时间，分别为 ISO 8601 UTC 字符串或 `null`。                          |
| `updatedAt`               | 用户行最近更新时间，ISO 8601 UTC 字符串。                                      |
| `activeSessionCount`      | 仅统计 `"expiresAt" > clock_timestamp()` 的会话数。                            |
| `lastSessionAt`           | 上述会话中最大的 `updatedAt`，ISO 8601 UTC 字符串。没有未过期会话时为 `null`。 |
| `phoneNumberVerified`     | 当前手机号已验证时为 `true`，其余为 `false`。                                  |
| `trial`                   | 试用资格、本人提醒偏好与首次登记信息，结构如下。                               |

`trial` 始终含布尔值 `isNewUser` 和 `reminderDismissed`。本人关闭提醒不影响资格。未领时 `claim: null`，标记开启为 `status: "eligible"`，关闭为 `status: "ineligible"`。有记录时一律为 `status: "claimed"`，`claim` 含 `claimedAt`（ISO 8601 UTC）、`claimedByAdminId`、`claimedByAdminName` 和 `claimedPhoneNumber`（登记时的 `+86` 规范号码）。四项均为字符串，后续换绑不改写首次记录。

错误：有查询参数返回 400 `QUERY_INVALID`。未找到用户返回 404 `USER_NOT_FOUND`。其余见共同约定。

副作用：只读，不刷新或撤销会话。

## PATCH /api/v1/admin/users/{userId}

身份：当前登录管理员。

输入：无查询参数。JSON 正文仅允许 `{name}`。沿用个人资料名称规则，拒绝原字符串中的控制字符 `[\u0000-\u001f\u007f]`，去除首尾空白后须为 1 至 50 个 Unicode 字符，允许重名。

成功：200 `{user}`，`user` 为更新后的[列表项](#get-apiv1adminusers)。正常、禁用账号均可改名。名称未变化时直接返回，不写审计。

错误：查询非法返回 400 `QUERY_INVALID`，名称或字段不符合要求返回 400 `ADMIN_INPUT_INVALID`。三种写操作均在锁定用户行后区分 404 `USER_NOT_FOUND` 与 409 `ACCOUNT_DELETED`。其余见共同约定。

副作用：名称变化时写入 `user.rename`，`before_state` 和 `after_state` 各仅含 `{name}`。三种写操作均在认证库事务内完成变更并持有用户行锁，提交前向管理库 `mio_admin_audit_logs` 写入管理员身份、动作、`target_id=userId`、简短摘要与指定前后状态。审计写入失败则回滚认证事务并返回 503 `ADMIN_UNAVAILABLE`。审计不包含会话令牌、密码哈希或第三方凭据。

## POST /api/v1/admin/users/{userId}/disable

身份：当前登录管理员。

输入：无查询参数。JSON 正文必须为 `{}`。

成功：200 `{user,revokedSessions}`。`user` 为状态变为 `disabled` 的[列表项](#get-apiv1adminusers)，`revokedSessions` 为本次实际删除的全部会话数，含已过期会话。

错误：400 `QUERY_INVALID` 或 `ADMIN_INPUT_INVALID`、404 `USER_NOT_FOUND`、409 `ACCOUNT_DELETED`。其余见共同约定。

副作用：设 `disabled=true`，以 `COALESCE("disabledAt", now())` 保留首次禁用时间，同一事务内删除该用户所有会话。状态改变或仍有会话被删除时写入 `user.disable`，前态为 `{status}`，后态为 `{status:'disabled',revokedSessions}`。已禁用且无会话时不重复审计。

## POST /api/v1/admin/users/{userId}/enable

身份：当前登录管理员。

输入：无查询参数。JSON 正文必须为 `{}`。

成功：200 `{user,revokedSessions:0}`。`user` 为状态为 `active` 的[列表项](#get-apiv1adminusers)。

错误：400 `QUERY_INVALID` 或 `ADMIN_INPUT_INVALID`、404 `USER_NOT_FOUND`、409 `ACCOUNT_DELETED`。其余见共同约定。

副作用：设 `disabled=false` 并清空 `disabledAt`，允许重新登录，不恢复旧会话。仅状态改变时写入 `user.enable`，前态为 `{status:'disabled'}`，后态为 `{status:'active'}`。已正常时不重复审计。

## PATCH /api/v1/admin/users/{userId}/trial-flag

身份：当前登录管理员。

输入：无查询参数，严格 JSON `{isNewUser: boolean}`。未领账号无需先绑号。

成功：200 `{user}`，结构同[用户详情](#get-apiv1adminusersuserid)。同值直接返回详情，不重复审计。

错误：两项试用写入均拒绝查询参数（400 `QUERY_INVALID`）。字段缺失、多余、类型或格式错误返回 400 `ADMIN_INPUT_INVALID`。认证库事务先锁定用户行，依次拒绝不存在（404 `USER_NOT_FOUND`）、已注销（409 `ACCOUNT_DELETED`）或已禁用（409 `ACCOUNT_DISABLED`）的账号，再核对最新登记。已领账号即使同值也返回 409 `TRIAL_ALREADY_CLAIMED`。

副作用：只更改标记，保留[本人提醒偏好](auth.md#post-apiv1metrialdismiss-reminder)。变更时写入 `user.trial.set_flag`，前后状态各仅含 `{isNewUser}`。两项试用写入的有效变更均在提交前写入管理库 `mio_admin_audit_logs`，审计写入失败回滚认证事务并返回 503 `ADMIN_UNAVAILABLE`。两库独立提交。

## POST /api/v1/admin/users/{userId}/trial-claim

身份：当前登录管理员。

输入：无查询参数，严格 JSON `{phoneNumber: string}`。手输 11 位大陆手机号，沿用 `normalizeMainlandPhone` 接受可选的 `+86` 前缀。

成功：200 `{user}`，结构同[用户详情](#get-apiv1adminusersuserid)，含本次首次登记记录。

错误：入参、账号状态、用户行锁和审计失败处理见[改标接口](#patch-apiv1adminusersuseridtrial-flag)。账号正常时按以下顺序核验。

1. 已领优先返回 409 `{error:{code:"TRIAL_ALREADY_CLAIMED",message,requestId},claim}`，顶层 `claim` 与详情中的首次记录相同。并发登记仅一次成功。
2. 标记关闭返回 409 `TRIAL_NOT_ELIGIBLE`。未绑号、未验证或当前号码与规范化输入不一致返回 409 `TRIAL_PHONE_MISMATCH`。

副作用：每个账号只登记一次，保留原标记和提醒偏好。审计动作 `user.trial.claim` 的前态为 `null`，后态仅含 `{claimedAt,phoneLast4}`，其中 `phoneLast4` 为号码末四位。试用由客服人工办理。

## GET /api/v1/admin/onelink/probe

身份：当前登录管理员。

输入：无查询参数。

成功：200 `{hasSavedKey,maskedHint,keyVersion,lastProbedAt,lastProbeStatus,lastProbeCount,lastProbeError,updatedBy,updatedAt}`；不返回明文或密文。

错误：见共同约定。

副作用：只读查询探测配置状态。

## DELETE /api/v1/admin/onelink/probe

身份：当前登录管理员。

输入：无正文。

成功：200 `{ok:true}`。

错误：见共同约定。

副作用：清除已保存的加密探测 Key，保留已入库记录并写入审计。

## POST /api/v1/admin/onelink/discover

身份：当前登录管理员。

输入：`{apiKey?,saveKey?}`。省略 `apiKey` 时使用已加密保存的常用探测 Key；提供 `apiKey` 时校验非空、最多 4096 字节且无空白/控制字符。`saveKey` 可选布尔值，默认 `false`。

成功：200 `{status,checkedAt,discoveredCount,newCount,existingCount,ignoredCount,totalCatalogCount,savedKey,error,candidates}`。`status='connected'` 时更新上游探测快照表 `mio_admin_catalog_models`，并对照平台模型主表 `mio_provider_catalog_models` 与忽略表 `mio_admin_ignored_models` 返回每项候选的 `importState`（`new | existing | ignored`），**不自动向平台模型主表写入未勾选的模型**；`saveKey=true` 时以 `MIO_PROVIDERS_MASTER_KEY` 和独立 AAD 加密保存该探测 Key，否则 `apiKey` 仅在当次请求内存使用后丢弃。

错误：未提供 `apiKey` 且未保存探测 Key 返回 400 `PROBE_KEY_REQUIRED`，Key 格式非法返回 400 `PROVIDER_KEY_INVALID`，主密钥不匹配无法解密已存探测 Key 返回 503 `PROBE_CREDENTIAL_UNAVAILABLE`；上游失败以 200 `{status:'failed',error:'UPSTREAM_...'}` 返回脱敏原因码。

副作用：单次受控请求 OneLink `GET /v1/models`，更新探测缓存与可选加密探测凭据状态，记录管理员审计。

## POST /api/v1/admin/onelink/model-specs

身份：当前登录管理员，携带精确允许的 `Origin`。

输入：JSON 正文仅含 `{rawModelIds}`，无查询参数。每项为合法的精确型号 ID（非空、UTF-8 最多 256 字节、无控制字符，`.` 与 `..` 不可作为 URL 路径单段）。保持原始大小写，按首次出现顺序去重，去重后须有 1 至 20 项。

成功：HTTP 200 `{fetchedAt,items}`，其中 `fetchedAt` 为本次查询完成时的 ISO 8601 UTC 时间，`items` 按去重后的顺序逐项返回以下三种结构。

- `{rawModelId,status:'ok',contextWindow,maxOutputTokens,supportsVision,contextRange,maxOutputRange,activeChannelCount,warnings}`。额度为 token 整数或 `null`，视觉能力为布尔值或 `null`。线路声明不同额度时建议值取较小值，已知区间用 `[min,max]` 表示。没有差异或对应字段不宜采用时，区间为 `null`。
- `{rawModelId,status:'not_found'}` 表示详情返回已观察到的 OneLink 精确不存在回执（HTTP 200、数字 `code=50301`、`data=null`）。
- `{rawModelId,status:'failed',errorCode}`。错误码为 `UPSTREAM_TIMEOUT`、`UPSTREAM_RATE_LIMITED`、`UPSTREAM_UNAVAILABLE` 或 `UPSTREAM_RESPONSE_INVALID`。列表补查失败只归到依赖补查的型号。

告警码为 `MAX_OUTPUT_MISSING`（活跃线路皆未提供正输出上限）、`CONTEXT_UNIT_SUSPECT`（采用的窗口以 `k` 为单位且大于 0、至多 8）、`MAX_OUTPUT_EXCEEDS_CONTEXT`（输出上限超过相关上下文窗口）和 `CHANNEL_LIMITS_DIVERGED`（已知线路额度有差异）。缺少或超出窗口的输出上限返回 `null`，疑似录错单位的窗口返回 `null`，对应区间也返回 `null`。规格返回 `null` 时，表单预填保留该字段原有值。

错误：字段或数量非法返回 400 `ADMIN_INPUT_INVALID`。身份、Origin 和正文读取错误见共同约定。

副作用：只读请求 OneLink 公共规格，探测 Key、数据库和审计均不受查询影响。管理员明确确认规格后经已有路由发布入口保存。[OneLink 模型规格查询](../integrations/onelink.md#管理后台公开模型规格查询)

## GET /api/v1/admin/onelink/candidates

身份：当前登录管理员。

输入：无查询参数。

成功：200 `{totalProbeModels,newCount,existingCount,ignoredCount,candidates}`，读取最近一次成功探测缓存的上游候选模型及其实时 `importState`。

错误：见共同约定。

副作用：只读查询，不联网。

## POST /api/v1/admin/onelink/ignored

身份：当前登录管理员，携带精确允许的 Origin。

输入：`{rawModelIds,reason?}`；`rawModelIds` 为 1 至 200 项合法型号 ID 数组（自动去重），`reason` 可选最多 500 字符。

成功：200 `{ignored,skippedExisting,skippedExistingIds}`。已在平台主表 `mio_provider_catalog_models` 中的型号不会被删除或忽略，如实计入 `skippedExisting` 与 `skippedExistingIds`。

错误：400 `ADMIN_INPUT_INVALID`；其余见共同约定。

副作用：将未入库的候选型号写入 `mio_admin_ignored_models` 并登记 `onelink.candidates.ignore` 审计日志。

## DELETE /api/v1/admin/onelink/ignored

身份：当前登录管理员，携带精确允许的 Origin。

输入：`{rawModelIds}`；1 至 200 项合法型号 ID 数组。

成功：200 `{removed}`。

错误：400 `ADMIN_INPUT_INVALID`；其余见共同约定。

副作用：从 `mio_admin_ignored_models` 移除指定型号，使其在候选列表恢复为待导入状态，并登记 `onelink.candidates.unignore` 审计日志。

## GET /api/v1/admin/voice-library

身份：当前登录管理员。

输入：无查询参数，无正文。

成功：200 `{items: Voice[],filterOptions:{languages,accents,genders,ages,styles,tags}}`，按更新时间和 ID 倒序列出整个 MiniMax 官方目录。`filterOptions` 从当前结果动态去重并按确定性顺序排序，忽略空值。前端从完整结果筛选和勾选。

每项包含 `id`（平台 UUID）、区分大小写的 `upstreamId`、`name`、可空的 `language`、`accent`、`gender`、`age`、`style`、`description`、字符串数组 `tags`、布尔值 `published`、`hasPreview`、`hasSample` 与 `updatedAt`。不返回账号资料、对象键或音频。上架不需要试听或指定型号。用户资格见[用户端音色契约](audio.md)。

副作用：仅查询本地目录。

错误：本组接口均要求管理员会话，拒绝查询参数（400 `QUERY_INVALID`）。路径中的 `{id}` 使用官方音色 UUID，目标不存在时返回 404 `VOICE_NOT_FOUND`。写入及审计在同一事务中完成，审计失败则回滚并返回 503 `ADMIN_UNAVAILABLE`。

## POST /api/v1/admin/voice-library/sync

身份：当前登录管理员，并携带精确允许的 Origin。

输入：严格允许 `scope`、`apiKey`、`modelId`、`voiceIds`、`maxVoices`、`previewText`、`confirmPaidTts`，正文最多 65,536 字节。`scope` 必须为 `catalog`、`previews` 或 `all`。`catalog` 拒绝试听相关字段。`previews` 与 `all` 要求 `confirmPaidTts:true`、可用 `modelId`，并使用 `maxVoices`（1 至 50，默认 20）、可选 UUID 音色列表和 1 至 100 个码点的无控制字符 `previewText`。`apiKey` 仅本次内存使用，省略时读取已保存探测凭据。

成功：202 `{job:VoiceSyncJob}`，后台异步执行。目录阶段只新增缺失上游 ID 或补齐空描述，试听阶段只处理缺失试听，单条收费请求失败后继续剩余目标且不自动重试。

错误：400 `ADMIN_INPUT_INVALID`、`PROBE_KEY_REQUIRED` 或 `VOICE_SYNC_MODEL_UNAVAILABLE`，503 `PROBE_CREDENTIAL_UNAVAILABLE`、`AUDIO_PROCESSING_UNAVAILABLE` 或 `AUDIO_STORAGE_UNAVAILABLE`，已有任务运行时返回 409 `VOICE_SYNC_IN_PROGRESS`。

副作用：创建 PostgreSQL 任务租约并在后台读取目录或生成试听，写入音色、审计和任务进度。不会使用 Redis 或消息队列。

## GET /api/v1/admin/voice-library/sync/latest

身份：当前登录管理员。无查询参数。

输入：无查询参数、无正文。

成功：200 `{job:VoiceSyncJob|null}`。

错误：身份或查询参数错误见共同约定。

副作用：只读最近一次音色同步任务，不清理历史任务或触发同步。

## GET /api/v1/admin/voice-library/sync/{jobId}

身份：当前登录管理员。`jobId` 必须为 UUIDv4，无查询参数。不存在返回 404 `VOICE_SYNC_NOT_FOUND`。

输入：无查询参数、无正文。

成功：200 `{job:VoiceSyncJob}`。任务包含 `id`、`scope`、`status`、`actorName`、`progress`、`summary`、`errorCode`、`errorMessage`、`startedAt` 和 `finishedAt`。`summary.errors` 最多保留前 50 条，错误消息使用固定安全文本。

错误：非法 UUID 返回 400 `ADMIN_INPUT_INVALID`，任务不存在返回 404 `VOICE_SYNC_NOT_FOUND`，其余见共同约定。

副作用：只读指定任务状态，不续租、不重试外部请求、不改变任务终态。

## POST /api/v1/admin/voice-library

身份：当前登录管理员。

输入：JSON `{upstreamId,name,language?,accent?,gender?,age?,style?,description?,tags?}`。上游 ID 和名称必填。上游 ID 最多 256 个 UTF-8 字节，名称最多 100 个字符。语言、口音、性别、年龄、风格各最多 100 个字符，描述最多 2000 个字符。这六个选填文本字段均可为 `null`。标签为最多 50 项的字符串数组，每项最多 100 个字符。文本禁止控制字符，去除首尾空白后须非空，按 Unicode 码点计数。拒绝额外字段。

成功：201 [Voice](#get-apiv1adminvoice-library)。初始未上架，无试听或短样本。

错误：输入非法返回 400 `ADMIN_INPUT_INVALID`，上游 ID 重复返回 409 `VOICE_ALREADY_EXISTS`。

副作用：在管理与供应商共用的数据库事务内新增音色和 `voice.create` 审计。每个上游 ID 只建一条。所有音色写入都在同一事务中记录操作人和前后状态，审计写入失败则回滚并返回 503 `ADMIN_UNAVAILABLE`。

## POST /api/v1/admin/voice-library/import

身份：当前登录管理员。

输入：仅接受 UTF-8 JSON 对象 `{items:[...],published?:boolean}`，省略状态时新增项默认未上架，1 至 1000 项，正文总计最多 1 MiB。每项与[手工录入](#post-apiv1adminvoice-library)字段相同。

```json
{
  "items": [
    {
      "upstreamId": "example-news-01",
      "name": "新闻女声",
      "language": "普通话",
      "tags": ["新闻"]
    }
  ]
}
```

成功：200 `{items:[{index,status,reason?}]}`。按原顺序逐项返回，`index` 从 0 开始。`created` 为新增，`duplicate` 为库内或本批之前有效行已存在，`failed` 为行格式非法。后两类均有原因。坏行不占用 ID，重复行不覆盖已有资料。

错误：外层结构、项目数非法返回 400 `ADMIN_INPUT_INVALID`，正文超限返回 413 `BODY_TOO_LARGE`。存储或审计失败时整批回滚，返回 503 `ADMIN_UNAVAILABLE`。

副作用：仅新增行采用所选上架状态，每条写入 `voice.create` 审计。直接上架时同时关联可用账号引用。重复行不改变原状态。

## PATCH /api/v1/admin/voice-library/{id}

身份：当前登录管理员。

输入：提交[录入字段](#post-apiv1adminvoice-library)中除 `upstreamId` 之外的任意子集或布尔值 `published`，至少提供一项。仅发 `{"published":true}` 即可上架，传 `false` 即可下架。

成功：200 和更新后的 [Voice](#get-apiv1adminvoice-library)。

错误：非法输入返回 400 `ADMIN_INPUT_INVALID`。

副作用：上架时关联本人可用的 OneLink 系统引用。下架保留历史引用、收藏和已受理任务，停止新选用。相同状态重放不重复写入。实际变更记录 `voice.update`、`voice.publish` 或 `voice.unpublish`。

## POST /api/v1/admin/voice-library/batch

身份：当前登录管理员。

输入：提交 `{ids:string[],published:boolean}`，正文最多 1 MiB。勾选时传所选 UUID，按筛选处理时传筛选结果全部 UUID，跨列表页生效。服务端对非空 UUID 数组去重，只锁定目标行。

错误：任一目标不存在则整批返回 404，不部分写入。参数非法返回 400 `ADMIN_INPUT_INVALID`，正文超限返回 413 `BODY_TOO_LARGE`。

成功：200 `{updated:number}`，仅统计状态变化的条目。

副作用：每项按单条操作的规则关联引用、记录审计。重复提交相同状态返回零条变更。

## POST /api/v1/admin/voice-library/{id}/preview

身份：当前登录管理员。

输入：仅接受 JSON `{mp3Base64}`，内容为标准 Base64 编码的 MP3，不带数据 URL 前缀，解码后至多 5 MiB、时长至多 5 分钟。

成功：200 和更新后的 [Voice](#get-apiv1adminvoice-library)。

副作用：服务端将原件写入项目私有 COS，实际解码后，不足 2 秒仅试听，2 至 5 秒复用原件，超过 5 秒生成 2 至 5 秒短样本。成功后事务替换元数据并记录 `voice.preview`，较短的新文件会清除原样本引用。失败保留原版本。替换后只回收目录不再引用的对象，不触碰账号资产。

错误：字段或编码非法返回 400 `ADMIN_INPUT_INVALID`，文件非法返回 400 `VOICE_PREVIEW_AUDIO_INVALID`，超限返回 413 `BODY_TOO_LARGE`。处理服务未装配返回 503 `ADMIN_UNAVAILABLE`，存储或处理失败返回 503 `AUDIO_STORAGE_UNAVAILABLE`、`AUDIO_PROCESSING_UNAVAILABLE` 或 `AUDIO_INPUT_CHANGED`。

## GET /api/v1/admin/voice-library/{id}/preview

身份：当前登录管理员。

输入：无查询参数，无正文。

成功：200 `audio/mpeg` 原始 MP3，带 `Cache-Control: no-store`。

错误：目标存在但尚无试听返回 404 `VOICE_PREVIEW_NOT_FOUND`。其余同[列表接口](#get-apiv1adminvoice-library)。

副作用：鉴权后按当前元数据读取项目私有 COS，校验长度和摘要，不返回对象存储地址。

## GET /api/v1/admin/voice-library/{id}/audit

身份：当前登录管理员。

输入：无查询参数，无正文。

成功：200 `{items:[{actorName,action,createdAt,before,after}]}`。按时间倒序提供当前音色的变更记录。批量上下架记录前后状态，试听记录版本与试听、样本可用性。审计不包含音频或存储键。

错误：同[列表接口](#get-apiv1adminvoice-library)。

副作用：只读。仅按音色 ID 和音色动作读取 `mio_admin_audit_logs`，不返回同目标字符串下的其他业务日志。

## GET /api/v1/admin/dynamic-models

身份：当前登录管理员。

输入：无查询参数。

成功：200 `{items}`。注册表包含图片智能超清 `image.smart_upscale`、局部涂抹重绘 `image.inpaint`、智能扩图 `image.outpaint`、视频智能超清 1080P `video.smart_upscale_1080p`、视频智能超清 4K `video.smart_upscale_4k`、视频去字幕 `video.subtitle_remove` 和视觉理解 `chat.vision_understand`。每项为 `{sceneKey,label,domain,requiredOperation,consumerStatus,description,enabled,revision,primaryModelId,fallbackModelIds,modelStates,updatedBy,updatedAt}`。尚未保存过的场景返回 `enabled:false`、`revision:0`、`primaryModelId:null`、`fallbackModelIds:[]`。选模列表复用 `GET /api/v1/admin/models`。`modelStates` 仅按主备顺序返回已绑定模型的来源、可见性、探测命中和路由状态。图片场景要求路由启用且可解析为 `image.generate`，具体请求的协议兼容性由[图片准入](../providers.md#图片场景选模)判断。视觉理解场景的 `domain` 和 `requiredOperation` 均为 `chat`，`consumerStatus=active`。三个视频场景均为 `domain=video`、`requiredOperation=video.generate`、`consumerStatus=active`，按下方保存规则检查路由是否就绪。符合要求的模型状态为 `ready`，其余为 `unavailable` 并附 `reason`。

错误：400 `QUERY_INVALID`；其余见共同约定。

副作用：只读查询，不联网。

## PUT /api/v1/admin/dynamic-models/{sceneKey}

身份：当前登录管理员，携带精确允许的 Origin；读取 JSON 正文前完成单次会话鉴权。

输入：路径参数 `sceneKey` 须命中闭合注册表；正文严格包含 `{expectedRevision,enabled,primaryModelId,fallbackModelIds}`。`expectedRevision` 为非负整数（首次写入为 0）；`fallbackModelIds` 最多 5 项、互异且不含 `primaryModelId`；`enabled=true` 时 `primaryModelId` 必填；`primaryModelId=null` 时 `fallbackModelIds` 须为空数组。

成功：200 `{item}`，结构同 `GET /api/v1/admin/dynamic-models` 单项，修订号递增。允许绑定 `userVisible=false` 的平台模型（C 端列表是否展示仍在基础模型配置与手动新增模型配置页控制）。

启用图片场景时，主备模型均须有已启用且合法的 `image.generate` 路由。绑定时不按尺寸、参考图、蒙版、扩图路径或异步能力筛选。

启用视觉理解场景时，主备模型都须有合法、已启用的 OneLink `chat` 路由。`capabilityMetadata.inputModalities` 须含 `image`，若声明 `allowedInputImageTypes` 则须含 `image/jpeg`。解析后的 `maxOutputTokens` 至少为 512，省略时沿用 1024。无需声明 `contextWindow`。已启用且可解析的路由不满足这些视觉能力要求时返回 409 `SCENE_MODEL_CAPABILITY_MISMATCH`。启用后，移除绑定路由的图片能力、禁止 JPEG 或将最大输出调至 512 以下，均返回 409 `SCENE_BINDING_IN_USE`。

启用视频场景时，每个主备模型都须有已启用、可解析且运行时就绪的 `video.generate` 路由。两档超清和去字幕均可绑定满足这些条件的平台视频模型。停用场景时允许保留已停用或缺失的路由绑定。管理端的 `ready` 表示路由就绪。[模型目录](providers.md)和提交入口会继续核对视频输入及各场景的能力要求。超清需要支持目标清晰度，去字幕需要能通过 `video_edit` 原生保留音轨。

错误：非法输入返回 400 `ADMIN_INPUT_INVALID`。未知场景返回 404 `SCENE_NOT_FOUND`，模型不存在返回 404 `MODEL_NOT_FOUND`。修订号冲突返回 409 `SETTINGS_CONFLICT`。启用场景时，缺少所需操作的路由返回 409 `ADAPTER_PENDING`。路由已停用时优先返回 409 `MODEL_ROUTE_DISABLED`。已启用的视觉理解、图片或视频路由无法解析，或视频运行时未就绪时，返回 409 `ADAPTER_PENDING`。

副作用：在单事务内按 `catalog_models (C 序) → model_routes → scene_bindings` 锁序核验并持久化 `mio_provider_scene_bindings` 与 `mio_provider_scene_binding_models`，同步写入 `dynamic_model.update` 审计日志。

## GET /api/v1/admin/onelink/sso

身份：当前登录管理员。

输入：无查询参数。

成功：200 `{config:{environment,enabled,clientName,clientId,expectedClientId,registrationStatus,registrationSource,lastRegisterCode,lastRegisterTraceId,lastRegisterMessage,lastRegisteredAt,revision,updatedBy,updatedAt},runtime:{configured,hasEncryptionKey,authorizeOrigin,registerOrigin,callbackUrl,tokenVerificationMode}}`。当 `mio_admin_onelink_sso_config` 尚无当前环境记录时，默认返回 `enabled:false`、`registrationStatus:'unregistered'`、`revision:0` 与空注册元数据；`runtime.tokenVerificationMode` 返回 `strict`（缺省或未配置，回调拒绝所有令牌）、`introspect`（服务端在线验真）或 `local_unverified`（受控环境仅校验 JWT 结构与声明，生产环境拒绝）。`runtime` 仅报告配置就绪度与脱敏后的 origin/回调地址，绝不返回 `MIO_ONELINK_SSO_ENC_KEY`。

错误：见共同约定。

副作用：读取当前环境的万联 SSO 配置并同步刷新内存策略快照，不修改数据库且不联网。

## PATCH /api/v1/admin/onelink/sso

身份：当前登录管理员；读取正文前完成单次管理员会话鉴权。

输入：`{expectedRevision,enabled,expectedClientId?}`，严格拒绝额外字段。`expectedRevision` 为非负整数；`enabled` 为布尔值；`expectedClientId` 可省略、为 `null` 或 `1..128` 字符且不含空白/控制字符且不为 `routerClientId` 的字符串。

成功：200，返回结构与 `GET /api/v1/admin/onelink/sso` 相同；首次写入后 `revision` 为 `1`，后续每次更新递增 `1`。

错误：服务端未配齐 OneLink SSO 环境变量却尝试设置 `enabled:true` 返回 400 `ONELINK_SSO_NOT_CONFIGURED`，字段非法或传入 `routerClientId` 返回 400 `ADMIN_INPUT_INVALID`，`expectedRevision` 冲突返回 409 `SETTINGS_CONFLICT`；其余见共同约定。

副作用：在单事务内按乐观锁写入 `mio_admin_onelink_sso_config` 并记录 `action='onelink.sso.update'`、`target_id=<environment>` 的脱敏审计日志；事务提交后立即刷新内存只读策略快照，无需重启服务。

## POST /api/v1/admin/onelink/sso/register

身份：当前登录管理员；读取正文前完成单次管理员会话鉴权。

输入：`{}`，严格拒绝额外字段。

成功：200 `{outcome,upstreamCode,errorCode,traceId,config,runtime}`，其中 `outcome` 为 `'registered' | 'already_exists_trusted' | 'rejected' | 'failed'`。`200` 校验合法 `clientId` 后持久化为 `registrationStatus='registered'` 并保留既有 `enabled` 与 `expectedClientId`；`362` 不阻塞，保留既有配置与已有 `clientId`（无 `clientId` 时按 `expectedClientId ?? clientName` 标记为 `trusted_existing`）；`363`、`364` 及上游故障返回脱敏 `errorCode`（`ONELINK_CLIENT_NAME_INVALID`/`ONELINK_CLIENT_TEMPLATE_MISSING`/`ONELINK_REGISTER_UPSTREAM_FAILED`）与 `traceId`，不覆盖既有配置或登记状态。

错误：服务端未配置 OneLink SSO 返回 503 `ONELINK_SSO_UNAVAILABLE`，已有同进程注册请求在途返回 409 `ONELINK_REGISTER_IN_PROGRESS`；其余见共同约定。

副作用：单次受控向配置的万联注册地址发送 `POST {"clientName":"<clientName>"}`（10 秒超时、32 KiB 响应上限、拒绝重定向、零重试），按结果更新配置表、刷新内存策略快照并写入 `onelink.sso.register` 或脱敏的 `onelink.sso.register_failed`（仅含 `code` 与 `traceId`）审计日志。

## POST /api/v1/admin/models/fetch-input-formats

身份：当前登录管理员。

输入：`{targets:[{rawModelId,operation}]}`。请求不带查询参数，正文最多 65536 字节，1 到 100 个目标，同一 ID 与操作不能重复。厂商和驱动取自已有平台路由，不接收 URL、凭据或请求头覆盖。每批并发上限 4，每个目标共用 10 秒超时（含跳转和读取正文），单页最多 2 MiB，不重试。

按厂商和驱动选择固定官方页面，可灵按提交接口区分普通和全能模型。火山方舟视频共用创建任务文档，基础格式适用于全部同协议模型，扩展格式按文档标明的版本门槛匹配。火山方舟和可灵读取 Markdown 正文，OpenAI 读取视觉指南和图片编辑参考。最多跟随 3 次重定向，逐跳检查 HTTPS 来源，不接受带用户名或密码的地址。各厂商独立允许以下来源。

- 火山引擎允许 `https://docs.volcengine.com`、`https://www.volcengine.com`。
- 可灵允许 `https://kling.ai`、`https://klingai.com`。
- OpenAI 允许 `https://developers.openai.com`、`https://platform.openai.com`。

成功：200 返回 `{items}`，按输入顺序逐项携带 `rawModelId`、`operation` 和以下状态。

- `ok` 携带 `suggestedFormats:{image,video,audio}`、`source`（厂商）、`sourceVersion`（`sha256-` 加页面摘要）、`sourceUrl`、`ignoredUpstreamFormats`、`warnings`。三组数组仅含[路由支持的规范 MIME](../providers.md#受控适配声明与实际验证)。仅从输入说明中识别图片、视频、音频 MIME 和已知媒体格式名称。识别到的格式超出该模态执行能力时才列入忽略清单，并给出 `UPSTREAM_FORMATS_FILTERED`。
- `unsupported_vendor` 表示未匹配到路由、无媒体输入或缺少已核实的文档映射。当前支持火山引擎、可灵和 OpenAI 的已映射接口。MiniMax 声音复刻暂未核实稳定机器可读来源，返回该状态。
- `upstream_unreachable` 表示网络、限流、超时、重定向越界或非成功响应。可在可访问环境确认后以离线补丁导入。
- `parse_failed` 表示正文超限、无法解析或任一必需模态未提取到可用格式。失败条目携带 `reason`，如 `INPUT_FORMATS_MISSING: video, audio`，不会把缺失的必需模态当作空列表成功返回。

错误：400 `ADMIN_INPUT_INVALID` 表示目标或请求结构非法。

副作用：只访问固定官方页面，不自动发布或修改路由。

## POST /api/v1/admin/models/autofill

身份：当前登录管理员，携带会话 Cookie 和精确允许的 `Origin`。

输入：请求不带查询参数，JSON 正文上限 65536 字节。正文仅允许 `{targets:[{rawModelId,operation,draft?}]}`，含 1 至 100 项，型号 ID 和操作的组合不得重复。精确型号 ID 沿用[规格查询](#post-apiv1adminonelinkmodel-specs)的单段路径约束，`operation` 须为平台路由操作。

`draft` 仅允许以下协议字段。传入时按草稿选择文档，支持未发布的模板和已修改的路由。缺省时才按型号与操作查已保存的路由。服务端只按固定映射选页，绝不接收外部 URL、凭据或自定义请求头。

| 字段                | 取值                                                                                                                                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vendor`、`driver`  | 必填，分别为 1 至 64 位小写英文字母、数字或连字符组成的安全标识符                                                                                                                                          |
| `submitPath`        | 必填，以单个 `/` 开始，后接 1 至 255 个英文字母、数字或 `._:/{}-` 中的字符。允许 `/v1beta/models/{model}:generateContent` 和 `/v1beta/models/{model}:predictLongRunning`。禁止连续斜杠、`.` 和 `..` 路径段 |
| `acceptsReferences` | 可选布尔值，表示对话草稿当前是否开启视觉，或图片生成草稿是否接受参考图。省略时按未开启处理                                                                                                                 |
| `videoMediaKinds`   | 可选数组，给出视频草稿当前开启的 `image`、`video`、`audio` 子集，可为空，不可重复                                                                                                                          |

先对每个不同型号查询一次 OneLink 详情。只为缺少上下文窗口的对话型号按批次补查至多一次列表。再按有效媒体能力查[固定官方文档](#post-apiv1adminmodelsfetch-input-formats)。两阶段各自最多并发 4 个，官网按目标共用 10 秒期限，含最多 3 次同厂商白名单内的 HTTPS 跳转和正文读取，单页上限 2 MiB，不重试。

成功：HTTP 200 `{fetchedAt,items}`。`fetchedAt` 为查询完成时的 UTC 时间。`items` 保持输入顺序，逐项返回 `rawModelId`、`operation`、`status`、`fields`、`onelink`、`officialDocs`、`warnings` 及以下适用的可选信息。`status` 为 `ok` 表示有字段或视频参考上限建议，`failed` 表示无可用建议。是否实际更新以草稿前后差异为准。

| 操作             | 可选的 `fields` 字段                                                                        | 规则                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `chat`           | `contextWindow`、`maxOutputTokens`、`inputModalities`、`reasoningSupported`、`inputFormats` | 额度为正整数 token。模态仅 `['text']` 或 `['text','image']`。只返回显式的 `reasoningSupported:true` |
| `image.generate` | `inputFormats`、`maxReferenceImages`                                                        | 接受参考图时可读取 OpenAI 编辑参考声明的 1 至 16 张上限                                             |
| `video.generate` | `inputFormats`、`resolutions`                                                               | 另在条目顶层返回可选的 `videoReferences:{maxImages,maxVideos,maxAudios}`                            |
| `audio.clone`    | `inputFormats`                                                                              | 只涉及音频样本。当前未核实可解析的 MiniMax 文档                                                     |

- `onelink` 为 `{status:'ok'}`、`{status:'not_found'}` 或 `{status:'failed',errorCode}`。错误码沿用[规格查询](#post-apiv1adminonelinkmodel-specs)。列表补查失败时保留详情已确认的独立声明。
- 仅 `video.generate` 且 OneLink 详情有效时返回可选的 `fields.resolutions: string[]`。它是[活跃线路定价规则](../integrations/onelink.md#管理后台公开模型规格查询)中合法清晰度的并集，按档位升序、小写去重。没有线路声明时省略。即使没有映射的官方文档，只要有清晰度建议，条目仍为 `ok`。
- 仅当至少两条活跃线路声明的清晰度集合不同时，`warnings` 包含 `CHANNEL_RESOLUTIONS_DIVERGED`，条目顶层同时返回 `commonResolutions: string[]`。公共交集沿用并集顺序，可以是 `[]`。未声明的线路不参与比较，交集仅供提示。
- 按模态采用「中转站未确认不扩权」。OneLink 详情明确支持时才可自动开启相应输入，明确否决时排除该模态。型号未找到、详情失败或没有有效声明（包括空 `inputMethods`）时能力未知。此时仅为原已开启的输入补 MIME 或参考图张数，视频上限仅提示。只要返回这类未确认的官网建议，`warnings` 就包含 `ONELINK_UNCONFIRMED`。只返回 OneLink 额度或未取得任何官网字段时不加此告警。
- 仅 `chat` 透传 OneLink 额度告警 `MAX_OUTPUT_MISSING`、`CONTEXT_UNIT_SUSPECT`、`MAX_OUTPUT_EXCEEDS_CONTEXT`、`CHANNEL_LIMITS_DIVERGED`。非空的 `contextRange` 和 `maxOutputRange` 分别在条目顶层以 `[min,max]` 返回。缺失或被规格校验排除的额度不覆盖草稿。实际草稿输出超窗时保留数值并由表单提示核对。
- 线路视觉声明优先。仅在线路没有结论时，以非空的已知 `inputMethods` 判断是否包含 `image`。确认关闭视觉时不请求官网，返回 `officialDocs:{status:'skipped',reason:'VISION_DISABLED_BY_ONELINK'}`，`warnings` 包含同名告警。确认开启时即使原路由仅支持文本也在本次请求内获取图片格式。未知时保留原开关，纯文本草稿不访问视觉页。
- 无有效输入时，只有已识别的火山 Seedance 系列且 OneLink 明确支持至少一种媒体输入，才读取视频参考上限。其余已映射路由直接返回 `officialDocs:{status:'unsupported_vendor',reason:'NO_MEDIA_INPUT'}`。未命中参考上限且无可补格式时返回 `parse_failed`，无字段建议时条目为 `failed`。
- 官网成功返回 `officialDocs:{status:'ok',sourceUrl,sourceVersion}`，失败返回 `{status,reason}`，状态沿用 `unsupported_vendor`、`upstream_unreachable`、`parse_failed`。必需模态缺少格式时不返回残缺的 `inputFormats`，已明确解析的数字上限可独立保留。
- `inputFormats` 使用 `{image,video,audio}` 规范 MIME 列表。超出执行能力的格式放进非空的 `ignoredFormats` 并给出 `UPSTREAM_FORMATS_FILTERED`。仅当路由已开启该模态或命中的视频上限对它为正，且 OneLink 明确排除时，才给出对应的 `ONELINK_REJECTS_IMAGE`、`ONELINK_REJECTS_VIDEO` 或 `ONELINK_REJECTS_AUDIO`。视频建议中相应格式为空、对应上限归零。无有效格式时省略整个 `inputFormats`。
- 火山 Seedance 按相同主次版本的精确变体或系列通用声明选取上限。仅当 `onelink.status='ok'`、无 `ONELINK_UNCONFIRMED`、收窄后三项最大值不超过 16 且已有视频参数对象时，抽屉才在整批确认后写入三项，联动提升 `maxInputs` 并同步 `allowedInputMedia`。未确认时保留所有原上限，超过 16 时提示人工换算。两种情况下，已开启模态的格式仍可独立更新。详见[字段映射](../integrations/model-autofill.md)。

错误：请求结构非法返回 400 `ADMIN_INPUT_INVALID`，查询参数非法返回 400 `QUERY_INVALID`，正文超限返回 413 `BODY_TOO_LARGE`。会话和来源错误见共同约定。

副作用：回填只读，不保存或发布路由，不改写草稿的 `sourceKind`、`source`、`sourceVersion`。管理员复核后沿既有发布与审计链路保存。

管理端依据当前草稿在本地生成预写入预览，仅列出有变化的字段、前后值及来源。确认后整批写入草稿，取消或修改草稿即作废预览。

## GET /api/v1/admin/models/input-formats/export

身份：当前登录管理员。

输入：无查询参数。

成功：200 返回启用及停用的可配置媒体输入声明。

```json
{
  "schemaVersion": 1,
  "items": [
    {
      "rawModelId": "openai/gpt-4o",
      "operation": "chat",
      "vendor": "openai",
      "driver": "openai-chat",
      "inputFormats": { "image": ["image/png", "image/jpeg"], "video": [], "audio": [] },
      "source": "admin-console",
      "sourceVersion": "2026-12-16"
    }
  ]
}
```

每项仅导出四个匹配键 `rawModelId`、`operation`、`vendor`、`driver` 和 `inputFormats`，以及可选的 `source`、`sourceVersion`。不导出凭据、路由路径、上架或启停状态、默认模型与数据库 UUID。支持 `openai/gpt-4o` 等带命名空间的原始模型 ID。可用的来源和版本各自原样导出，来源可以是 `admin-console` 或 `volcengine-ark-docs`，版本可使用日期、发布标签或摘要。URL、内部成员发现来源和指向本地目录的来源不进入补丁。

错误：携带查询参数时返回 400 `QUERY_INVALID`。

副作用：无。

## POST /api/v1/admin/models/input-formats/preview

身份：当前登录管理员。

输入：上面的 v1 补丁，无查询参数。预览和发布请求各限 1 MiB、1 到 500 条，拒绝重复 `(rawModelId,operation)` 和未知字段。按四个键精确匹配，`rawModelId` 沿用文档查询的原始 ID 规则（允许 `/`），`vendor` 和 `driver` 沿用路由安全标识规则。

可选来源和版本去除首尾空白后须非空，分别最多 500 和 200 个字符，禁止控制字符、换行、URL 及内部发现标识 `onelink-v1-models`、`legacy-complete-discovery`。来源以 `/` 开头或结尾时按路径处理。

成功：200 返回 `{items:[{rawModelId,operation,status,declarationVersion,currentFormats,nextFormats}]}`，顺序与请求相同。状态为 `ready_to_update`、`unchanged`、`skipped_not_found`、`skipped_driver_mismatch` 或 `invalid_formats`。版本为当前声明版本，未匹配到 ID 和操作时为 null。`currentFormats` 为已有声明的格式，无则为 null。`nextFormats` 为补丁输入的格式，结构损坏时为 null。

错误：400 `ADMIN_INPUT_INVALID` 表示版本、标识或外层结构非法。

副作用：无。

## POST /api/v1/admin/models/input-formats/publish

身份：当前登录管理员。

输入：沿用预览的匹配键、格式与来源规则，保留原始模型 ID 中的 `/`。逐项增加来自预览的正整数 `expectedDeclarationVersion`。不带查询参数。

成功：200 返回 `{total,inserted,updated,unchanged,revisions}`，不创建新路由。

错误：条目缺失、厂商或驱动不匹配、版本冲突整批返回 409 `ROUTE_REVISION_CONFLICT`，非法格式返回 400 `ROUTE_INVALID`。版本和补丁结构非法返回 400 `ADMIN_INPUT_INVALID`。

副作用：仅合并格式和显式提交的来源字段，省略的来源、版本及其余声明保持原值。单事务内复核版本并将有变化的声明写入 `mio_provider_model_route_revisions`，无变化不产生新版本。

## POST /api/v1/admin/models/import

身份：当前登录管理员。

输入：`{items}`，单批 1 至 500 项，每项支持 `{rawModelId,displayLabel?,vendorLabel?,category?,description?,supplierMetadata?,userVisible?,callNotes?}`。省略 `category` 时根据型号 ID 推断分类。显式传入 `null` 或空字符串时，新模型的主表分类存为 `null`。

成功：200 `{imported,updated,skipped}`，其中 `updated=0`。已存在的 ID 计入 skipped 并保留平台配置。

错误：400 `ADMIN_INPUT_INVALID`。新模型请求上架且没有启用路由时，归类为 `music` 的型号可作为音乐预设上架，其他型号返回 409 `MODEL_ROUTE_REQUIRED`。分类按实际导入值确定，省略时使用推断结果。

副作用：新项以 `origin_source='onelink-import'` 写入平台目录，默认 `user_visible=false`。同时移除同 ID 的忽略标记并登记审计。

## GET /api/v1/admin/models

身份：当前登录管理员。

输入：可选查询参数 `q`（关键词）、`category`（`chat|image|video|voice|music`）、`status`（`enabled|disabled|pending`）、`visibility`（`visible|hidden`）、`originSource`（`onelink-import|admin-manual|route-import`）。

成功：200 `{summary,items,platformDefaults}`。以平台模型主表 `mio_provider_catalog_models` 为权威来源，合并探测命中标记、跨用户脱敏发现/实测统计、平台路由、可见状态与垂直业务引用列表 `sceneBindings`（每项含 `{sceneKey,label,role,priority,enabled}`），不暴露普通用户账号明细或私有凭据。每个模型的 `audioRoutes` 返回语音操作的 `operation`、`route`、`enabled`、`declarationVersion`、`verifiedUserCount` 和 `updatedAt`。`status` 筛选和路由汇总包含语音操作。实测人数按 raw ID 及操作聚合本人记录。chat、image、video 核对凭据与路由声明版本以及操作、驱动，语音还核对当前成功发现版本。

操作为 `audio.tts` 的条目还返回布尔值 `runtimeAvailable`。已启用且通过语音合成运行时路由校验时为 `true`。平台默认语音候选还须满足 `policy.userVisible` 为 `true`。

存在图片路由时，`imageRouteMeta.runtimeAvailable` 必为布尔值，路由已启用、可按运行时规则解析且满足异步执行要求时为 `true`。要求异步的路由须声明支持异步 `generate`。无图片路由时 `imageRouteMeta` 为 `null`。

存在视频路由时，`videoRouteMeta.runtimeAvailable` 必为布尔值，表示该声明是否可解析且具备运行支持。模型上架状态与路由启停分别由 `policy.userVisible` 和 `videoRouteMeta.enabled` 表示。无视频路由时 `videoRouteMeta` 为 null。

`platformDefaults` 固定按 chat、image、video、voice、music 返回五项 `{usage,rawModelId,modelRef,displayLabel,updatedBy,updatedAt}`，不受列表筛选影响。未设置用途时除 `usage` 外均为 null。已设置时 `modelRef` 为平台模型的稳定引用，`displayLabel` 为当前可空展示名称，`updatedBy` 为写入管理员用户名，`updatedAt` 为 ISO 8601 时间。音乐候选为平台目录中已归类为 `music` 的型号，允许隐藏且无路由。

错误：400 `QUERY_INVALID`；其余见共同约定。

副作用：只读聚合查询，不解密、不联网。

## PUT /api/v1/admin/models/defaults

身份：当前登录管理员，使用精确匹配允许列表的 Origin。读取 JSON 前执行单次会话鉴权。

输入：仅 `{usage,rawModelId}`。用途为 `chat`、`image`、`video`、`voice` 或 `music`。字符串为精确的目录型号，null 清除该用途。

成功：200 `{platformDefaults}`，与模型通览的五项结构相同。chat、image、video、voice 要求型号上架及用途路由可运行，voice 对应 `audio.tts`。chat 路由须显式声明 `contextWindow` 和 `maxOutputTokens`，两项均为正安全整数，最大输出须在窗口内。music 要求型号的目录分类为 `music`，允许保持隐藏且无路由。可见音乐默认作为预设出现在用户目录，执行仍为待适配。

错误：输入非法返回 400 `ADMIN_INPUT_INVALID`；型号不存在返回 404 `MODEL_NOT_FOUND`；需要上架的型号未上架返回 409 `MODEL_HIDDEN`；路由缺失、适配未就绪或不受运行支持返回 409 `ADAPTER_PENDING`；路由停用返回 409 `MODEL_ROUTE_DISABLED`；chat 路由先核对 `contextWindow`，缺失或不合规返回 409 `MODEL_CONTEXT_WINDOW_REQUIRED`，通过后缺显式 `maxOutputTokens` 返回 409 `MODEL_MAX_OUTPUT_TOKENS_REQUIRED`；music 选择其他分类或未分类型号返回 409 `MODEL_USAGE_UNSUPPORTED`。其余见共同约定。

副作用：设置在事务内锁定目录行，需要路由的用途再锁定对应操作路由。核验资格后写入供应商域默认表及 `model.default.update` 审计。清除幂等删除并在同一事务记录 `model.default.clear`。

## POST /api/v1/admin/models

身份：当前登录管理员。

输入：`{rawModelId,displayLabel?,vendorLabel?,category?,description?,userVisible?,callNotes?}`。

成功：201 `{model}`。

错误：ID 已存在返回 409 `MODEL_ALREADY_EXISTS`，输入非法返回 400 `ADMIN_INPUT_INVALID`。请求上架但无启用路由时，归类为 `music` 的型号可作为音乐预设上架，其他型号返回 409 `MODEL_ROUTE_REQUIRED`。

副作用：在平台模型主表新建模型，`origin_source='admin-manual'`，省略可见性时默认下架。同事务写入审计。

## PATCH /api/v1/admin/models

身份：当前登录管理员。

输入：`{rawModelId,displayLabel?,vendorLabel?,category?,description?,userVisible?,callNotes?}`。

成功：200 `{model}`。

错误：目标不存在返回 404 `MODEL_NOT_FOUND`。请求上架时，修改后的分类为 `music` 可作为音乐预设直接上架，其他分类要求有启用路由。保持可见并从 `music` 改为其他分类时也要求有启用路由。未满足路由要求返回 409 `MODEL_ROUTE_REQUIRED`。隐藏需要上架的平台默认型号，或修改已设为音乐默认的型号的 `music` 分类，返回 409 `PLATFORM_DEFAULT_IN_USE`。输入非法返回 400 `ADMIN_INPUT_INVALID`。

副作用：在目录行锁内校验上架资格，更新平台模型和可见状态，登记变更前后快照。

## DELETE /api/v1/admin/models

身份：当前登录管理员。

输入：`{rawModelId,ignoreFutureImports?,summary?}`。

成功：200 `{ok:true,rawModelId,deletedRoutesCount}`。

错误：目标不存在返回 404 `MODEL_NOT_FOUND`；删除平台默认引用的型号返回 409 `PLATFORM_DEFAULT_IN_USE`；删除仍被垂直业务动态模型绑定的型号返回 409 `SCENE_BINDING_IN_USE`。其余见共同约定。

副作用：级联删除该模型关联的平台路由（追加 `action='delete'` 修订快照），从 `mio_provider_catalog_models` 移除该模型，用户目录立即移除该型号并阻止新调用，可选写入 `mio_admin_ignored_models` 防止后续预览默认勾选，并记录删除审计。音色上架状态不变，用户可配音的型号随有效路由变化。

## POST /api/v1/admin/routes/preview

身份：当前登录管理员。

输入：`{route}`，只接受单条图片或视频路由。服务端使用所选型号执行与发布相同的结构、模式与参数校验。

成功：200 `{driver,submitPath,queryPathTemplate,supportedModes,requiredInputs,runtimeAvailable}`。运行时支持情况与供应商实际开通情况分别判断。

错误：路由不合法时返回 400 `ROUTE_INVALID`。其余见共同约定。

副作用：不读写模型配置，不提交生成任务。发布事务仍检查版本、默认项与绑定。

## POST /api/v1/admin/routes

身份：当前登录管理员。

输入：`{routes,summary?,expectedDeclarationVersions?}` 或单条 `{route,summary?}`；严格复用逻辑路由器 `validateRouteImportPayload` 校验（单批 1 至 500 条，上限 65536 字节），`summary` 可选最多 500 字符。批量形态可提供 `expectedDeclarationVersions`，按原始 `routes` 次序一一对应，每项为所读现有路由的正 32 位整数 `declarationVersion`。

已绑定场景的图片路由只要保持启用且合法，即可修改尺寸、参考图、驱动、路径或蒙版等声明。平台默认模型的资格单独校验。

图片路由同时配置尺寸白名单和 `requestDefaults.defaultSize` 时，默认尺寸须在白名单中。未配置 `resolutionSizeMap` 且允许自定义尺寸时，也可使用符合自定义尺寸约束的像素值。

成功：200 `{total,inserted,updated,unchanged,revisions}`。

错误：路由规格或版本前置参数不合法时返回 400 `ROUTE_INVALID`。提供版本前置时，在发布事务内锁定后检查每条当前路由。任一路由不存在或版本不同即返回 409 `ROUTE_REVISION_CONFLICT`，整批回滚，客户端需重新读取路由后预览。使平台默认引用的操作失效的变更，包括清空默认 chat 的显式输出上限，返回 409 `PLATFORM_DEFAULT_IN_USE` 并回滚整批；使已启用垂直业务动态模型引用的操作失效时返回 409 `SCENE_BINDING_IN_USE` 并回滚整批。其余见共同约定。

副作用：在事务内登记平台模型、写入路由与修订快照。新登记模型按该批是否有启用路由决定可见状态；已有目录的可见设置保留，停用最后一条启用路由时同步下架。实质变更及删除后重建使用新声明版本，旧观察失效。

模型下架、删除或改变 chat 路由后，已受理的漫剧结构化任务在下一次出站前按冻结型号复核资格。任务可能以 `MODEL_HIDDEN`、`MODEL_NOT_FOUND`、`MODEL_ROUTE_DISABLED` 或 `ADAPTER_PENDING` 结算。查看漫剧任务时，模型输出校验失败的观测可含 `observations[].validationIssues`。任务结果通过漫剧接口读取，管理写入仍按其自己的规则返回 HTTP 状态。[漫剧任务](drama.md)

## DELETE /api/v1/admin/routes

身份：当前登录管理员。

输入：`{rawModelId,operation,summary?}`，`operation` 可为 `chat`、`image.generate`、`video.generate`、`audio.voices.list`、`audio.tts` 或 `audio.clone`。

成功：200 `{deleted:{id,rawModelId,operation,declarationVersion,action:'delete'}}`。

错误：目标路由不存在返回 404 `ROUTE_NOT_FOUND`；删除平台默认引用的操作返回 409 `PLATFORM_DEFAULT_IN_USE`；删除已启用垂直业务动态模型引用的操作返回 409 `SCENE_BINDING_IN_USE`；其余见共同约定。

副作用：删除指定操作的平台路由并写入 `action='delete'`、`after_route=null` 修订快照。删除最后一条启用路由时同步下架。

## POST /api/v1/admin/routes/rollback

身份：当前登录管理员。

输入：`{revisionId,summary?}`；`revisionId` 为目标历史修订 UUID。

成功：200 `{revisionId,rawModelId,operation,declarationVersion,unchanged}`。

错误：未知修订 ID 返回 404 `REVISION_NOT_FOUND`，指向 `delete` 空快照修订返回 400 `REVISION_NOT_RESTORABLE`；回滚会使平台默认引用的操作失效时返回 409 `PLATFORM_DEFAULT_IN_USE`；回滚会使已启用垂直业务动态模型引用的操作失效时返回 409 `SCENE_BINDING_IN_USE`；其余见共同约定。

副作用：读取目标历史修订的 `after_route` 重新经同一校验与版本递增事务发布为新版本，并写入 `action='rollback'` 修订记录。

## GET /api/v1/admin/templates

身份：当前登录管理员。

输入：无查询参数。

成功：200 `{drivers:{chat,image,video,audio},categories,items,mediaProtocols}`，返回服务端已实现的协议驱动枚举及数据库中按 `sortOrder` 排序的全部动态快捷配置模板（含 `routeTemplate` 与 `uiHints`）。

`mediaProtocols` 按精确型号列出 `{operation,driver,submitPath,queryPathTemplate,modelIds,supportedModes,requiredInputs,templateKey,runtimeAvailable}`。编辑器按型号和操作筛选模板、限制路径和可选模式。对应模板可由管理员删除。驱动可执行仅说明服务具备处理该协议的代码，真实验证须核对当前版本的用户验证计数。批量保存沿用一次原子发布，校验错误定位到从 1 开始的行号。

增量迁移 `media_wan_avatar_gemini_horse_v1` 首次补入万相、可灵数字人、三款 Gemini 和三个 HappyHorse 专用模板。已有键不覆盖，再次迁移不恢复删除项。数字人的上传格式由专用声明指定，不抓取普通图生视频文档。

图片模板的可视化表单提供分辨率档位 × 比例矩阵或直传白名单、默认尺寸、输出张数上限和参考图张数上限。打开已有模板时保留已存声明。编辑时，从矩阵或直传白名单移除默认尺寸即同步清空该值。输出张数上限接受 1 到 16 的整数。设为 2 张及以上时启用 `allowExplicitN`，设为 1 张时保留原设置，原值缺省时启用。模板摘要展示声明的 `maxN`。OpenAI 路由在参考图上限大于 0 时声明生成和编辑，并填写编辑路径。其他驱动声明生成。异步配置保留查询模板、最大轮询次数和最长等待时间。固定输出格式在 `outputSpec.fixedOutputFormat` 设置，驱动默认值由路由配置保存。

`pnpm admin:migrate --apply` 以 `route_templates_image_resolution_matrix_v2` 更新 `updated_by='system-seed'` 的图片模板，并以 `route_templates_image_protocol_cleanup_v1` 清理 `seedream-5`、`seedream-5-pro`、`openai-images` 系统种子模板中不再参与设定的 `sequentialImageGeneration`、`stream` 与 `responseFormat` 键。OpenAI 系列系统模板提供 1K、2K、3K、4K 四档与 8 种画幅。仅在旧矩阵迁移键尚未登记时补种 `seedream-5-pro`，使用 `ON CONFLICT DO NOTHING`。已修改的模板按管理员保存的内容保留。已完成相应种子迁移的模板删除后仍保持删除，已发布的业务路由由管理员单独维护。

`kling-omni` 系统模板以 `image_list` 接收最多 10 张参考图，输出上限仍为 1 张。迁移键 `kling_omni_multi_reference_v1` 仅对已有的 `system-seed` 生图模板执行一次更新。原参考格式为 `image_list` 且上限仍为 1 时，将 `paramSpec.maxReferenceImages` 调整为 10 并同步说明。保留管理员修改，不补建已删除模板。已发布的 `image-kling-v3-omni` 路由需在管理台单独确认和调整参考图上限。

旧版升级还可清理系统种子聊天模板的历史默认输出预算，并以 `route_templates_video_voice_v1` 补充视频与语音原厂协议模板。聊天迁移仅清理 `openai-chat` 和 `anthropic-messages` 中操作为 `chat`、写入者为 `system-seed` 且值为 4096 的字段，并将结果写入种子历史。

错误：见共同约定。

副作用：只读查询。

## POST /api/v1/admin/templates

身份：当前登录管理员。

输入：`{templateKey,label,description?,sortOrder?,routeTemplate,uiHints?}`；`templateKey` 为 2 至 64 位 `[a-z0-9][a-z0-9_-]*`，`routeTemplate` 经 `validateModelRouteEntry` 严格校验协议合法性。

成功：201 `{template}`。

错误：`templateKey` 冲突返回 409 `TEMPLATE_KEY_TAKEN`，协议规格非法返回 400 `ROUTE_INVALID`；其余见共同约定。

副作用：向 `mio_admin_route_templates` 新增动态模板并写入审计。

## PUT /api/v1/admin/templates

身份：当前登录管理员。

输入：`{id,templateKey,label,description?,sortOrder?,routeTemplate,uiHints?}`。

成功：200 `{template}`。

错误：模板不存在返回 404 `TEMPLATE_NOT_FOUND`，`templateKey` 冲突返回 409 `TEMPLATE_KEY_TAKEN`，协议规格非法返回 400 `ROUTE_INVALID`；其余见共同约定。

副作用：更新指定动态模板并写入前后快照审计。

## DELETE /api/v1/admin/templates

身份：当前登录管理员。

输入：`{id}`。

成功：200 `{ok:true}`。

错误：模板不存在返回 404 `TEMPLATE_NOT_FOUND`；其余见共同约定。

副作用：从 `mio_admin_route_templates` 删除指定模板并写入审计；已初始化库重跑迁移不会复活已删模板。

## GET /api/v1/admin/revisions

身份：当前登录管理员。

输入：可选查询参数 `rawModelId`、`limit`（1 至 100，默认 50）。

成功：200 `{routeRevisions,auditLogs}`，按时间倒序返回路由版本快照与模型/模板/账号/全局配置管理审计。认证配置使用脱敏 `smsBypassCodeMasked`，站点展示使用 `imageUrlSha256` 比较前后图像。

人员管理可用 `GET /api/v1/admin/revisions?rawModelId=<userId>` 按 `target_id` 回查 `auditLogs`，通过 `action` 识别 `user.rename`、`user.disable`、`user.enable`、`user.trial.set_flag` 和 `user.trial.claim`。`beforeState` 与 `afterState` 分别对应操作前后的审计状态。

错误：400 `QUERY_INVALID`；其余见共同约定。

副作用：只读查询。

## GET /api/v1/admin/monitoring

身份：当前登录管理员。

输入：可选查询参数 `window`（`24h|7d|30d|all`，默认 `7d`）。

成功：200 `{window,generatedAt,providers,images,conversations,compute,rabbitmq,redis}`。除跨库脱敏聚合供应商凭据状态、图片生成三类失败桶、对话状态与计算 Outbox/Jobs 汇总外，并发返回由独立只读身份采集的 `rabbitmq`（Broker 版本、连接/通道、速率、节点内存/磁盘告警、各队列 Ready/Unacked/Consumers 与 DLQ 死信数）与 `redis`（PING RTT、时钟偏差、128 MiB 内存水位与 OOM 预警、`DBSIZE`、客户端连接、每秒 OPS 与 AOF 持久化状态）；未配置监控 URL 时对应项返回 `configured:false,status:'unconfigured'`。

错误：400 `QUERY_INVALID`；其余见共同约定。

副作用：执行有界只读聚合与隔离监控探针，不输出提示词、用户隐私、业务键值、API Key 或签名 URL。

## GET /api/v1/admin/settings/global

身份：当前登录管理员。

输入：无查询参数。

成功：200 `{settings:{auth:{emailPasswordEnabled,smsMode,smsBypassCode},revision,updatedBy,updatedAt},runtime:{envEmailPasswordDefault,smsProviderConfigured}}`。当 `mio_admin_global_settings` 尚无 `'auth'` 记录时，返回 `revision:0`、`emailPasswordEnabled:envEmailPasswordDefault`、`smsMode:'live'`、`smsBypassCode:null`、`updatedBy:null`、`updatedAt:null`。`runtime` 返回启动环境默认开关与当前进程是否配置腾讯短信供应商。

错误：见共同约定。

副作用：读取数据库中的全局认证配置并同步刷新服务内存策略快照，不修改数据库且不联网。

## PATCH /api/v1/admin/settings/global

身份：当前登录管理员；读取正文前完成单次管理员会话鉴权。

输入：`{expectedRevision,auth:{emailPasswordEnabled,smsMode,smsBypassCode}}`，严格拒绝额外字段。`expectedRevision` 为非负整数；`auth.emailPasswordEnabled` 为布尔值；`auth.smsMode` 为 `'live' | 'bypass' | 'disabled'`；当 `smsMode='bypass'` 时 `auth.smsBypassCode` 必须为 6 位数字字符串（`/^\d{6}$/`），其他模式下允许为 `null` 或 6 位数字字符串。

成功：200，返回结构与 `GET /api/v1/admin/settings/global` 相同；首次写入后 `revision` 为 `1`，后续每次成功更新递增 `1`。

错误：输入非法为 400 `ADMIN_INPUT_INVALID`；`expectedRevision` 与数据库当前版本不一致为 409 `SETTINGS_CONFLICT`；其余见共同约定。

副作用：在单事务内按乐观锁写入 `mio_admin_global_settings` 并记录 `action='settings.global.update'`、`target_id='auth'` 的审计日志（`summary`、`before_state` 与 `after_state` 均绝不写入 `smsBypassCode` 明文，仅以 `smsBypassCodeMasked` 保存前两位加 `****` 或 `null`）；事务提交后立即热更新内存认证策略快照，无需重启服务即可作用于下一次认证请求（详见[认证 HTTP 契约](auth.md)）。

## GET /api/v1/admin/settings/custom-providers

身份：当前登录管理员。

输入：无查询参数。

成功：200 `{enabled,allowLoopback,revision,updatedBy,updatedAt}`。首次设置前两个开关均为 `false`，`revision=0`，更新人和时间均为 null。

错误：见本域共同约定。

副作用：读取自定义服务商策略。

## PATCH /api/v1/admin/settings/custom-providers

身份：当前登录管理员。

输入：`{expectedRevision,enabled,allowLoopback?}`。版本为读取到的非负整数，`enabled` 必填，`allowLoopback` 可选，两个开关均为布尔值。`enabled=true` 时省略 `allowLoopback` 会保留原值，首次写入默认为 `false`。`enabled=false` 时自动将 `allowLoopback` 设为 `false`。同时提交 `enabled=false` 和 `allowLoopback=true` 会被拒绝。

成功：200 返回更新后的策略。首次写入版本为 1，此后每次成功更新递增 1。

错误：400 `ADMIN_INPUT_INVALID` 或 409 `SETTINGS_CONFLICT`。冲突后重新读取策略即可取得最新版本。

副作用：在同一事务更新策略并写入 `action=custom_provider_policy.update`、`target_id=custom_provider_policy` 的审计记录，前后状态均包含 `enabled`、`allowLoopback` 和 `revision`。关闭 `enabled` 后立即停止受理新自定义请求，保留已在途任务、用户配置和历史作品。

`allowLoopback` 只开放 Mio 插件进程所在网络环境的回环地址。关闭后立即拒绝发往回环的新请求。私网、链路本地及云元数据地址始终禁止。[自定义服务商](../providers.md#自定义服务商)

已有环境用 `pnpm custom-providers:migrate --apply` 升级策略表。已有行的 `allowLoopback` 默认为 `false`，原有修订和更新信息保留。

## GET /api/v1/admin/compute/summary

身份：当前登录管理员。

输入：无查询参数。

成功：200 返回实例新鲜度计数、在线实例已采样的实际占用、生效与部署硬上限、待槽、HOLD、A 侧转码/媒体待发数和最近一小时每实例事件峰值。

错误：400 `QUERY_INVALID`，401 `ADMIN_UNAUTHORIZED`（未登录或普通用户 Cookie），403 `ORIGIN_DENIED`，503 `COMPUTE_OPS_UNAVAILABLE`（未配置 Worker 实例或查询不可用）。

副作用：只读查询，无副作用。

## GET /api/v1/admin/compute/workers

身份：当前登录管理员。

输入：可选 `limit` 为 1–64，默认 32；可选 `offset` 为 0–64，默认 0。

成功：200 按实例 ID 返回分页，以 `MIO_COMPUTE_WORKER_INSTANCE_IDS` 配置实例为范围。无心跳的实例保留身份及未观测状态。

错误：400 `QUERY_INVALID`，401 `ADMIN_UNAUTHORIZED`，403 `ORIGIN_DENIED`，503 `COMPUTE_OPS_UNAVAILABLE`（未配置 Worker 实例或查询不可用）。

副作用：只读查询，无副作用。

## GET /api/v1/admin/compute/workers/{id}

身份：当前登录管理员。

输入：部署清单中的实例 ID，无查询参数。

成功：200 返回最近 boot、心跳与接收时间、实际/生效/硬限、等待、HOLD、活动执行、排空和 desired 状态。过期快照不代表当前进程仍在或已经退出。

错误：400 `QUERY_INVALID`，401 `ADMIN_UNAUTHORIZED`，403 `ORIGIN_DENIED`，404 `NOT_FOUND`（路径非法或实例不在部署清单内），503 `COMPUTE_OPS_UNAVAILABLE`（未配置 Worker 实例或查询不可用）。

副作用：只读查询，无副作用。

## GET /api/v1/admin/compute/executions

身份：当前登录管理员。

输入：可选 `instanceId`、`jobId`、`state` 及 `limit`。状态支持 `queued`、`active`、`released`、`cancelled`、`unknown`。默认 40，最多 100 条。

成功：200 返回最新优先的执行、协议、资源、归属、任务/attempt/inspection 身份与已知占槽时间。

独立视频探测使用 `protocol="video.probe.v1"`，包含视频生成任务 `jobId` 及探测 `attemptId`，`inspectionId` 为 null。资源为 `probe`，占用一个槽。时间线提供实际下载、探测与收尾阶段。

错误：400 `QUERY_INVALID`，401 `ADMIN_UNAUTHORIZED`，403 `ORIGIN_DENIED`，503 `COMPUTE_OPS_UNAVAILABLE`（未配置 Worker 实例或查询不可用）。

副作用：只读查询，无副作用。

## GET /api/v1/admin/compute/executions/{id}

身份：当前登录管理员。

输入：执行 UUID，无查询参数。

成功：200 返回一条执行及至多 1000 条按同 boot sequence 排序的真实阶段/占槽事件。无法确认释放时保留未知，只有实际记录可建立结束时间。同实例同次启动的实际事件缺口若可能改变此前记录的等待状态，该状态也标为未知。缺口和排队事件可以乱序到达。业务结果仍由计算任务接口管理。

错误：400 `QUERY_INVALID`，401 `ADMIN_UNAUTHORIZED`，403 `ORIGIN_DENIED`，404 `NOT_FOUND`，503 `COMPUTE_OPS_UNAVAILABLE`（未配置 Worker 实例或查询不可用）。

副作用：只读查询，无副作用。

## GET /api/v1/admin/compute/history

身份：当前登录管理员。

输入：可选 `instanceId`、`since`、`until`、`limit`。默认最近 1 小时与 720 点。起止使用 UTC ISO 8601 整秒或毫秒，时间窗最长 6 小时，单次最多 1000 点。

成功：200 返回范围内最新 N 点，按时间正序。单实例保留原始样本。汇总取各实例在该时刻之前 15 秒内的最新样本并求和，缺测区间与时钟差分别标记。

错误：400 `QUERY_INVALID`，401 `ADMIN_UNAUTHORIZED`，403 `ORIGIN_DENIED`，503 `COMPUTE_OPS_UNAVAILABLE`（未配置 Worker 实例或查询不可用）。

副作用：只读查询，无副作用。

## GET /api/v1/admin/compute/limits

身份：当前登录管理员。

输入：可选 `instanceId`、`limit`。默认 40，最多 100 条。

成功：200 返回最新调限审计，含操作管理员用户名（`requestedBy`）、前后值、revision、派发后的实际结果和已知确认时间。

错误：400 `QUERY_INVALID`，401 `ADMIN_UNAUTHORIZED`，403 `ORIGIN_DENIED`，503 `COMPUTE_OPS_UNAVAILABLE`（未配置 Worker 实例或查询不可用）。

副作用：只读查询，无副作用。

## PUT /api/v1/admin/compute/workers/{id}/limits

身份：当前登录管理员（读取最多 4096 字节、10 秒的 JSON 前完成单次管理员会话鉴权），`requestedBy` 记录当前管理员用户名 `admin.username`。

输入：实例 ID 与 JSON `{expectedRevision,total,encode,probe}`，四项均为非负安全整数，无查询参数。各项上限由此实例部署硬限约束；零表示暂停相应新准入。

请求媒体类型为 `application/json`，按大小写不敏感比较并允许携带类型参数。

成功：202 保存修订并等待 Worker 回执。只有匹配的应用结果表示已生效。离线也可保存已观测过实例的修订并保留待生效。

错误：400 `BODY_INVALID`/`QUERY_INVALID`/`WORKER_HARD_LIMIT_EXCEEDED`，401 `ADMIN_UNAUTHORIZED`，403 `ORIGIN_DENIED`/`ORIGIN_REQUIRED`，404 `NOT_FOUND`/`WORKER_NOT_FOUND`，409 `WORKER_REVISION_CONFLICT`/`WORKER_NOT_OBSERVED`，408 `BODY_TIMEOUT`，413 `BODY_TOO_LARGE`，415 `JSON_REQUIRED`，503 `COMPUTE_OPS_UNAVAILABLE`（未配置 Worker 实例或写入不可用）。

副作用：事务写入不可变审计（`requested_by` 为当前 `admin.username`）、desired 配置和控制 outbox，并立即唤醒控制派发。B 取得后持久化校验结果，降限让占槽任务继续完成；上调或暂停只改变该实例的新准入。

## GET /api/v1/admin/announcements

身份：当前管理员，沿用 `mio.admin_session`；普通用户 Cookie 和部署 Bearer 均不授权。配置见[公告配置](../notifications.md)。

输入：`page` 默认 1、范围 1–1000000，`pageSize` 默认 10、范围 1–100，均为十进制正整数，拒绝重复和额外参数。

成功：200 `{items,page,pageSize,hasMore}`。每项含 `id,title,body,status,enabled,popup,effectiveAt,publishedAt,createdAt,updatedAt,isRead`；管理列表 `isRead` 固定为 false，不读取用户回执。按发布时间及 ID 倒序，空发布时间草稿在后。

错误：未登录 401 `ADMIN_UNAUTHORIZED`；启用公告域前已登录请求返回 503 `NOTIFICATIONS_UNAVAILABLE`；其余沿用共同约定。

副作用：只读查询，包括草稿、停用及未来公告，不续期会话。

## GET /api/v1/admin/announcements/{id}

身份：当前管理员。

输入：UUID v4 公告 ID，无查询参数。

成功：200 `{announcement:{id,title,body,status,enabled,popup,effectiveAt,publishedAt,createdAt,updatedAt}}`。

错误：404 `ANNOUNCEMENT_NOT_FOUND`；其余沿用管理和公告共同约定。

副作用：只读，不记录用户已读。

## POST /api/v1/admin/announcements

身份：当前管理员，必须有允许列表精确匹配的 Origin。

输入：JSON `{title,body,enabled?,popup?,effectiveAt?}`，标题非空且最多 200 个 Unicode 字符，纯文本正文非空且最多 16000 个字符；`enabled` 默认 true，`popup` 默认 false。`effectiveAt` 为带时区的 ISO 时间或 null（立即生效）；无查询参数，拒绝额外键。正文上限 64 KiB。

成功：201 `{announcement}`，结构同详情；始终创建草稿，`publishedAt=null`。

错误：400 `ANNOUNCEMENT_INPUT_INVALID`；其余沿用共同约定。审计或数据库暂不可用返回 503。

副作用：先向现有 `mio_admin_audit_logs` 独立提交 `announcement.create` 操作意图，再创建公告草稿；真实管理员 ID、用户名和新公告 ID 被保留。审计失败阻止公告写入；公告库失败时保留尝试审计，其摘要不表示变更成功。公告和审计没有跨库事务。所有公告写入结束即使同实例元数据缓存失效，旧在途查询不能重新填回旧值；其他实例按 4 秒 TTL 收敛。

## PATCH /api/v1/admin/announcements/{id}

身份：当前管理员，必须有允许的精确 Origin。

输入：至少一个 `{title?,body?,enabled?,popup?,effectiveAt?}`，各字段约束同创建；不得直接设置 status、发布时间或身份，无查询参数。

成功：200 `{announcement}`。发布后编辑沿用原发布时间；`enabled=false` 使公告从用户查询中移除。

错误：400 `ANNOUNCEMENT_INPUT_INVALID`、404 `ANNOUNCEMENT_NOT_FOUND`；其余沿用共同约定。

副作用：按公告行锁串行编辑，保留 `announcement.update` 操作意图审计，缓存行为及跨库失败语义同创建。

## POST /api/v1/admin/announcements/{id}/publish

身份：当前管理员，必须有允许的精确 Origin。

输入：JSON `{}`，无查询参数。

成功：200 `{announcement}`；状态变为 published，首次发布生成发布时间。已发布时重复发布保留原发布时间；未来生效或停用公告仍不向用户可见。

错误：404 `ANNOUNCEMENT_NOT_FOUND`；其余沿用共同约定。

副作用：公告域行锁更新并记录 `announcement.publish` 操作意图；缓存与审计边界同创建。

## POST /api/v1/admin/announcements/{id}/unpublish

身份：当前管理员，必须有允许的精确 Origin。

输入：JSON `{}`，无查询参数。

成功：200 `{announcement}`；状态变回 draft，发布时间清空，用户不可见。再次发布取得新的发布时间。

错误：404 `ANNOUNCEMENT_NOT_FOUND`；其余沿用共同约定。

副作用：保留内容及已读记录，记录 `announcement.unpublish` 操作意图；缓存与审计边界同创建。

## DELETE /api/v1/admin/announcements/{id}

身份：当前管理员，包含 DELETE 在内必须有允许列表精确匹配的 Origin。

输入：UUID v4 公告 ID，无正文及查询参数；独立管理前端先完成删除确认。

成功：200 `{ok:true}`。

错误：404 `ANNOUNCEMENT_NOT_FOUND`；其余沿用共同约定。

副作用：删除公告及同域全部回执，保留管理员域 `announcement.delete` 操作意图审计，不能恢复公告；缓存与跨库失败边界同创建。不新增账号注销机制。

## GET /api/v1/admin/settings/creation-logs

身份：独立管理员 Cookie 会话；普通用户 Cookie、服务 Bearer 均无权限。来源及响应头沿管理域共同约定。

输入：无查询参数或正文。

成功：200 `{revision,retentionDays}`。首次设置前为 `{revision:0,retentionDays:null}`；已有配置从管理库回读，重启保留。

错误：401 `ADMIN_UNAUTHORIZED`；503 `ADMIN_UNAVAILABLE`；其余沿管理域共同约定。

副作用：只读配置并刷新进程内只读快照，不改写配置或操作审计。

## PATCH /api/v1/admin/settings/creation-logs

身份：独立管理员 Cookie，必须携带精确匹配允许列表的 Origin；读取正文前完成单次管理员会话鉴权。

输入：JSON 体严格为 `{expectedRevision,retentionDays}`；`expectedRevision` 为非负整数，`retentionDays` 为安全正整数，不接受 null、零、负数、小数或字符串。`/settings/global` 仍只接收 `{expectedRevision,auth}`。

成功：200 `{revision,retentionDays}`，版本递增。

错误：版本冲突为 409 `SETTINGS_CONFLICT`，非法输入为 400 `ADMIN_INPUT_INVALID`；503 `ADMIN_UNAVAILABLE`；其余沿管理域共同约定。

副作用：管理库一个事务内完成配置版本检查、更新及 `settings.creation-logs.update` 审计；审计包含操作者和前后天数／版本，审计失败回滚配置。保存实例立即更新进程内只读快照，其他实例每秒刷新、快照最长有效 5 秒；刷新失败并过期后，创作日志读取／清理失败关闭，不退回无限保留。用户热路径不查询管理库。设置缩短或首次保存时，管理端应先提示超期旧消息会被清理。更改仅影响创作消息和已读状态，作品、生成历史和公告沿各自规则。

## GET /api/v1/admin/settings/site-display

身份：既有超级管理员 Cookie，提供 Origin 时须精确匹配管理员允许列表。

输入：无查询参数。

成功：200 `{revision,banner,communityQr,updatedBy,updatedAt}`。两个展示项均为 `{imageUrl:string|null,isEnabled:boolean}`，包含已保存的未开启草稿。尚无设置行时，修订为 0，两个展示项均为 `{imageUrl:null,isEnabled:false}`，更新时间和操作者均为 null。

错误：参考本页共同约定和 400 `QUERY_INVALID`。

副作用：读取管理库设置，刷新本进程快照。初次读取默认值不插入设置行。

## PATCH /api/v1/admin/settings/site-display

身份：既有超级管理员 Cookie、精确允许的管理员 Origin；读取正文前完成单次会话鉴权。

输入：无查询参数。`application/json` 正文包含且仅包含 `{expectedRevision,banner,communityQr}`。预期修订为非负安全整数，两项均须包含且仅包含 `imageUrl` 和布尔值 `isEnabled`。URL 可为 null 或长度 1 至 2048 的公开 HTTPS URL。禁止空白、控制字符、用户名或密码、非 HTTPS 方案、本机名及非公网字面 IP。保留合法 CDN 路径和查询。仅非空有效 URL 可开启，用 `{imageUrl:null,isEnabled:false}` 清空一项。

成功：200 最新完整设置，含新修订、操作者和 UTC 更新时间。

错误：非法输入为 400 `ADMIN_INPUT_INVALID`，查询参数为 400 `QUERY_INVALID`，修订冲突为 409 `SETTINGS_CONFLICT`。其他错误沿本页共同约定。

副作用：管理库内一个事务完成修订检查、更新以及 `settings.site-display.update` 审计，审计目标为 `site_display`，审计前后态保存修订、更新时间、操作者、两项启停状态以及各自完整 URL 的 `imageUrlSha256`。空 URL 的指纹为 null。审计失败时设置回滚。事务提交后立即更新写实例快照。URL 按语法和字面地址校验，无 DNS 查询或图像抓取。复用 `mio_admin_global_settings`，已有环境用 `pnpm admin:migrate --apply` 显式幂等升级键约束，启动只读校验。

## GET /api/v1/site-display

身份：匿名可访问，忽略 Bearer 和会话。可无 Origin，提供时须精确匹配认证允许列表，允许来源返回相应 CORS 头。OPTIONS 仅允许配置的 Origin，返回 204 和 `GET, OPTIONS`。

输入：无查询参数。

成功：200 `{banner,communityQr}`。开启项含公开图片 URL 与 `isEnabled:true`，未开启项统一返回 `{imageUrl:null,isEnabled:false}`。

错误：有查询参数为 400 `QUERY_INVALID`，不允许的来源为 403 `ORIGIN_DENIED`，预检缺来源为 403 `ORIGIN_REQUIRED`，其他方法为 405 `METHOD_NOT_ALLOWED`，快照过期或不可用为 503 `SITE_DISPLAY_UNAVAILABLE`。

副作用：无会话检查及管理库查询。仅在管理功能启用时挂载。后台每秒刷新，最长快照有效期为五秒。查询取得的快照从查询开始计时，本机保存从事务提交后计时。刷新失败或旧版本晚到不延长旧快照有效期；关闭停止刷新并等待在途读取。响应带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 和 `X-Request-Id`。

## GET /api/v1/admin/settings/storage

身份：独立管理员 Cookie 会话；普通用户 Cookie、服务 Bearer 均不授权。来源及响应头沿管理域共同约定。

输入：无查询参数或正文。

成功：200 `{revision,quotaBytes,warningAvailableBytes}`。首次配置前为 `{revision:0,quotaBytes:5368709120,warningAvailableBytes:1073741824}`（5 GiB 配额、1 GiB 提醒阈值）；已有配置从管理库回读，重启保留。

错误：401 `ADMIN_UNAUTHORIZED`；503 `ADMIN_UNAVAILABLE`；其余沿管理域共同约定。

副作用：只读配置并刷新进程内只读快照，不写配置或审计。缺配置才使用默认值，已有但格式损坏的配置失败关闭，不自动覆盖。

## PATCH /api/v1/admin/settings/storage

身份：独立管理员 Cookie，必须携带精确匹配允许列表的 Origin；读取正文前完成单次管理员会话鉴权。

输入：JSON `{expectedRevision,quotaBytes?,warningAvailableBytes?}`，至少提交一个配置字段，拒绝额外字段及查询参数。`expectedRevision` 为 0–2147483647 的整数；字节值须为安全正整数，不接受 null、小数、字符串或超出安全整数的值。省略字段保留当前值，管理库事务内合并后必须满足 `0 < warningAvailableBytes < quotaBytes`。可同时调整两项。前端按 GiB 展示，服务端以字节保存；`/settings/global` 仍只接收认证配置。

成功：200，结构同 GET。生效值有变化时版本加一（首次变更为 1）；合并后与当前值相同则返回当前版本，不递增、不写配置或变更审计。首次保存与默认值相同也保留版本 0。旧版本即使提交相同值也返回 409。

错误：400 `ADMIN_INPUT_INVALID`；409 `SETTINGS_CONFLICT`；503 `ADMIN_UNAVAILABLE`；其余沿管理域共同约定。

副作用：复用 `mio_admin_global_settings` 的 `storage` 记录，在同一个管理库事务内按版本、行锁完成合并校验、配置写入和 `settings.storage.update` 审计（`target_id='storage'`，记录管理员 ID／用户名与前后值／版本）。首次写入竞争通过主键冲突返回 409；审计失败回滚配置。只修改全局策略，不逐账号更新。

服务内同步 `getStoragePolicy(): StorageSettings` 返回不可变快照，供用户用量热路径直接读取，单次读取不查询管理库。保存实例在事务成功完成后立即刷新，并从完成时刻重新计算最长 5 秒有效期，避免锁等待消耗刚保存配置的有效期。其他实例每秒后台刷新，查询取得的快照仍从查询开始时计时；慢查询和失败均不延长旧快照寿命，过期返回 503 `STORAGE_POLICY_UNAVAILABLE`。旧在途查询不能覆盖本机刚保存的新版本，卸载时停止轮询并等待在途刷新结束。此处短快照用于满足[个人中心 U6](../tasks/personal-center/prd.md#u6-存储用量与提醒)的同步读和跨实例收敛要求，不新增 Redis 缓存或通用配置框架。

配额只用于计量和提醒，实际用量可超过配额；此配置不拦截上传、生成、查看、下载或清理，不新增空间预留、限写或降级字段。

## GET /api/v1/admin/settings/material-auth

身份：独立管理员 Cookie 会话，沿用本域 Origin 与响应头规则。

输入：无查询参数或正文。

成功：200 `{enabled,publicBaseUrl,revision,source,available,updatedBy,updatedAt}`。`available` 表示该实例具备素材认证服务条件，不表示外部网络连通。管理库有记录时 `source=admin`，返回布尔开关、HTTPS origin 或 null、正整数修订号、操作者及 ISO 8601 UTC 更新时间。未保存过时修订号为 0、操作者和时间为 null。有合法部署值 `MIO_MATERIALS_PUBLIC_BASE_URL` 时 `source=environment` 且启用，否则 `source=unset`、关闭且地址为 null。

错误：多余查询参数 400 QUERY_INVALID，未登录 401 ADMIN_UNAUTHORIZED，持久配置损坏或读取失败 503 ADMIN_UNAVAILABLE。

副作用：读取当前配置，不请求填写的地址，不创建认证会话。

## PATCH /api/v1/admin/settings/material-auth

身份：独立管理员 Cookie 会话，写入要求精确匹配允许的 Origin。读取正文前鉴权。

输入：仅 JSON `{expectedRevision,enabled,publicBaseUrl}`。三项必填。修订号为非负整数，开关为布尔值。地址为由操作者控制的规范 HTTPS origin，可带非默认端口，须为多段域名，不接受 IP、本地域名、零端口、尾点、用户信息、路径（含末尾斜线）、查询或片段。关闭时可保留合法地址或设为 null。无查询参数。

成功：200，返回结构同读取接口，保存后修订号加一。保存成功表示配置已提交，需另行验证手机端的公网可达性。

错误：非法正文或地址 400 ADMIN_INPUT_INVALID，多余查询参数 400 QUERY_INVALID，未登录 401 ADMIN_UNAUTHORIZED，旧修订号或首次写竞争 409 SETTINGS_CONFLICT，素材服务未就绪时开启返回 409 MATERIAL_AUTH_UNAVAILABLE，存储或审计失败 503 ADMIN_UNAVAILABLE。

副作用：管理库同一事务写入 `mio_admin_global_settings` 的 `material_auth` 记录和 `settings.material_auth.update` 审计，含操作者与前后状态。共享管理库的实例在新建[真人认证会话](materials.md#post-apiv1materialsauth-sessions)时直接读取已提交值，显式关闭覆盖环境值，已有会话的回跳与核验不受影响。地址不授予登录 Origin 权限。升级时先执行管理域与素材域增量迁移。

## GET /api/v1/admin/settings/drama

身份：独立管理员 Cookie 会话，沿用管理域的 Origin 与响应头规则。

输入：无查询参数或正文。

成功：200 `{revision,subjectImageConcurrency,bounds:{min,max,default},updatedBy,updatedAt}`。首次设置前返回 `{"revision":0,"subjectImageConcurrency":4,"bounds":{"min":1,"max":16,"default":4},"updatedBy":null,"updatedAt":null}`。保存后返回正整数修订号、当前并发值、同一范围、操作者用户名及 ISO 8601 UTC 更新时间。

错误：多余查询参数返回 400 `QUERY_INVALID`，无管理员会话返回 401 `ADMIN_UNAUTHORIZED`，持久配置损坏或管理库不可用时返回 503 `ADMIN_UNAVAILABLE`。其余响应沿用管理域共同约定。

副作用：每次读取持久配置，缺行才返回缺省值。

## PATCH /api/v1/admin/settings/drama

身份：独立管理员 Cookie 会话，来源必须精确匹配允许列表。读取 JSON 正文前执行单次管理员会话鉴权。

输入：JSON 请求体严格为 `{expectedRevision,subjectImageConcurrency}`。修订号为非负安全整数，并发值为 1–16 的安全整数，两个字段均必填。请求无查询参数。

成功：200，结构同 GET。每次成功保存增加一个修订号，首次为 1。

错误：非法字段返回 400 `ADMIN_INPUT_INVALID`，多余查询参数返回 400 `QUERY_INVALID`，旧修订号或首次写入竞争返回 409 `SETTINGS_CONFLICT`。无管理员会话返回 401 `ADMIN_UNAUTHORIZED`，持久配置损坏或管理库不可用时返回 503 `ADMIN_UNAVAILABLE`。其余响应沿用管理域共同约定。

副作用：在管理库的同一个事务内更新 `mio_admin_global_settings` 的 `drama` 记录及 `settings.drama.update` 审计，`target_id='drama'`。审计记录操作者与前后状态，审计失败回滚配置。

A 启动时读取一次配置。本实例保存事务提交后立即更新调度内存值，其他实例及外部数据库变更通过约 10 秒一次的异步读取收敛。刷新失败时继续使用最近有效值，正在读取的旧快照不能覆盖本实例刚保存的新值。主体生图和模型编辑在单用户派发准入前同步读取内存，已派发任务继续观察和结算。

合并 main 后执行非破坏的 `pnpm admin:migrate --apply` 并重启 A，再通过 Wave 2B 管理后台实测保存与回读。

## GET /api/v1/admin/users/{userId}/example-candidates

身份：管理员 Cookie 会话。

输入：先通过 `GET /api/v1/admin/users?q=` 选人。查询参数 `kind=canvas|drama` 必填。可选 `q` 按项目名作不区分大小写的子串搜索，最长 100 字。可选 `limit` 为 1 到 100 的整数，默认 20。下一页原样传回上页的 `nextCursor` 作为 `cursor`。

成功：200 `{items:[{projectId,name,updatedAt,isCurrentSourceExample}],nextCursor}`，仅含该用户未归档项目，按更新时间和项目 ID 降序排列。尾页游标为 null。

错误：来源用户不存在或已注销时返回 404 `USER_NOT_FOUND`。

副作用：只读。

## GET /api/v1/admin/home-examples

身份：管理员 Cookie 会话。

输入：无查询参数。

成功：200 `{slots:{canvas,drama},activeJobs:{canvas,drama}}`。槽位为 null 或 `{slot,revision,title,coverUrl,sourceOwnerId,sourceOwnerName,sourceProjectId,updatedBy,updatedAt}`。已注销作者名称为 null。每个槽位仅返回排队或执行中的发布任务，结构同发布任务查询，空闲时为 null。

错误：沿用共同约定。

副作用：只读。任务执行期间原示例保持可用。

## PUT /api/v1/admin/home-examples/{slot}

身份：管理员 Cookie 会话和允许的 Origin。

输入：无查询参数。正文 `{userId,projectId,expectedRevision,title?}`。空槽传 0，已有配置传当前版本。可选标题去除首尾空白后为 1 到 100 字，省略时取冻结时的项目名。

成功：202 `{jobId,slot,status:"pending"}`。随后按任务 ID 查询结果。

错误：404 `USER_NOT_FOUND` 或 `PROJECT_NOT_FOUND`，已归档返回 409 `PROJECT_ARCHIVED`。版本冲突返回 409 `HOME_EXAMPLE_REVISION_CONFLICT`，同槽发布中返回 409 `HOME_EXAMPLE_PUBLISH_IN_PROGRESS`。

副作用：记录 `home_example.publish` 请求审计。后台在事务外复制文件到系统账号，每个任务最多同时复制 8 个对象。画布素材库输入和授权输入需有可复制的来源文件。封面只取图片或静态帧，取不到时为 null。失败保留原槽位。成功时在单事务中切换副本、递增版本并登记旧副本回收。作者随后归档、删除、改稿或注销均不影响冻结内容。

发布漫剧时，每集只复制一条已成功且完成时间非空的成片。先限定来源项目仍存在的分集和作者名下已就绪、有原件且未进入回收的视频，再按完成时间、渲染 ID 倒序取首条。原件随项目复制到系统账号。槽位 `drama_films` 记录冻结分集 ID、系统资产 ID 和 UTC 完成时间，旧副本退役时随项目释放 `film/<冻结分集 ID>` 持有。部署前执行 `pnpm assets:migrate --apply`。已有槽位默认为空数组，重新发布后才包含成片。

## GET /api/v1/admin/home-examples/jobs/{jobId}

身份：管理员 Cookie 会话。

输入：发布任务 ID，无查询参数。

成功：200 `{jobId,slot,status,errorCode}`。状态为 `pending`、`running`、`succeeded` 或 `failed`，失败时读取错误码，成功后重新读取槽位。

错误：任务不存在或属于领用任务时返回 404 `PROJECT_NOT_FOUND`。

副作用：只读。

## DELETE /api/v1/admin/home-examples/{slot}

身份：管理员 Cookie 会话和允许的 Origin。

输入：无查询参数。正文 `{expectedRevision}`。

成功：200 `{slot,cleared:true,revision}`。再次向空槽发布时传 0，成功后分配新版本，不会复用历史领用身份。

错误：空槽返回 404 `HOME_EXAMPLE_NOT_CONFIGURED`，并发错误同指定接口。

副作用：记录 `home_example.clear` 请求审计，清空槽位并登记回收。回收等待引用旧漫剧的领用任务结束，并保留其他用户已获授权的画布资产及持有记录。

## GET /api/v1/home-examples

身份：匿名可访问，来源规则同 `GET /api/v1/site-display`。

输入：无查询参数。

成功：200 `{canvas,drama}`。未配置的槽位为 null，已配置的卡片仅含 `{slot,revision,title,coverUrl}`，不公开来源身份或系统项目 ID。

错误：非法来源返回 403 `ORIGIN_DENIED`，读取不可用返回 503 `HOME_EXAMPLES_UNAVAILABLE`。

副作用：只读，不检查会话。

## GET /api/v1/home-examples/{slot}/preview

身份：匿名可访问，携带 Cookie 也不读取会话。

输入：仅接受 `canvas`、`drama` 两个槽位，不接受查询参数。允许的来源可用 `OPTIONS` 预检，返回 204 和 `Access-Control-Allow-Methods: GET, OPTIONS`。响应均带 `Cache-Control: no-store`。

成功：200 `{slot,revision,title,data,media}`。一次请求在同一可重复读的只读事务中读取当前发布版本及其系统冻结副本。源项目归档、删除或改稿不影响预览。

- `canvas` 的 `data` 为 `{defaultCanvasId,canvases:[{id,title,document,nodeStates}]}`。仅显示未归档画布，按 `COALESCE(sort_order,list_order)` 排序。默认取第一张的 ID，空列表取 null。
- `document` 为 `{schemaVersion:1,engine:"xyflow",engineVersion,viewport,records,businessBindings}`。布局记录保留公开 ID、类型、坐标、分组和尺寸、节点类型及没有选中结果时可见的直接输入 `assetId`。连线重映射端点，保留角色、顺序和启用状态。`nodeStates` 每项为 `{nodeId,currentResultId,outputs}`，只含未删除节点的当前选中批次。输出为 `{resultId,index,text}` 或 `{resultId,index,assetId,transcript?}`，保留原输出序号。沿用画布分享规则，选中结果不可见时 `currentResultId` 为 null，`outputs` 为空数组，不为该批次的其他输出签名。隐藏原始结果记录、认证素材和历史批次。
- 官方画布示例可在节点 `props` 中展示纯文本 `prompt`、友好名称 `modelName` 与 `params`。图片允许 `ratio,resolution,quality`，视频允许 `generationMode,ratio,resolution,duration`（数字 -1 表示自适应），音频允许 `voiceName,speed,pitch`。台词仍可取当前输出 `transcript`。缺值省略，不返回私有模型引用、音色引用或 HTML。
- 发布时从选中批次对应的执行读取展示词和参数，缺少展示词时按节点提示词和纯文本快照回退，名称按作者可用的模型与音色解析，优先录制时的音色名。元数据按冻结画布和原节点 ID 写入槽位 `canvas_display_meta`，不写入画布文档，不参与领用或普通分享。旧槽位可展示冻结文档已有提示词和视频模式，重新发布后取得完整参数。部署前执行 `pnpm assets:migrate --apply`。
- `drama` 的 `data` 为 `{script:{text},episodes,subjects,shots,films}`。没有剧本工作区时 `text` 为空串。分集按集号、ID 排序，返回 `{id,episodeNumber,title,summary,text}`。主体返回 `{id,kind,name,description,attributes,episodeIds,imageId}`，仅引用主图，展示属性剔除内部引用、提示词与凭据字段。
- `films` 按公开分集顺序返回 `{episodeId,mediaId,completedAt}` 数组。每集最多一条，`episodeId` 使用公开分集 ID，`mediaId` 指向 `media` 中的视频，`completedAt` 为 UTC ISO 8601 字符串。只读取当前槽位的冻结成片，忽略缺失或失效的条目，无成片时返回 `[]`。
- 仅显示当前故事板，按分集和镜头顺序返回 `{id,episodeId,order,shotNumber,description,framing,cameraMotion,angle,composition,lighting,ambientSound,durationSeconds,subjectIds,dialogues,imageId,videoId}`。`order` 取 `sort_order`。每句台词为 `{speaker,text,subjectId,audioId}`，无关联主体时 `subjectId` 为 null。仅引用最终图、最终视频和台词已冻结的配音。隐藏其他候选、主体参考素材、音色绑定、生成表单、提示词、提取数据、上传源文件、剪辑和内部任务。

实体使用预览内序号，例如 `canvas-1`、`ep-1`、`sub-1`、`shot-1`。画布内记录、连线和结果分别从 `item-1`、`edge-1`、`res-1` 编号。镜头中的主体提及同步改写为 `@[sub-1]` 等。展示文本中的 UUID 字面量、来源作者 ID 和系统账号标识替换为 `…`，含这些标识的属性名连同属性值一起省略。不公开作者、来源项目、冻结项目或业务表主键。

`media` 按引用去重，每项为 `{id,type,url,thumbnailUrl,posterUrl,expiresIn:600}`，类型为 `image`、`video` 或 `audio`。各处的 `assetId`、`imageId`、`videoId`、`audioId`、`mediaId` 与 `media[].id` 使用同一预览 UUID，符合 UUID v4 格式。同槽同版本重新请求可续签且引用稳定，版本变化时须整体替换。仅签名 URL 的对象路径可含冻结资产 UUID，客户端将 URL 作为整体使用。

仅为系统冻结副本中已就绪、有原件且未进入回收的媒体签名。图片可带缩略图，视频优先用静态海报，其次用静态缩略图，不用预览视频作封面。衍生图缺失时对应 URL 为 null。单项媒体不可用时保留节点、主体和镜头，省略失效画布引用或输出，漫剧媒体引用置 null。

错误：槽位非法或有查询参数返回 400 `QUERY_INVALID`。来源不允许返回 403 `ORIGIN_DENIED`，预检缺少 Origin 返回 403 `ORIGIN_REQUIRED`。未发布或已撤下返回 404 `HOME_EXAMPLE_NOT_CONFIGURED`，多余路径段返回 404 `NOT_FOUND`。其他方法返回 405 `METHOD_NOT_ALLOWED`。数据库或签名依赖不可用返回 503 `HOME_EXAMPLES_UNAVAILABLE`。

副作用：只读。预览不领用项目，也不新增资产授权。

## POST /api/v1/home-examples/{slot}/claim

身份：普通用户会话和允许的 Origin。

输入：无查询参数，可发送空正文或 JSON `{}`。

成功：画布同步领用，两类项目有相同版本可用副本时均直接复用，返回 200 `{status:"ready",slot,projectId,defaultCanvasId?,reused}`。漫剧新领返回 202 `{status:"pending",slot:"drama",jobId}`，并发请求共享进行中的任务。

错误：未配置时返回 404 `HOME_EXAMPLE_NOT_CONFIGURED`。

副作用：创建独立项目，归档或删除后可重新领用。画布按授权共享素材。漫剧复制素材和自定义画风，不复制或继承官方预览成片。官方音色匹配领用者自己的供应商记录，未匹配和私有音色清空可重新合成的绑定，保留已有的配音成品。

## GET /api/v1/home-examples/claims/{jobId}

身份：仅限发起领用的用户。

输入：领用任务 ID，无查询参数。

成功：200 `{jobId,slot,status,projectId,errorCode}`，状态同发布任务。成功后使用 `projectId` 打开副本。

错误：任务不存在、属于其他用户或属于发布任务均返回 404 `PROJECT_NOT_FOUND`。排队时如发生换版且进程重启，旧音色绑定无法恢复的任务会在 30 分钟后失败，用户可重新领用当前版本。

副作用：只读。
