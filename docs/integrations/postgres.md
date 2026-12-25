# PostgreSQL 使用契约

## 适用范围与接入事实

当前 PostgreSQL 用于认证、[本地对话元数据](../conversations.md)、[用户万联配置/偏好](../providers.md)及[用户资产元数据](../apis/assets.md)，驱动采用 [package.json](../../package.json) 固定的 `pg 8.23.1`。账号/登录会话、认证配置和库模型按[认证底座](../auth.md)维护，对话、供应商与资产各自维护业务生命周期。本页记录公共约束，入口见[集成契约](index.md)。

[认证服务](../../src/auth/service.ts)、[对话存储](../../src/conversations/store.ts)、[供应商存储](../../src/providers/store.ts)、[资产存储](../../src/assets/store.ts)、[计算任务存储](../../src/compute/transcode/store.ts)、[素材存储](../../src/materials/store.ts)和[图片生成存储](../../src/generations/image/store.ts)各持有自己的池，装配由[插件入口](../../src/plugin.ts)负责。对话的专用租约连接及各域显式迁移见业务规范；没有共享认证内部池或通用数据层。资产迁移由 `pnpm assets:migrate --apply` 显式执行，只读取资产数据库 URL，不连接 COS。计算任务使用同一媒体数据库的独立池，先执行资产迁移，再执行 `pnpm compute:migrate --apply`；增量迁移保留已有资产并允许结果资产没有 staging 对象。任务与待发布命令在一个事务中写入，结果事件去重、结果资产及任务终态也在一个事务中提交；消息 broker 与 COS 不在该事务中。图片生成独立执行 `pnpm generations:migrate --apply`，增量复用 `mio_image_jobs`、`mio_image_outputs` 并增加 A 内部执行记录；没有 A 执行行的旧任务不会重新提交。A 通过原子认领和短事务持久化提交意图、查询预算及文件检查点，外部网络请求不持长事务，图片不写入 MQ。单 A 的执行器锁只防止同库重复启动，不提供多副本接管保证。

统一资产库 [存储入口](../../src/asset-library/store.ts) 同驻 `MIO_ASSETS_DATABASE_URL`，独立池最多 5 连接，连接/语句等待 5 秒、查询读取等待 8 秒。`assets:migrate --apply` 在原有迁移事务中安装历史、按日命名计数、回收批次/冻结成员、幂等请求及音频资产事件回执扩展表与账号关闭栅栏，不改 `mio_assets` 核心列或通用 1 GiB 上限。图片／视频与计算域启动同时核对历史、计量和 GC 结构；启动只读检查，不自动建表、回填或修复。

历史使用 `(owner_id,producer_kind,business_task_id,output_index)` 唯一键和同一行 `active/recycled/purged` 生命周期，不增加历史 revision 或第二套输出/墓碑表。在线登记必须传真实完成时间；列可空仅供旧库迁移，列表按 `completed_at DESC NULLS LAST,history_seq DESC` 保留微秒分页。来源快照与业务存活无内连接依赖；`purged` 不建立持有，资产关联允许物理删除时置空，不阻止最后引用解除后的 GC。

同库业务通过 [引用原语](../../src/asset-library/references.ts) 直接传入调用方 `PoolClient`，在已核实账号、上下文与具体业务位置的事务中登记/替换/释放 `mio_asset_holders`，按 `canvas:<canvasId>` 或 `drama_project:<projectId>` 的类型和独立位置 ID 区分所有保留版本。先加新持有再移除旧持有，失败随所属业务回滚；不改其他位置，也不因解析或预览建持有。历史删除原子转交 `history` 到 `recycle_batch` 持有。显式引导持有交接仅由接入完成的生产方调用：全部真实持有已安装后才能移除该资产的 `asset` 引导持有；未接入旧消费者继续保留既有保护，删除历史不擅自代其释放。

