# Web 管理后台详细设计

关联需求：[Web 管理后台 PRD](prd.md)。关联现行规范：[管理后台 HTTP](../../apis/admin.md)、[供应商配置](../../providers.md)、[用户万联 HTTP](../../apis/providers.md)、[Redis 契约](../../integrations/redis.md)、[RabbitMQ 契约](../../integrations/rabbitmq.md)。

## 1. 模块边界与仓库拓扑

1. **后端插件服务（`mio` 仓库）**：
   - `src/auth/admin-password.ts`：在 `src/auth/` 边界内封装 `better-auth/crypto` 的 `hashPassword` 与 `verifyPassword`，供 `src/admin/` 与初始化 CLI 复用。
   - `src/providers/` 持有平台模型主表、协议路由与路由修订。chat、image 和 video 由平台上架状态与启用路由驱动。C 端目录和对话生图工具复用同一生图规格投影。
   - `src/admin/`：持有管理员账号与会话（`mio_admin_accounts`、`mio_admin_sessions`）、动态协议快捷模板（`mio_admin_route_templates`、`mio_admin_seed_history`）、上游探测缓存与忽略名单（`mio_admin_catalog_models`、`mio_admin_ignored_models`）、加密探测凭据（`mio_admin_probe_configs`）、全局运行时配置（`mio_admin_global_settings`）及操作审计（`mio_admin_audit_logs`）。
   - `src/integrations/redis.ts` 与 `src/integrations/rabbitmq-monitor.ts`：分别提供物理隔离于业务主连接的 Redis 只读探针 `probeRedisMetrics` 与 RabbitMQ Management HTTP 只读探针 `probeRabbitmqMetrics`。
2. **独立管理前端（同级 `mio-admin-web` 工程）**：
   - 采用 Vite + React + TypeScript + Tailwind CSS + Lucide Icons，前后端生产源码零硬编码模型清单或快捷模板；所有协议模板、推荐尺寸/比例与支持驱动列表均实时从 `/api/v1/admin/templates` 动态读取。

## 2. 数据库结构与关键不变量

### 2.1 平台模型主表与上架门控（`MIO_PROVIDERS_DATABASE_URL`）

- `mio_provider_catalog_models` 以 `(provider_type, raw_model_id)` 为主键，raw ID 使用 C collation。每项持有唯一平台 UUID `model_key`、展示数据、来源与 `user_visible`。
- 管理员手动创建和 OneLink 导入默认下架。上架与最后一条路由停用、删除使用相同目录行锁和事务判断。路由导入新登记条目的可见状态取决于本批是否有启用路由；已有目录由管理员控制。删除模型时级联删除路由并保存修订和审计。
- `ProviderStore.catalogState()` 使用单条 MVCC 只读语句读取平台目录以及本人的可选配置、偏好、实测和展示覆盖。新账号无需配置 Key 即可浏览已上架模型，保存启用 Key 后由路由和偏好决定 chat、image、video 的准入。语音使用本人当前成功发现快照。
- `catalogView` 按生效生图路由派生 `items[].image.parameters`。对话工具 `list_image_models` 从同一模型投影保留既有 19 字段。

### 2.2 动态协议快捷模板与新库一次性种子（`MIO_PROVIDERS_DATABASE_URL`）

- **`mio_admin_seed_history` & `mio_admin_route_templates`**：
  - `mio_admin_route_templates` 存储 `id uuid PK`、`template_key UNIQUE`、`label`、`description`、`operation`、`vendor`、`driver`、`route_template jsonb`（不含写死 `rawModelId`）、`ui_hints jsonb`（`recommendedSizes`、`recommendedAspectRatios` 等动态 UI 选项）、`sort_order`。
  - **防覆盖与防复活机制**：仅当 `mio_admin_seed_history` 不存在 `route_templates_v1` 时，首次迁移写入 7 套原厂驱动基础模板并登记 `route_templates_v1`；此后管理员在后台修改或删除任意默认模板，重复执行 `admin:migrate --apply` 绝不覆盖修改或复活已删记录。所有模板写入前统一经 `validateModelRouteEntry` 校验协议合法性。

### 2.3 OneLink 预览导入与忽略记忆

- `POST /api/v1/admin/onelink/discover` 使用内存临时 Key 或加密保存的探测 Key 拉取上游 `/v1/models`，仅刷新候选快照缓存 `mio_admin_catalog_models` 并对照 `mio_provider_catalog_models` 与 `mio_admin_ignored_models` 返回每项的 `importState`（`new | existing | ignored`），**不自动向平台模型主表插入未确认模型**。
- 管理员在前端勾选所需型号后调用 `POST /api/v1/admin/models/import` 入库，已存在 ID 保留人工配置。删除模型时若勾选 `ignoreFutureImports: true`，该 ID 记入 `mio_admin_ignored_models`，后续重新探测时自动归入 `ignored` 分组且默认不勾选。

