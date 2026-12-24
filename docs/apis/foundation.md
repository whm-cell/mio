# Foundation HTTP 契约

[API 领域导航](index.md)。本域提供探针与服务凭据能力查询；账号与可选对话分别见[认证域](auth.md)和[对话域](conversations.md)，不从本域服务 token 推导用户授权。生成任务与文件接口未实现。

## 本域共同约定

`readyz` 只有配置有效且插件已装载才存在。它证明基础插件就绪，不证明模型、业务数据库或生成供应商可用。端口打开本身不能替代该检查。

本域的认证使用部署注入的 `MIO_API_TOKEN`，至少 32 个 URL-safe 字符，要求精确的 `Authorization: Bearer <token>`。这是单信任域服务凭据；不能放入公开前端构建或当作 SaaS 用户登录方案。浏览器联调只能由受信任操作者在运行时提供开发凭据。用户会话由认证入口单独验证；项目/资产授权尚未实现。

本域的 `MIO_ALLOWED_ORIGINS` 是精确 Origin 字符串的 JSON 数组，默认 `[]`。存在 Origin 请求头时必须匹配；无 Origin 的服务调用仍需 Bearer。CORS 不代替认证。允许的 OPTIONS 预检无须 Bearer，实际查询必须认证；只允许 GET 和 Authorization 请求头，不启用 Cookie 凭据。认证路由和 `/api/v1/me` 采用另行声明的 Origin/会话 cookie 契约。

本域的已知路由不支持的方法返回 405，未知 mio API 返回 404，凭据缺失/不符返回 401，Origin 不允许返回 403。无效 Origin 先于路由、方法和凭据处理而拒绝；无 Origin 的已知 OPTIONS 仍可返回 204，未知 OPTIONS 为 404。错误为 `{"error":{"code":"...","message":"...","requestId":"..."}}`；服务器生成的请求标识也在 `X-Request-Id` 中返回，包装错误的头体标识一致。不返回 token、异常栈或内部路径。所有响应带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 与 `Content-Type: application/json; charset=utf-8`，包括无正文的 204 预检。共同实现入口见[运行时公共能力](index.md#运行时公共能力)。

插件卸载后撤销自身路由与执行守卫；其他插件生命周期由 DSH 管理。部署只使用当前完整 Profile；不能把此插件加载到含任意工具或不受信任插件的通用 Web 配置后，仍宣称整实例具备相同隔离。

## GET /api/health

身份：旧站公开存活探针，无需用户或服务凭据。

输入：无正文。携带 Origin 时按本域精确白名单校验。

成功：返回 HTTP 200 和 `{"status":"ok","service":"miioo-api","mode":"desktop"}`。其中服务名和模式沿用旧协议固定值，不能据此判断部署环境、登录或业务可用性。

错误：Origin 不允许时返回 403，方法不支持时返回 405。此精确路径不覆盖管理员接口 `/api/health/pools`。

副作用：只读，不访问用户数据，不创建资源，禁止缓存。

## GET /healthz

身份：无用户或服务凭据。

输入：无正文；存在 Origin 时遵循本域精确白名单。

成功：200：`{"status":"ok","service":"mio-foundation"}`。

错误：遵循本域错误体；Origin 不允许为 403，已知路由方法不支持为 405；能力查询凭据缺失或不符为 401。未知 mio API 为 404。

副作用：只读探针或能力查询；不创建业务资源，所有响应禁止缓存。

## GET /readyz

身份：无用户或服务凭据。

输入：无正文；存在 Origin 时遵循本域精确白名单。

成功：200：`{"status":"ready","instanceId":"每次插件激活生成的 UUID"}`。仅表示本次插件装载就绪。

错误：遵循本域错误体；Origin 不允许为 403，已知路由方法不支持为 405；能力查询凭据缺失或不符为 401。未知 mio API 为 404。

副作用：只读探针或能力查询；不创建业务资源，所有响应禁止缓存。

## GET /api/v1/capabilities

身份：部署注入的服务 Bearer 凭据；不是用户身份。

输入：无正文；存在 Origin 时遵循本域精确白名单。

成功：200：`{"apiVersion":"v1","stage":"foundation","tools":[],"sessions":false}`；显式配置并装载本地对话入口时 sessions 为 true，它不表示真实模型可用或生产接受。

错误：遵循本域错误体；Origin 不允许为 403，已知路由方法不支持为 405；能力查询凭据缺失或不符为 401。未知 mio API 为 404。

副作用：只读探针或能力查询；不创建业务资源，所有响应禁止缓存。

旧项目演练启用后，GET /api/models/version 返回快照目录版本 models_version。GET /api/models 按会话所有者读取可见 OneLink 配置，支持 category 和 available_only，响应头 X-Models-Version 与目录版本一致。仅展示迁入的配置，未验证生成链的条目以 capabilities.generation_enabled=false 标识并从可用列表排除。目录未导入时返回 503，未登录返回 401。

旧站首页读取演练沿用本人会话。GET /api/providers 按更新时间返回本人 OneLink 配置，未迁入凭据时掩码和上次测试时间为 null，连接状态为 false。GET /api/notifications 按时间和 ID 倒序，支持 type 前缀、is_read、page、page_size（默认 20，最大 100），同时返回两种分页字段拼写。GET /api/notifications/unread-count 返回本人快照的未读数。此阶段不改写旧站的已读状态。

GET /api/announcements/latest-popup 只取最新一条已生效的弹窗公告。本人已读时 announcement 返回 null，force=true 可重新查看。POST /api/announcements/{id}/read 需受信来源和本人会话，在演练库幂等登记已读，保留首次阅读时间。

GET /api/users/me/storage-usage 在旧站桌面演练中返回本人快照。快照已有用量账本的账号保留原账本的用量和对象数，按可计费原件重算的差额单独核对。个人配额按当前免费额度加快照时有效的个人增购计算，排除团队额度。剩余量扣除已用与预留，桌面用量单独计算。未导入配额策略时返回 503。无历史用量的新账号使用默认个人及桌面额度，响应不包含设备和云端身份。读取不创建订阅或修改原账本。