上述事务先取得账号关闭共享栅栏及计量账号行锁，再取得所需资产行与精确 COS 键的 GC 锁；素材登记、状态结算、同步、删除与恢复等会触发本地素材持有变更的短事务也复用同一账号计量锁，在组/素材行及 GC 锁之前取得，避免历史回收与素材持有写入交叉等待。组内仍保持组 → 操作 → 素材的原有次序，不用失败重试绕过锁顺序。保留计量触发器和 `mio_gc_live_key` 防护，被认领资产统一拒绝为 404。注销在原有 assets 域分批删除历史和冻结成员，再删除不再有子项的批次，以及命名计数、幂等请求、音频资产事件回执和全部持有；每表每轮最多 100，剩余数包含全部扩展表，未收敛不推进正式对象清理。providers 域同样分批清除音频资产 outbox，媒体回执不建立跨库外键。

个人库目录、文件及 [上传绑定](../../src/personal-library/upload-store.ts) 复用上述资产库池，显式资产迁移增量安装 `mio_personal_folders`、`mio_personal_items`、`mio_personal_uploads` 和账号关闭写栅栏。上传绑定以 `asset_id` 一对一关联 `mio_assets`，只存 owner、target_folder、pending/completed/cancelled 终态与首次 library_item；不存临时键，不冗余大小/MIME/staging 列，不降低通用 1 GiB。owner/asset、owner/folder 与 owner/item 同库外键约束归属，完成态与 library_item 非空相互约束。同父目录活动文件夹采用 `(owner_id,parent_id,lower(btrim(name))) NULLS NOT DISTINCT` 部分唯一索引，包含虚拟根；文件的来源追溯无唯一约束，副本共享底层资产但逻辑身份独立。列表按 `name COLLATE "C",id` 游标分页，读取使用同一只读快照返回路径。迁移在事务级 advisory lock 下将 `pg_trgm` 安装于稳定的 `public` schema，活动文件名 GIN 索引显式使用 `public.gin_trgm_ops`，不依赖连接的 search_path 包含 public；启动只读核对列类型/可空性、栅栏、部分唯一和排序/检索索引。隔离随机 schema 的回归共用该扩展，删除某个 fixture schema 不移除其他 fixture 的扩展依赖。

个人库写操作沿用账号关闭共享栅栏 → 计量账号行锁 → 按 ID 排序的相关祖先链锁 → 资产/精确键 GC 锁的顺序。同账号目录变更由既有计量行锁串行协调，交叉移动不能用并发预检绕过防环；父子同选归并后最多展开 500 个节点，任何一项超深、版本冲突或无权都回滚单事务。移动、复制、回收与主动保存不持事务执行外部 I/O，不建中间状态或异步 operationId。复制和保存新建独立 `personal_item` 持有；回收先建 `recycle_batch` 持有再释放活动持有。注销每表每轮最多 100 条：先删上传绑定，再删没有绑定的个人库文件及没有文件/子目录/上传目标绑定的叶目录，最后仅删无历史/个人库/冻结成员关联的回收批次；多轮收敛覆盖先单删子目录再删父目录的独立批次，不触碰其他账号。

个人上传确认单独在短事务中先登记确切候选 raw 键，供 COS 成功但发布回滚/中断时保留孤儿定位；该步骤不同时占用第二条池连接。随后按关闭共享栅栏 → 计量账号行 → 上传绑定及资产行 → 目录祖先链/精确键锁执行确认，绑定锁跨有界的 HEAD、条件读取和条件复制持有，以直接裁决取消/完成。这个受 60 秒停止信号约束的上传事务是目录纯数据库操作之外的明确例外，不把图片/音视频字节经 HTTP 后端转发。ready、首次文件、个人库持有、引导持有交接和视频派生意图在同一发布事务提交；重复完成不重建文件，派生调度独立且不回滚原件。启动只读核对薄绑定的确切列与写栅栏；服务卸载和账号注销先停止/收敛上传工作，再释放资产库池。

