# 认证底座

项目负责人已确认：Mio 自建邮箱/密码登录，允许自助注册，首期注册即可登录；邮箱验证后续接入。当前按个人项目使用设计，用户具有稳定 userId，团队和多租户不在本切片建设。

实现采用 Better Auth 1.7.18 与 PostgreSQL，驱动版本和数据库公共约束见 [PostgreSQL 使用契约](integrations/postgres.md)。复用库的密码派生、签名 cookie、会话过期和撤销，不自行设计密码学或 JWT。认证表由固定版本的库模型定义；升级须审阅迁移和公开接口并重跑真实 DB、DSH 与打包产物验证。

[用户万联配置](providers.md)通过装配注入的 `Authentication.identity` 消费同一可信身份，独立检查 owner；不复用认证池或 secret 加密供应商 Key，C 端认证表不增加管理员/团队角色。平台管理后台使用独立的管理员账号与会话表（复用 `better-auth/crypto` 的密码派生与校验能力），与普通用户会话完全隔离，见[管理后台 HTTP](apis/admin.md)。其迁移、凭据生命周期与外部目录请求按本域规范维护。

## 配置与迁移

配置只从服务端环境注入，不写入仓库、Profile 或前端构建。

常驻开发与人工测试通过[本地环境入口](local-environments.md)分别读取私有 `.env` / `.env.test`，选择各自数据库、Redis 和稳定 secret。`pnpm migrate:dev --apply` / `pnpm migrate:test --apply` 执行对应认证迁移；`pnpm start:dev` / `pnpm start:test` 启动独立 Profile。原始迁移命令仍读取进程环境，不隐式加载文件。