### 2.4 全局配置热更新与边界隔离（`admin-global-settings`）

- **`mio_admin_global_settings`**（`MIO_PROVIDERS_DATABASE_URL`）：
  - 主键 `setting_key text CHECK (setting_key = 'auth')`，`value jsonb CHECK (jsonb_typeof(value) = 'object')`，乐观锁 `revision integer DEFAULT 1 CHECK (revision >= 1)`，`updated_by`、`created_at`、`updated_at`。
  - **启动水合与内存热生效**：`createAdminStore` 在 `checkAdminSchema` 之后同步预读已有 `'auth'` 行至 `store.initialAuthSettings`，`createAdminService` 构造时即完成内存 `AuthRuntimePolicy` 水合；`src/plugin.ts` 通过窄只读回调 `getAuthPolicy` 将策略注入 `createAuthentication` 与 `createAuthHandler`，并确保 `AUTH_BASE_PATH` 路由在 `admin` 完成水合后注册，保持 `src/auth/*` 绝不导入 `src/admin/*`。未启用管理后台时回退至 `MIO_AUTH_EMAIL_PASSWORD_ENABLED` 与 `smsMode: 'live'`。
  - **严格校验、并发控制与脱敏审计**：`PATCH /api/v1/admin/settings/global` 在单事务内按 `expectedRevision` 执行乐观锁写入（`0` 走 `INSERT ... ON CONFLICT DO NOTHING`，`>0` 走 `SELECT ... FOR UPDATE` + `UPDATE ... WHERE revision = $3`，冲突抛 `409 SETTINGS_CONFLICT`），同事务写入 `action = 'settings.global.update'`、`target_id = 'auth'` 的审计日志，且仅记录 `smsBypassCodeMasked`（前两位 + `****` 或 `null`），绝不在 `summary`、`before_state`、`after_state` 持久化固定测试验证码明文；事务提交后立即刷新内存快照。
  - **认证侧路由语义与不变量**：Better Auth 始终以 `emailAndPassword.enabled = true` 挂载邮箱密码路由，由 `createAuthHandler` 按 `readPolicy().emailPasswordEnabled` 热门控 `503 EMAIL_PASSWORD_UNAVAILABLE`；`phonePlugin` 按 `readPolicy().smsMode` 分流：`disabled` 拦截全部 4 个手机入口返回 `503 SMS_UNAVAILABLE`；`bypass` 仅放行 `/phone-number/send-otp`（校验输入、已配置合法 6 位固定测试码与 IP，跳过短信供应商与预算）与 `/phone-number/verify`（`timingSafeEqual` 校验 6 位固定测试码并执行原登录/禁用校验/自动建号流程，保留路由限流），`/phone-binding/*` 不跟随 `bypass`。不开放 `GET /api/auth/methods` 或任何新的 C 端探测接口；管理前端在独立「全局配置」菜单页提供配置表单。

## 3. 中间件完整档只读监控与最小权限隔离

1. **RabbitMQ 完整档监控**：
   - 本地通过 `pnpm monitor:init:dev`（`scripts/service/init-admin-monitors.ts`）预置专用只读账号 `mio-<env>-monitor`（`tags = "monitoring"`，对 `mio-<env>` vhost 的 `configure/write/read` 均为 `^$`，无权收发消息或改动队列拓扑），通过 `MIO_ADMIN_RABBITMQ_MONITOR_URL` 注入。
   - 并发只读请求 Management HTTP `/api/overview`、`/api/nodes` 与 `/api/queues/<vhost>`，结合媒体库 `mio_compute_jobs`、`mio_compute_outbox` 与 `mio_compute_inbox` 输出连接/通道、速率、节点内存/磁盘告警、各队列 Ready/Unacked/Consumers、`.dlq` 死信积压与 Outbox 待发滞留时长。
2. **Redis 完整档监控**：
   - `deploy/local/redis-start.sh` 在配置 `MIO_LOCAL_REDIS_MONITOR_PASSWORD` 时生成独立 ACL 账号：
     `user mio_monitor on >... resetkeys -@all +hello +auth +ping +client|setinfo +time +dbsize +info`
     `resetkeys` 确保该账号对所有业务键值零访问权限。
   - `probeRedisMetrics` 使用独立短生命周期客户端连接，绝不与认证限流 `RedisResource` 共享连接或错误熔断状态，采集 `PING` RTT、`TIME` 时钟偏差（核对 `< 2000ms` 护栏）、`DBSIZE` 活跃键总数、`used_memory / maxmemory` 水位与 `noeviction` OOM 风险、客户端连接数、每秒 OPS 及 AOF 持久化状态。