画布在同一媒体数据库独立持池，表由[画布显式迁移](../apis/canvas.md#部署与迁移)安装。编辑租约只在项目行加共享锁，再锁定目标画布行，按数据库时钟判定有效期。归档和永久删除先锁项目行，再按 ID 锁定项目内全部画布，检查占用。除租约操作外，业务写入在取得这些行锁之前先取账号关闭共享栅栏和账号计量行锁，幂等回执、文档版本、节点输出、逐位置媒体持有与派生意图在同一事务提交。项目归档与活动画布数量约束共享账号串行边界。注销在物理清理前按依赖顺序每表每轮最多清除 100 行画布记录。

漫剧在同一媒体数据库独立持池，先迁移 assets，再显式执行 [`pnpm drama:migrate --apply`](../apis/drama.md)。启动按域只读检查表和账号关闭栅栏，画布与漫剧可分别安装。注销先分批清理漫剧，再在共享资产持有清理阶段按批清除画布记录和资产持有，完成后进入物理清理。

素材库在同一 `MIO_ASSETS_DATABASE_URL` 独立持最多 5 个连接，连接与语句等待各 5 秒，查询读取等待 8 秒。先迁移 assets，再显式 `pnpm materials:migrate --apply`；管理、登记和视频消费使用 groups/materials/operations/references，不变更 mio_assets 核心列、不建跨供应商或认证库外键。显式迁移将现有 `mio_materials.asset_type` 的图片限制替换为 `image` 和 `video` 约束，保留既有行。重复执行时复用已升级的约束。启动只读核验列、素材与在途引用的类型约束，以及确切全局部分唯一索引。现行素材状态、墓碑、租约和恢复见[素材 HTTP](../apis/materials.md)。网络在短事务外，迟到同步/刷新及操作终态在同一事务按当前租约和生命周期提交。

视频生成通过 [AssetStore](../../src/assets/store.ts) 按本人 ID 批量读取 ready 资产元数据，并使用资产域的 COS 资源复核对象。视频任务与执行由生成域持有。`mio_material_references.asset_type` 随直接受理或业务预留冻结，既有引用由显式迁移按图片保留。业务接管和执行提交前核对引用冻结类型与当前素材类型，连同已冻结的本地与上游身份一起校验。插件卸载先收敛视频受理和执行，再关闭资产数据库池。输入与错误边界见[视频生成 HTTP](../apis/compute.md#post-apiv1computevideos)。

已确认的远端组删除复用 `mio_material_operations` 的版本 1 快照，冻结原远端组映射、确认意图、输入摘要和账号配置/凭据版本。组删除确认成功时，同一个短事务提交目标组、按 owner 和组 ID 批量更新的成员墓碑以及操作终态。缺少确认字段的历史操作沿本地空组条件恢复。旧快照及输入摘要继续有效，无需改表或回填。

素材认证在同一媒体域池增量建立 `mio_material_auth_sessions`，仅会话表承担创建/验证意图、独立用途密文、20 分钟 TTL、token digest、租约及最多 8 次查询计数，不双写 operation。`upstream_create_request_id`、`upstream_result_request_id`、`upstream_group_request_id` 分别保存创建、查结果、验组三个动作最近一次取得的有效 RequestId，来源为通过校验的成功或明确拒绝信封，每项最多 256 个字符。显式迁移保留旧行并将新增列置空；收到有效值后随原会话状态提交，仅供内部审计。owner/group 复合 FK 只在媒体库内；source/密钥/认证库无跨库 FK。公开认证启用时启动只读检查当前结构。有会话表的素材服务在启动及运行期间按到期索引每批最多清理 100 条，包括关闭认证入口时；完成实体/会话终态/清密文同事务，网络不持事务。

对话通过 `pnpm conversations:migrate --apply` 增量登记标题、固定状态、活跃时间与归档时间。既有会话的活跃时间从创建时间回填，原回执和摘要继续可读。创建部分索引 `(owner_id, updated_at DESC, id DESC) WHERE archived_at IS NULL` 供默认分页，旧 UUID 分页继续复用 owner/id 索引。比较和编码游标保留 PostgreSQL 微秒精度。归档、改名和请求受理使用同一归属行锁，真正落盘的用户消息推进活跃度。标题和归档规则见[对话服务](../conversations.md#标题活跃度与归档)。

## 必须遵守的约束

- 持有连接资源的实现负责释放。现行认证服务在创建失败时关闭数据库池，正常关闭由插件调用；启动过程中卸载后取得的认证服务也会被释放。[显式迁移工具](../../scripts/service/migrate-auth.ts)在 `finally` 中关闭自己创建的池。
- 跨域依赖由装配入口显式安排清理顺序，先收敛消费者再关闭其依赖池；前一清理失败仍须释放其他资源并汇总错误，不能依赖 effect 注册顺序。各域 URL 可不同，不建立跨库外键或借池事务。快照、绑定及跨库迁移的业务细则由[对话规范](../conversations.md)和[供应商规范](../providers.md)维护，迁移仍按所属域事务和备份责任执行。
- 数据库凭据仅由服务端配置注入，不写入仓库或前端；连接串和数据库异常栈不得返回客户端，日志与公共报告不得泄露数据库凭据。认证变量及缺配置行为仍按认证底座执行。
- 数据库结构的检查与修改按所属业务的迁移契约执行。当前认证的启动检查、迁移命令、备份、结构异常和升级审阅要求见[配置与迁移](../auth.md#配置与迁移)，不新增通用迁移入口或自动回滚承诺。
- 资产、计算、对话和图片生成迁移的 `--apply` 在同一连接的事务内执行增量 DDL 和最终结构检查，检查通过后提交。检查失败时回滚本次 DDL。不带 `--apply` 时只输出 SQL。
- 数据库包的导入范围沿[源码与依赖护栏](../engineering/source-guardrails.md)执行。增加其他业务接入时核对模块边界、真实消费者与验证，不能直接借用认证内部的数据库池。
- 常规自动化回归（`pnpm test`、`pnpm check` 与 CI 的 Vitest 集成测试）只使用权限隔离的测试资源，清理限定于本轮拥有的 schema 范围，严禁读写 `mio_dev`／`mio_test` 业务库或读取 `mio_dev` 凭据自动联网；当用户指示推进功能开发、协议摸底（如 Pre-C1）或业务验收时，默认放行直接在常驻 `mio_dev` 上执行非破坏增量迁移、读取既有加密凭据并保留数据，无需再为读取既有凭据二次索要口令（纯讨论／只读审阅／纯文档不触发外部调用，覆盖既有 `apiKey`、改写共享全局路由等高敏操作仍遵守三条核心安全底线），详见下节验证入口与[常驻环境](../local-environments.md#自动化回归与人工数据)。

## 使用经验与适用条件

当前 Better Auth 认证的运行时和迁移工具复用 [authOptions](../../src/auth/config.ts)，使库选项和结构检查使用同一来源；适用于现有认证模型，不能直接作为其他业务的数据模型。迁移幂等及异常结构由[认证集成测试](../../tests/auth/auth.test.ts)覆盖。

认证通过 [专用 dialect introspector](../../src/auth/database.ts) 在 SQL 内只读取连接有效 search_path 的元数据，以 OID 关联序列归属；启动、迁移及首次运行时结构校验共用该入口。它不接管其他业务的池或结构检查，具体依赖与检查保证见[认证配置与迁移](../auth.md#配置与迁移)。

连接池参数以当前持有者的实现为准；认证服务中的池大小和连接时限属于本切片配置，不是所有业务的默认值。复用上述接入方式时仍需核对实际负载、生命周期和失败行为，现有测试不提供通用容量或性能结论。

## 验证入口与变更影响

`pnpm test` 与 `pnpm check:local` 中的真实 PostgreSQL 验证使用[测试数据库辅助实现](../../tests/support/auth-database.ts)：

- 通过 `pnpm test` 显式提供 `MIO_TEST_DATABASE_URL` 时，目标必须是库名以 `_test` 结尾的专用数据库。每轮仅创建和删除自己的随机 schema。
- 本地自动探测按 `mio-dev`、`mio-test` 顺序选择已配置且端口可达的 `mio_regression_test`。没有候选库配置或候选端口均不可达时，用例使用 PATH 中的 `initdb`、`pg_ctl` 启动独立临时集群并在结束后清理。选定目标后，登录、权限或库未初始化等错误按实际失败报告。入口与显式环境选择见[测试导航](../engineering/testing.md#按变更定位测试)。
- [CI 配置](../../.github/workflows/check.yml)使用固定 PostgreSQL `18.6` 镜像，与[常驻开发/测试环境](../local-environments.md)一致。这是配置的验证环境，不代表已证明所有服务端版本兼容或远端门禁已通过。

两套常驻环境各自使用独立容器、账号和命名卷。常驻库 `mio_dev` 与 `mio_test` 长期保留；自动化回归使用同实例内另设的 `mio_regression_test`，其独立账号 `mio_regression` 无权连接 `mio_dev`／`mio_test`（既有数据卷通过 `pnpm env:init && pnpm regression:init:dev` 或 `regression:init:test` 无损补建）。初始化后的禁止连接探测只有收到结构化 SQLSTATE `42501` 才证明权限拒绝；网络、密码或其他连接失败不能报告隔离就绪。服务账户 `mio` 仅有本业务库所需权限；用户指示推进功能开发、协议摸底或业务验收时，默认允许直接对 `mio_dev` 执行显式增量迁移、读取既有加密凭据与单次有界非破坏验证并保留数据（无需二次索要口令，并遵守[常驻环境](../local-environments.md#自动化回归与人工数据)三条核心安全底线），只有破坏性故障／重放演练才使用独立空库现场。PostgreSQL 18 卷挂到 `/var/lib/postgresql`，不沿用旧镜像的数据卷位置。

[认证集成测试](../../tests/auth/auth.test.ts)组合真实 PostgreSQL、DSH HTTP 和显式迁移命令，覆盖持久化、迁移、注册事务回滚与并发唯一性，并核对启动失败、启动中卸载的连接释放；认证业务覆盖和限制仍见[认证验证](../auth.md#验证)。当前结果须来自本次候选的实际执行，文档链接不等于测试通过。

改变驱动、连接生命周期、迁移行为或测试隔离方式时，沿调用关系核对运行时、显式迁移和测试消费者，执行受影响验证，并按[验证协议](../coordination.md#验证与接受)取得覆盖 `pnpm check` 的当前有效结论。新业务只沿用现有约束时，本页可保持不变，其模型、事务范围和业务行为由对应需求验收；公共约束改变时同步本页并回归受影响消费者。

系统公告使用独立的 [NotificationStore](../../src/notifications/store.ts) 连接池，由插件注入 `MIO_NOTIFICATIONS_DATABASE_URL`。启动只读校验，显式迁移 `pnpm notifications:migrate` 默认预览，`--apply` 在本域事务内增量建表和索引并保留已有数据。公告及回执只有同域外键，用户与管理员身份无跨库 FK。管理员域先独立记录真实操作意图，审计失败阻止公告写入，公告失败可保留尝试审计；没有跨库原子提交承诺。缓存、写入竞争与配置规则见[系统公告](../notifications.md)。

创作日志位于媒体库，图片／视频在既有结果事务内写入 `(owner_id,media_type,job_id,event_kind)` 唯一消息。音频在 providers 结果事务登记单向 outbox，媒体回调在独立池事务内写入消息与 event_id 去重回执；无跨库事务、外键或反向回收协议。显式迁移和保留窗口见[创作日志 HTTP](../apis/notifications.md#get-apiv1notifications)、[音频投递](../apis/audio.md#创作日志投递)及[管理配置](../apis/admin.md#patch-apiv1adminsettingscreation-logs)。管理全局设置的 CHECK 增量扩展为 auth／creation_logs／storage，不改写既有行；启动检查不执行 DDL。新模块依旧遵守本页连接、日志脱敏和隔离回归约束。