| 变量                                                                                                                                                                                                                                                                                    | 要求                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MIO_AUTH_BASE_URL`                                                                                                                                                                                                                                                                     | 固定对外 origin，如 `https://mio.example.com`，不含路径或末尾 `/`；HTTPS，回环主机可用 HTTP 开发                                                                                                                                                          |
| `MIO_AUTH_SECRET`                                                                                                                                                                                                                                                                       | 至少 32 字符的随机秘密，重启时保持；轮换会使旧签名 cookie 失效                                                                                                                                                                                            |
| `MIO_AUTH_DATABASE_URL`                                                                                                                                                                                                                                                                 | 专用 PostgreSQL 数据库连接，凭据只在服务端持有                                                                                                                                                                                                            |
| `MIO_AUTH_ALLOWED_ORIGINS`                                                                                                                                                                                                                                                              | 额外精确 origin 的 JSON 数组，默认 `[]`；BASE_URL 自身自动包含，禁止通配符                                                                                                                                                                                |
| `MIO_AUTH_RATE_LIMIT_BACKEND`                                                                                                                                                                                                                                                           | `database`（缺省）或显式 `redis`；Redis 资源配置见[公共契约](integrations/redis.md)                                                                                                                                                                       |
| `MIO_AUTH_EMAIL_PASSWORD_ENABLED`                                                                                                                                                                                                                                                       | 默认 `true`，作为启动与无管理后台时的默认开关；启用管理后台后可由[全局配置](apis/admin.md#patch-apiv1adminsettingsglobal)在线热覆盖且无需重启，关闭时仅影响邮箱入口，不影响短信与微信                                                                     |
| `MIO_AUTH_SMS_ENABLED`                                                                                                                                                                                                                                                                  | 默认 `false`；设为 `true` 时须完整配置腾讯短信，见[短信契约](integrations/tencent-sms.md)                                                                                                                                                                 |
| `MIO_TENCENT_SMS_SECRET_ID`、`MIO_TENCENT_SMS_SECRET_KEY`、`MIO_TENCENT_SMS_APP_ID`、`MIO_TENCENT_SMS_SIGN_NAME`、`MIO_TENCENT_SMS_TEMPLATE_ID`、`MIO_TENCENT_SMS_REGION`                                                                                                               | 启用短信时全部必填；模板须接受验证码和有效分钟数两个参数                                                                                                                                                                                                  |
| `MIO_AUTH_SMS_PHONE_HOUR_LIMIT`、`MIO_AUTH_SMS_PHONE_DAY_LIMIT`、`MIO_AUTH_SMS_IP_HOUR_LIMIT`、`MIO_AUTH_SMS_IP_DAY_LIMIT`、`MIO_AUTH_SMS_GLOBAL_DAY_LIMIT`                                                                                                                             | 可选正整数，只允许收紧默认额度，依次最多 5、10、20、100、1000                                                                                                                                                                                             |
| `MIO_AUTH_SMS_ACCOUNT_OPS_DAY_LIMIT`                                                                                                                                                                                                                                                    | 可选正整数，只允许收紧账号操作桶的默认滚动 24 小时 300 次；不改变日常登录／注册全局额度                                                                                                                                                                   |
| `MIO_AUTH_WECHAT_ENABLED`、`MIO_AUTH_WECHAT_APP_ID`、`MIO_AUTH_WECHAT_APP_SECRET`                                                                                                                                                                                                       | 默认关闭；启用时须完整配置网站应用凭据与实际回调域，见[微信契约](integrations/wechat.md)                                                                                                                                                                  |
| `MIO_ONELINK_SSO_AUTHORIZE_URL`、`MIO_ONELINK_SSO_REGISTER_URL`、`MIO_ONELINK_SSO_CALLBACK_URL`、`MIO_ONELINK_SSO_FRONTEND_ORIGIN`（及可选 `INTROSPECT_URL` / `VERIFIER_MODE` / `LOGIN_MODE` / `AUTH_SCOPES` / `PHONE_AUTO_ACCOUNT` / `TOKEN_MODE_ENABLED` / `ALLOWED_RETURN_ORIGINS`） | 可选服务端配置组，默认未配置；四项必需 URL 齐备才装载，`introspect` 模式另需验真地址。前端用 32 字节 `VITE_DECRYPTION_KEY` 加密授权 payload，服务端不再要求 `ENC_KEY`。运行期仍受管理端热开关门控，见[万联 OneLink SSO 契约](integrations/onelink-sso.md) |

三个必要配置均未提供时保持原无 DB 的 foundation Profile；提供任一却不完整会拒绝装载，不能静默降级。此兼容边界用于既有基础插件和开发环境；启用认证须配置完整并先迁移。

```sh
pnpm migrate:dev
pnpm migrate:dev --apply
pnpm build
pnpm start:dev
```

第一条只输出迁移计划，第二条才执行。发现库无法自动修复的结构问题（例如额外必填列）时，两种模式均报错，须先审阅并修复目标结构。迁移和运行时复用 `src/auth/config.ts`，普通插件启动只检查结构和连接，不自动建表。目标库需单独备份；升级时的删除、改名、回填应单独审阅，不能假定自动回滚。通用 guard 不连接或修改业务库。

认证配置通过 [AuthPostgresDialect](../src/auth/database.ts) 的公开 `createIntrospector` 扩展提供元数据，直接依赖固定的 Kysely 0.29.8。启动 `getMigrations`、显式迁移和首次运行时 adapter 结构校验共用该入口。表、列和 schema 在 SQL 内限定为连接 `current_schemas(false)` 的有效 search_path，并保留系统 schema 排除；迁移仍以第一个目标 schema 为准，运行时可沿有效路径找到后续 schema 的实际表。序列与列按 OID 依赖关系关联，覆盖 serial／identity，不对无关 schema 执行按名称解析的权限或序列函数，避免其他隔离 schema 并发删除引起探测失败。

探测返回真实列顺序、类型、nullable、default、注释和序列归属，并保留内部迁移表选项、Better Auth 表／列差异、额外无默认必填列检查及启动／迁移的必需索引检查。运行时结构检查不代表持续索引巡检。配置显式保留 `transaction:true`；注册事务、认证池所有者及关闭责任不变，不自动修改目标结构。

认证基础 schema 包括可空且唯一的手机号与 `displayId`、账号禁用列 `disabled`（默认 `false`）与 `disabledAt`、头像资产引用 `avatarAssetId`、验证码挑战、短信预算键表及账号复合唯一索引。运行与显式迁移都检查基础结构；短信事件表的迁移和启用条件见[发送预算切换与回退](#发送预算切换与回退)。账号表的 `(providerId, accountId)` 唯一约束防止同一凭据跨用户归属，`(userId, providerId)` 唯一约束确保一个用户至多有一个微信身份或一个万联身份；后一约束也适用于当前的 `credential` 账号。若既有账号违反任一约束，迁移失败并保留冲突供人工处理，不能静默合并或删除。未来支持同一 provider 的多个账号前须重新评估该约束。旧用户及会话保留，启动不自动应用变更；对已有用户表执行 `auth:migrate --apply` 时，`disabled` 按列默认值回填为 `false`，`displayId` 与 `avatarAssetId` 保持可空兼容。`account.wechatNickname` 也是可空字段，通过同一显式迁移添加，旧账号不回填；只有已核验的微信登录或绑定回调才刷新微信展示名，不覆盖用户自行编辑的 `name`。启用供应商但配置不全会拒绝装载；未启用或关闭配置开关时相应入口返回不可用，不影响其余已启用入口。

新注册用户（邮箱、手机、微信或万联）在创建事务内自动分配唯一 `displayId`（`miioo_` 加 6 位数字），并把 `isNewUser` 设为真。客户端注册输入不可伪造 `displayId`、`avatarAssetId`、`disabled`、`disabledAt` 或 `isNewUser`。登录已有账号不改写该标记。`auth:migrate --apply` 在 Better Auth 加入可空列之后，把已有空值写成 `false`，再把列改为 `NOT NULL DEFAULT true`；因此存量账号保持假，之后省略该列的插入为真。同一迁移安装 `mio_user_trial_claims`、`mio_user_trial_idempotency` 和 `mio_user_trial_flag_events`。三张表与标记列都在认证库，领取确认和标记变更各自在一个短事务内提交。幂等行和事件不保存完整手机号或供应商 Key。启动只读检查列的非空、默认值真以及三张表存在，不在启动时建表或回填。通过事务性服务方法 `Authentication.setUserDisabled(userId, disabled)` 禁用账号时，在同一 PostgreSQL 事务内写入禁用状态并删除该用户全部活动会话；禁用账号无法通过邮箱、短信验证码、微信 OAuth、微信 QR 或万联 OneLink 签发新会话，若存在并发或遗留会话行，`/api/v1/me`、`/api/v1/me/profile`、`Authentication.identity`、`/api/auth/get-session` 及受会话保护的认证入口均将其视为无效并清理会话。重新启用后恢复登录能力，不恢复已撤销会话。

用户资料通过 `GET /api/v1/me/profile` 与 `PATCH /api/v1/me/profile` 读写，仅允许修改昵称（`name`）与头像资产（`avatarAssetId`）；非空 `avatarAssetId` 须经装配注入的资产核验回调确认属于本人、状态 `ready` 且 MIME 为 `image/jpeg`、`image/png` 或 `image/webp`，核验另检查实际 HEAD 大小（1 字节至资产域上限 1 GiB；GIF 转换另限 20 MiB）与 Content-Type，不依赖通用下载签名。不在认证表持久化签名 URL。默认资料回执保持兼容；`?view=display` 返回脱敏手机号、旧账号 `displayId` 回落和短期内联头像 URL，资产读取或签名故障仅将该 URL 降级为 `null`。新的非空头像绑定仍强核验并在媒体不可用时返回 503。GIF 首帧转换入口、边界与回执见[认证 HTTP 契约](apis/auth.md#post-apiv1meprofileavatarnormalize)。`src/auth` 不直接导入 `src/assets`；装配入口注入核验、签名和转换三个窄回调。

微信 QR polling 使用同一认证库中的 `mioWechatQR` 模型，包含不透明 ID、唯一且可空的 OAuth state 摘要、QR Cookie 摘要、带索引的状态与过期时间，以及可空的确认用户、确认时间和失败原因码。模型通过 `authOptions` 的插件 schema 进入现有显式迁移与启动检查；即使微信关闭，升级后也须先显式迁移 QR 结构才能启用认证。QR 表不保存 state、Cookie、Session secret 或供应商 token 明文；Better Auth 自身的数据库 OAuth state 仍沿用原策略，不受这条 QR 表存储规则替代。

U2 另以 `mioWechatPending` 保存未绑定微信的短期候选、浏览器 Cookie 摘要、候选令牌及期限，并给 `mioWechatQR` 增加可空候选关联，保留既有 QR 与用户／会话行。模型和约束通过显式 `auth:migrate` 预览／`--apply` 幂等增量安装；启动仅做只读结构检查，供应商关闭也不隐式跳过所需结构。SMS 预算仍复用原两表，本次不做预算数据迁移。解绑后的旧回调失效使用有期限的瞬态记录，不写永久解绑历史或阻止后续显式建号。

万联 OneLink 授权流程使用同一认证库中的 `mioOneLinkPending` 模型，记录唯一 `tokenDigest`（待处理 Cookie 的 SHA-256 摘要）、用途 `intent`（`login` / `bind`）、带索引的 `status`（`started` / `candidate_ready` / `completed` / `rejected` / `cancelled`）与 `expiresAt`、可选发起身份（`initiatorUserId` / `initiatorSessionId`）、暂存候选信息（`candidateSub` / `candidateClientId` / `candidateToken`）、受限回跳路径 `returnPath` 以及 `createdAt` / `updatedAt`。`oneLinkPlugin` 无条件注册在 `authOptions().plugins` 中，因此无论是否配置 `MIO_ONELINK_SSO_*` 环境变量，`auth:migrate` 与启动 `getMigrations` 均始终检查并保持 `mioOneLinkPending` 结构同步。该表绝不保存待处理 Cookie 原文、上游 `access_token`、`refresh_token` 或 AES 密钥。

认证与 `MIO_API_TOKEN` 分离，后者仍只保护 foundation 能力查询，不能作为 userId。认证启用失败时插件不注册 readyz 或业务路由；成功后 readyz 只表明本次装载就绪，不持续查询数据库健康。

## HTTP 入口

现行接口的身份、输入输出、错误和副作用在[认证 HTTP 契约](apis/auth.md)唯一维护；Foundation 服务凭据接口另见[Foundation 域](apis/foundation.md)。本章节保留旧导航，配置和迁移仍由本页维护。

## 限流存储与恢复

默认保留 PostgreSQL 限流；仅设置 Redis URL 不启用。显式 `redis` 必须有完整认证配置和有效 Redis URL/命名空间，否则拒绝装载。连接、固定版本、时限、权限及资源隔离沿 [Redis 公共契约](integrations/redis.md)；插件创建资源并将公开 `customStorage.consume` 注入认证。启动执行独占探测键的真实消费、TTL 检查和删除，成功才装载认证入口。

Better Auth 继续选择规则和 IP/路径键；[认证消费者](../src/auth/rate-limit.ts)把原键 SHA-256 后存为 `mio:<namespace>:auth:rate-limit:v1:<digest>`。摘要只用于固定长度，不是 IP 匿名化或授权。状态仅含计数和最近放行的毫秒时间，不存密码、cookie 或会话 token。Redis TIME 统一逻辑时间；单键 Lua 原子检查/计数/PX 过期。放行推动最近时间与 TTL，拒绝不改计数、不续 TTL，超过窗口重新从 1 开始；坏值、无过期或时钟倒退不清零放行。规则和原始 429 见[HTTP 契约](apis/auth.md)。

账号、凭据、会话和撤销仍以原 PostgreSQL 为准，不配置全局 secondaryStorage，`/me` 不经过 Redis 消费也不续期。`authOptions` 的 database 限流模型保持不变；运行时才注入 consume，显式迁移不读取 Redis 配置、不连接 Redis、不删旧表。

消费失败转发为脱敏 503。仅能证明未发出的队列满、服务明确在脚本执行前拒写的 OOM 可只拒绝当前请求；恢复容量后仍按原计数继续。断连、总期限到期、脚本/数据异常等未知状态停止后续消费并销毁连接，无 DB 回退、自动重连、重放或 PING 自愈。已装载进程且 DB 正常时 `/me` 继续可用；登录、续期、退出、改密、撤销等受限入口都可能 503。

切换、回退或故障恢复由操作者停止整个 Mio Profile，确认旧进程、PG 语句和 Redis 消费已排清；排清预算 30 秒，从最后不再可能消费时刻用单调时间等待 65 秒（当前最大窗口 60 秒加 5 秒余量）。预检固定版本、资源策略、凭据、原表、secret、应用/Redis 时钟偏差不超过 2 秒，前置失败保持暂停。计划维护预算 5 分钟，超预算报告并选择继续暂停或安全回退，不能为守时限略过等待。

依赖初始化成功即恢复入口，随后核对原账号/cookie、已撤销会话、额度与存储，异常再次暂停。维护期间认证、`/me`、Foundation 均可能不可达，没有独立维护响应或现场验证后才放流的门控。正常计划重载仅在 Redis 未丢失且旧客户端已排清时复用计数；Redis 重启/清空、未知原因重启都按故障恢复等待，禁止外部进程管理器立即重启绕过。详细切片安排与验收见[PRD §6](tasks/auth-rate-limit-redis/prd.md#6-迁移回退与故障恢复)，真实环境部署须另有明确目标与授权。

### 手机验证码与发送预算

大陆手机号统一为 `+86` 和 11 位号码；随机六位验证码有效 5 分钟，最多错误 3 次。登录（`login`）、首次绑号（`bind`）、换绑（`phone_rebind`）、微信与万联绑定已有手机号账号（`wechat_existing`、`onelink_existing`）以及账号注销（`account_deletion`）按用途隔离，复用既有 `mioPhoneChallenge`。首次绑号和换绑挑战绑定发起的 `userId`、`sessionId` 与规范化手机号；换绑还核对发起时的原已验证号码。第三方绑定已有账号的挑战绑定本次待处理候选、候选令牌摘要与目标手机号。验证码只保存含用途和操作上下文的 HMAC，不同会话、候选或用途不可交叉消费。

`/phone-binding/*` 继续只负责空号账号的首次绑号。已有验证号通过 `/phone-rebind/*` 换绑：发送前拒绝当前号与已占用号，最终在短事务内重新核对账号、创建不足 10 分钟的原有效会话、原号码及新号唯一性并一次性消费挑战。成功后原 `userId`、当前设备及其他设备原本有效的 Mio 会话均保留；旧号不再登录原账号。未绑定手机的账号不能借换绑入口首次绑号。

短信验证运行时受管理后台「全局配置」`smsMode`（`live` / `bypass` / `disabled`，默认 `live`）热控制。`live` 调用腾讯短信并预约持久预算；`disabled` 拒绝所有短信发码和短信验码路径，不调用供应商。第三方 `link_existing` 的近期目标会话路径不依赖短信，可在目标无手机号或短信停用时继续使用。

`bypass` 使用管理员配置的合法 6 位固定测试码，以恒定时间比较，不调用供应商或占用持久预算，仍执行输入、身份、账号状态与路由限流检查。普通登录和首次绑号沿用各自现行测试码契约；换绑及第三方绑定已有账号必须先调用本操作的 `send-otp` 建立挑战，再核对原会话或待处理候选归属并单次消费，固定码不能绕过挑战、期限或跨操作保护。该模式仅限受控开发／测试环境，不能用作真实短信送达证据。

短信预算独立于挑战和请求限流，复用 `mioSmsBudget` 与 `mioSmsBudgetEvent`，本次不迁移预算结构。同一手机号在各用途之间共享 60 秒冷却、滚动 1 小时 5 次及 24 小时 10 次；IP 共享 20/100 次。日常登录／注册保留原全局 24 小时 1000 次额度；`phone_rebind`、`wechat_existing`、`onelink_existing` 与 `account_deletion` 使用独立 `global:account_ops` 桶，默认 24 小时 300 次，配置只允许收紧。账号操作不扣减日常登录／注册全局额度，但仍受共享手机号和 IP 限制。使用直接连接地址及相同的 IP 规范化，代理后共享代理地址额度；号码和 IP 键的 SHA-256 仅用于固定长度，不代表匿名化。正常重启、验证码消费、认证 secret 轮换及 Redis 恢复不会清除预算；数据库恢复到旧快照可能丢失近期预约，须按最长窗口排清后恢复发送。

发送前按全局、IP、手机的固定顺序取得预算键行锁，再以数据库毫秒时间检查窗口。每个预算键追加一条带毫秒时间的事件，与 pending 挑战同事务提交；只有供应商明确受理才激活匹配的挑战。失败和未知不返额度，不自动重发。若供应商已受理、数据库激活提交结果未知，客户端会收到失败，但挑战可能已生效，不能据此推断短信未发出。后续成功预约清理触达键中已过期的事件，并分批清理过期挑战和长期未更新的预算键；删除预算键会一并删除对应的过期事件。正确码由数据库锁和条件删除保证单次消费；绑定同时检查原会话并更新用户。登录的用户／会话创建在消费之后，若后续失败，该码不会恢复，用户需重新发码；不能宣称包括认证库调用的全过程原子。手机号自注册用户获得 `phone-…@auth.mio.invalid` 占位邮箱，该域不允许邮箱密码注册认领，不等于已验证联系邮箱。

#### 发送预算切换与回退

旧版把毫秒时间数组保存在 `mioSmsBudget.events`。新版用 `mioSmsBudget` 保持原预算键和行锁，`mioSmsBudgetEvent` 用预算键与时间的非唯一联合索引查询滚动窗口，同毫秒的每笔预约各占一条记录。新发送要求已完成事件迁移。停用 SMS 时，具备完整基础认证结构的旧预算库可继续邮箱和微信认证；启动只读检查，发现半迁结构时拒绝装载。运行时将键表与事件表绑定到同一预算 schema，显式迁移限定于认证迁移目标 schema；回退后仍运行的新实例会拒绝发送，即使 search_path 的后续 schema 也有事件表。

切换与回退前先备份目标认证库、暂停所有短信发送入口并排空在途发送及供应商调用，确认所选环境与数据库，再执行对应显式命令。两种预览都只读，正向预览还核对旧数组的事件格式。

```sh
pnpm auth:migrate
pnpm auth:migrate --apply
pnpm auth:migrate --rollback-sms-budget
pnpm auth:migrate --rollback-sms-budget --apply
```

本地环境对应 `pnpm migrate:dev [auth]` 或 `pnpm migrate:test [auth]`，参数按上例透传。打包环境使用随包构建的 `node dist/tools/scripts/service/migrate-auth.js`，使用同一参数与进程环境。空库先由 Better Auth 显式创建基础认证结构，再安装事件表。

- 正向在锁住原预算键表的同一个 PostgreSQL 事务内校验旧数组、复制当时滚动 24 小时内的每笔记录，再清空旧数组并加数据库约束。约束会在供应商调用之前拒绝仍运行的旧发送写入。应用启动成功后恢复新版短信发送。
- 回退锁住同一预算键表，按键与时间顺序重建当前 24 小时窗口的旧数组，包含切换后新增的预算，再移除事件表和旧写入约束。完成后恢复旧版并验证启动，再开放短信发送。仍在运行的新版会在写预算时拒绝发送。用户、会话和挑战仍使用原表。
- 任一事件迁移或回退失败会撤销本次事件布局和数据修改，可以保留暂停状态并重试。两种切换均可重复运行；旧数据格式不合法或事件表、索引、外键、写入约束不完整时显式失败，供人工核对后恢复。

### 微信登录与绑定

微信可独立登录，手机号可选。当前已绑定身份沿原归属登录；当前未绑定身份（从未绑定与已解绑一致）在回调建号前进入 `mioWechatPending` 的 `candidate_ready`，不自动创建用户或签发会话。浏览器显式选择 `create`，或以已有账号的验证号短信／同一登录流程取得的近期目标会话执行 `link_existing`，最终复核候选期限、浏览器归属、账号有效及身份唯一性后完成。微信授权只证明持有该微信身份，不证明目标 Mio 账号或邮箱所有权。占位邮箱仍为 `emailVerified=false`，不按同邮箱合并账号。

个人中心从创建不足 10 分钟的原会话调用 `link-social` 发起微信绑定，回调沿用原身份核验、用户锁和最终禁用检查。解绑只删除当前关联及微信昵称，不保留永久解绑墓碑；解绑前发起的旧回调必须失效，之后的新授权仍可显式创建新账号或绑定已有账号。身份键、供应商调用及 AppID 变更前置条件见[微信契约](integrations/wechat.md)。

匿名 QR 与普通 `sign-in/social` 共用未绑定候选及显式确认。电脑主页面保持打开，由同源内嵌微信官方 `WxLogin({ self_redirect: true })`（iframe）或同一浏览器授权窗口完成 callback；已绑定身份取得会话后轮询确认，未绑定身份轮询返回 `pending_confirm`，凭本次 QR 与候选 Cookie 归属进入确认流程，不要求先有 Mio 会话。候选 Cookie 为 `Path=/api/auth`、HttpOnly、SameSite=Lax，HTTPS 带 Secure。授权 URL 仍须由微信官方页面或 `WxLogin` 渲染，不是二维码图片 URL；不提供无同浏览器 Cookie 的跨设备凭据交接。QR 有效 5 分钟，QR Cookie 保留 15 分钟，创建时最多清理 100 条已过期至少 10 分钟的记录；清理后旧 ID 为未知。

跨站 `WxLogin` iframe 省略 Lax state Cookie 时，认证适配器保留原单跳同源 HTML 桥接和 `mio_bridge` 防循环。第二跳仍须通过签名 state Cookie、数据库单次保留和 QR 期限检查；旧登录 Cookie 不能把失败回调变成成功。`pending_confirm` 只表示存在待确认候选；`confirmed` 则要求本次流程已签发的有效会话归属正确，并在行锁内原子转为 `consumed`。poll 不创建、续期或发放会话，也不扩大 `Authentication.identity` 的通用含义。HTTP 状态和 Cookie 细节见[认证 HTTP 契约](apis/auth.md#post-apiauthwechatqr-session)。

### 万联 OneLink 登录、直达回调与账号归属

万联 OneLink 第三方登录默认关闭，受服务端四项必需 URL 配置就绪度与管理端按环境运行期热开关双重门控；未配置或热开关关闭时，`POST /api/auth/onelink/start`、`GET /api/auth/callback/onelink` 与 `POST /api/auth/onelink/complete` 返回 `503 ONELINK_UNAVAILABLE`。v1 的 `/api/auth/onelink/pending`、`/api/auth/onelink/cancel` 与 `/api/auth/onelink/existing/send-otp` 已退役；短信验证码复用 `/api/auth/phone-number/send-otp` 的登录挑战。

发起授权时创建 10 分钟有效的 `mioOnelinkSsoFlow` 记录（创建时最多清理 100 条已过期至少 10 分钟的旧记录），并下发 `Path=/api/auth/callback/onelink`、`Max-Age` 与流程一致的 HttpOnly/SameSite=Lax state Cookie（HTTPS 名称带 `__Secure-` 前缀）。响应为 `{authorizeUrl,payload}`，`payload` 精确包含 `clientType="web"`、`clientName`、`name`、`url`（前端 origin）、`callback`（含本次 state 的后端回调地址）、毫秒 `timestamp` 与 `state`；`loginMode="direct"` 时另带 `loginMode` 与 `authScopes`，`legacy` 时整个字段缺席。前端用 32 字节 `VITE_DECRYPTION_KEY` 对 payload 做 AES-256-GCM，生成 `iv:authTag:ciphertext` 的 `enc` 后跳转万联；服务端不保存该前端密钥。

`GET /api/auth/callback/onelink` 由浏览器直达后端，不经过前端页面。Cookie 模式比较 query `state` 与 state Cookie：冲突、只有 query 没有 Cookie、两者都缺失且无令牌分别收敛为 `state_mismatch`、`state_mismatch`、`state_missing`；无 state 且带 `access_token` 的万联主动跳转按 provider-initiated 登录处理。流程按 `pending → verifying → verified / failed / rejected / expired → consumed` 单次转换：非 `pending` 为 `state_replayed`，过期、用户拒绝、无令牌、`openId+secret` 跨客户端、验真不可用／失败、issuer 或 clientId 不匹配分别收敛为固定 `status`。成功时写 issuer、clientId、subject、手机号（消费时清空）、脱敏手机号、昵称、头像与 `identity_trust`，Cookie 模式下发 `Path=/api/auth/onelink` 的完成 Cookie 并 `303` 到 `/onelink/callback?status=continue`；token 模式不下发完成 Cookie，`303` 到调用方登记的 `returnOrigin` 并附 `flow`。所有回调响应带 `Cache-Control: no-store` 与 `Referrer-Policy: no-referrer`，落点不含令牌、`sub` 或手机号。**GET 回调绝不写入永久 `user`、`mioOnelinkIdentity` 或手机号归属**。

验真模式由 `MIO_ONELINK_SSO_VERIFIER_MODE` 选择：`strict`（默认）在缺合同前拒绝；`introspect` 向 `MIO_ONELINK_SSO_INTROSPECT_URL` 发送 `{token,clientType}`，依次尝试 `miioo`、`router`、`web`，仅 `data.active === true` 放行并从 `userDetails`／`tokenDetails`／claims 提取身份；`local_unverified` 只解码 JWT payload，不验签、不校验过期，生产环境且未开 bootstrap 时拒绝。`local_unverified` 的手机号自动合并另需 `MIO_ONELINK_SSO_ALLOW_UNVERIFIED_PHONE_AUTO_ACCOUNT=true`，provider-initiated 登录另需 `MIO_ONELINK_SSO_ALLOW_UNVERIFIED_PROVIDER_LOGIN=true`。上游 `access_token` 与 `refresh_token` 只在回调／完成当次内存使用，不落普通日志或重定向 URL；本期不保存上游会话令牌，也不实现远程退出。

`POST /api/auth/onelink/complete` 使用完成 Cookie（Cookie 模式）或 `flow` + 同一调用方凭证（token 模式）。已完成身份直接登录；手机号自动合并开启且有已验证手机号时，同号活跃账号写身份并返回 `account_action="merged"`，无账号则建号并返回 `created`，身份账号缺号补写返回 `bound_phone`，号码属于其他账号则 `merge_blocked` 不搬移；拿不到手机号时返回 `409 ONELINK_ACCOUNT_CHOICE_REQUIRED`，由用户选择 `create` 或 `link_existing`。`link_existing` 只查找已存在、已验证、未禁用的手机号账号，验证码来自登录挑战并单次消费，绝不建号；`bind` 只允许写到发起时的原账号，切换账号返回 `403 ONELINK_BIND_SESSION_CHANGED`。身份唯一键为 `(issuer, client_id, subject)` 的摘要，且一个用户至多一个万联身份；并发、重放、禁用、迟到回调均不能覆盖原归属。

`GET /api/v1/me/profile` 与 `PATCH /api/v1/me/profile` 返回只读布尔字段 `onelinkBound`，实时反映 `mioOnelinkIdentity` 是否存在当前用户记录；会话 Cookie 语义不变。本期完成响应只返回 `{status,phone_bound,account_action}` 或 `{status:"bound"}` 并设置 Better Auth 会话 Cookie，不返回 1.5.1 的 Mio JWT；外部客户端按 Cookie 消费，差异记录在所属 PRD 与认证 HTTP 契约。

### 登录方式解绑与会话

`DELETE /api/v1/me/wechat` 与 `DELETE /api/v1/me/onelink` 从当前 C 端会话取本人身份，执行精确 Origin 校验，并在同一用户锁下串行检查和移除关联。允许移除前必须还剩至少一种实际可用方法：已验证手机号且短信登录可用、可登录邮箱已设置真实密码且邮箱登录开启，或另一已绑定且当前启用的服务商。仅有手机号字段、占位邮箱、空密码或停用服务商不计入可用方式；并发解绑不能分别通过检查后清空全部方式。

成功删除登录关联，微信同时删除 `account.wechatNickname`，不撤销当前或其他设备的有效会话，不修改万联独立供应商凭据。只保存当前归属，不建立永久解绑墓碑；解绑前发起的旧授权回调失效，之后的新授权仍可正常显式创建或绑定。自然过期、已退出、已撤销和禁用账号的会话继续无效。

## 永久注销与清理

U3 HTTP 行为见[专用验证码](apis/auth.md#post-apiauthaccount-deletionsend-otp)和[注销提交](apis/auth.md#delete-apiv1me)。`deletedAt` 是独立于管理员暂时停用的永久终态，注销事务始终锁定原 user 行。会话插入、U2 最终绑定及 OAuth 最终关联遵循同一行锁并复核有效状态；数据库拒绝永久用户重新解禁或插入新会话。微信旧占位邮箱释放为随机、不可登录的技术值，不复用原外部身份。Cookie 继续 HttpOnly/SameSite=Lax、DB 权威且不设缓存，普通解绑仍保留多设备会话。

认证库 `mio_account_cleanup_jobs` 以旧 userId 唯一保存 T0、24 小时 deadline、所需域、各阶段进度、剩余量、租约、下次尝试、脱敏错误、归档与完成信息。任务、日志及回执不保存手机号、密钥、签名 URL 或内容。认证最终只留不可恢复的最小技术用户行与注销核对事实。清理该用户时删除其试用领取、幂等和标记事件行，并把墓碑行的 `isNewUser` 写成假；回放插入的墓碑行同样显式为假，不沿用新账号的默认真。OAuth 数据库 state 通过 `verification.scopeUserId` 关联旧号，删除其可能含邮箱的待处理 state；它来自已存在的 state 结构，升级不重写用户或会话。

`src/account-deletion/` 由插件生命周期装配。T0 后立即尽力并行清空供应商凭据、取消活跃对话、关闭域写入并归档私有最小墓碑；进程崩溃或首次失败由持久任务继续。在线域关闭栅栏留在本域 PG，与最终写入在本域事务内对账，不共享认证池、不跨库事务或 FK。每轮最多 10 个有界时间片、约 5 秒，未完成大账号按最近服务时间让出下一片；DB 领取与回执短事务，COS／文件等待期间不持有连接。租约与 token 共同约束当前回执，旧执行器不能更新新租约进度。失败按 1／5／15 分钟退避，不记录原异常正文。

清理覆盖个人公告已读、创作消息、空间计量／提醒、素材本地映射、供应商与音频配置／快照／检查点、图片／视频任务、对话元数据与持有独占卷实例的 DSH_HOME 新旧原生日志、A 本机生成恢复和提交回执。先确认文件移除或将精确资源定位持久交给共享 GC，再移除原映射；不级联删除供应商端独立托管资源。所有旧号逻辑持有（含头像、活跃对话视觉、资产、作品／历史／回收站和素材）均在媒体域释放，正式对象只经过[共享资产 GC](integrations/cos.md#账号注销与共享精确键-gc)，暂存只经过原 assets cleaner。旧 5 分钟 PUT 到期后复查并再次删除；A 写入排空及 COS 在途写入核对防止清理后重现。

离线 Worker B 不阻塞 completedAt。A 保留无内容的旧 attempt 身份，拒绝迟到结果发布／入箱／日志／重新提交，校验其确切输出或冻结 manifest 及成员对象键后交共享 GC；重连后的 B 按现行协议自行处理本机临时文件，没有新增 B 墓碑数据库访问或跨 A/B 本地清理命令。

只有所有适用在线域有完成回执、旧号持有归零、独占零引用正式对象由 GC 确认不存在、暂存末次扫描为空、在途 A 写入收束、外部墓碑归档确认后才写 completedAt。仍由其他活动账号的画布授权独立持有的共享原件记录保留依据与数量。原账号的文件名、暂存位置、计量和业务持有随在线数据清理。接收者按本人的已保存授权位置继续重签，最后授权释放后由共享 GC 回收对应原件。GC dry-run、权限故障、缺少旧本机卷、适用域缺失或归档不可用时保持 pending；不能拿 API 成功或单域回执代替完成。

### 显式迁移与上线核对

先停止旧写实例，在对应环境预览 `pnpm account-deletion:migrate`，审阅后以 `pnpm account-deletion:migrate --apply` 增量安装认证结构、永久状态／会话约束和各已存在域的关闭栅栏、回执与 GC journal。迁移使用各域独立连接，保留已有用户、会话、任务和媒体行，重复 apply 幂等；启动只读检查，不自动修复或建表。新增验证码 `phoneDigest`、`subjectUserId` 及原登录 userId 绑定，升级前无新字段的短期挑战按无效处理，用户重新发码即可；不删除旧预算或历史认证数据。所有线上实际持有域须随原配置装配，不能通过关闭域配置跳过旧任务 required_domains；恢复到另一实例时还须带回 A 所属本地卷。

正式开放 U3 前启用 `MIO_ASSETS_GC_DELETE_ENABLED=true`（默认 false，只记录待删键），核对实际私有 COS 的精确删除／HEAD 权限、审计前缀私有 PUT／读取／LIST 权限、头像与对话持有覆盖，并以代表性大小账号／并发高峰证明 T0 起不超过 24 小时收敛。部署与真实 SLA 验收需单独取证，本地受控回归不能替代。缺上述证据不宣称 U3 上线就绪。

### 独立监控与灾备恢复

调度器内的监控不等待清理时间片；运维另用独立进程每分钟运行 `pnpm account-deletion:monitor`，即使主执行器停机仍更新 20 小时 warning 和 24 小时 overdue。命令输出最多 100 个待清／超时任务（含年龄、failed_step、脱敏错误、分域剩余量和最后执行时间）与最多 20 个执行器心跳。监控系统对 warning、overdue、持续失败和无新心跳报警；修复后继续同一任务，保留原截止日和原违约记录，迟到成功也不抹除。剩余量是本次扫描的计数，不是收费或容量承诺。

最小外部墓碑唯一内容为 `{userId,finalizedAt}`，私有键 `mio/audit/account-deletions/<URL-encoded-userId>.json`，独立于 PG 快照留存，不含旧登录身份。写入禁止覆盖，重复写须确认正文、摘要和 private ACL 一致；归档成功是 completedAt 前置。

普通备份与复制件按 30 天滚动淘汰，任何副本均沿账号原 T0+30 天截止日，不因清理期间制作新备份重置。上线运维必须登记实际备份／复制清单、保留配置和淘汰证据；法定留存仅按独立依据最小化隔离，供应商独立托管另行记录。

恢复旧快照时先保持业务入口关闭，从外部 COS 墓碑读取，先运行 `pnpm account-deletion:replay` 只读预览，再明确 `--apply` 按墓碑 immutable userId 重放注销并重新排队补清，不按已复用的手机号／微信／万联查找新号。已有 completedAt 保存在 prior_completed_at；恢复副本上重新清理的完成时间不改写原接受，原完成事实未归档在所恢复快照时标记 historical_completion_unknown，不据恢复时钟虚构原 SLA 违约。随后运行清理器，逐域核对旧号不可登录、旧数据／文件／引用已清、新号和公共内容不受影响、archive 和 GC 完成，核对普通备份副本截止日后方可重新开放。恢复脚本不自动开放服务。分别以注销前快照和已注销未清完快照做实际演练；30 天实际轮转和恢复证据须由运维验收。

## 职责与限制

- [认证配置](../src/auth/config.ts)的 `readAuthConfig` 与 `authOptions` 由装配、运行时和显式迁移按职责复用；`AUTH_BASE_PATH` 是库选项、插件前缀注册和认证 HTTP 路径截取的同一权威值。`authOptions` 始终挂载邮箱/密码路由及 `oneLinkPlugin`，并分别接受只读 `AuthPolicyReader` 与 `OneLinkSsoPolicyReader` 回调，由 `src/plugin.ts` 在完成管理域数据库水合后注入内存策略快照并注册 `/api/auth` 路由，`src/auth` 不直接导入 `src/admin`。`service.ts` 持有认证库与 DB 池，`http.ts` 负责白名单、来源、动态邮箱/密码策略门控、万联回调无来源引用头与响应适配，并使用 A 内共同有界读取取得原始正文；`plugin.ts` 仅装配与释放。响应头、包装错误与读取入口见 [API 领域导航](apis/index.md#运行时公共能力)，库原始响应仍由认证适配器转发。
- [认证服务](../src/auth/service.ts)的 `Authentication.identity(headers)` 返回经数据库验证且未禁用账号的 `{userId,sessionId}` 或 `null`；`/api/v1/me`、`/api/v1/me/profile` 和[对话 HTTP](../src/conversations/http.ts)等业务适配器是实际消费者，调用时禁止刷新会话。`Authentication.profile`、`updateProfile` 与 `setUserDisabled` 分别承载当前用户资料读写及事务性账号禁启用与会话撤销。装配入口注入身份解析能力及窄头像资产核验回调，再把可信主体传给[对话应用服务](../src/conversations/service.ts)等业务服务检查资源归属；应用服务不依赖 Node HTTP、DSH 或认证驱动，也不信任请求体 userId 或服务 token。长流失效与已受理轮次的关系按[对话规范](conversations.md)执行。项目 CRUD 尚未实现。
- 首期邮箱未验证，不能凭同邮箱自动合并第三方账号，也不能用于团队邀请信任或邮件找回；微信显式绑定依靠当前会话与微信授权。邮箱验证、邮件找回、MFA、团队与生成分别按后续契约接入；未开放的入口返回 404。
- 数据库凭据与错误脱敏按 [PostgreSQL 使用契约](integrations/postgres.md#必须遵守的约束)执行；密码、cookie、会话 token 和部署秘密不写入公共日志或报告。

## 验证

`pnpm test` 包含真实 PostgreSQL 集成，数据库环境选择、隔离和清理要求统一见 [PostgreSQL 验证入口](integrations/postgres.md#验证入口与变更影响)。

`tests/auth/auth.test.ts` 经真实 DSH HTTP 覆盖注册、重复邮箱、错误密码、会话失效/撤销与续期、密码更新、跨账号隔离、重载持久化、HTTPS cookie、来源/请求体/限流、迁移幂等与结构异常、注册事务回滚/并发唯一性、启动失败和启动中卸载；还构建并装载正式打包产物验证认证。原有工具拒绝、HTTP 错误与端口释放测试保留。`tests/auth/schema-isolation.test.ts` 通过真实隔离 PostgreSQL 覆盖启动与首次运行时元数据 SQL、无关 serial schema 并发建删、多项 search_path、元数据保持、目标表／列／必需索引／额外必填列负例；缺索引检查属于启动与迁移。

测试不等于邮箱所有权、真实浏览器、生产容量或项目业务验收。指定候选的原接受结果见 [所属 PRD 成果入口](tasks/ai-drama-foundation/complete/report.md#auth-registration-foundation)，验证摘要与限制可经[成果读取入口](work-records.md#核对与同步)展开。公共成果不保存详细原件或可恢复代码；资料整理没有重验历史认证专项，也不宣告后续项目或生成能力完成。复用取舍和读取器尚缺的直接验证见[设计](tasks/ai-drama-foundation/design.md#auth-http-reuse)，当前验证方法沿 [验收入口](acceptance.md) 查询。

实现依据：[固定版本数据库与迁移](https://github.com/better-auth/better-auth/blob/v1.7.18/docs/content/docs/concepts/database.mdx)、[邮箱密码认证](https://github.com/better-auth/better-auth/blob/v1.7.18/docs/content/docs/authentication/email-password.mdx)，以及本地安装包公开类型/实现；上游说明不替代本项目真实入口验证。
