# 常驻开发与测试环境

本机使用两套长期保留的 Docker PostgreSQL 18.6、Redis 8.2.11 和 RabbitMQ 4.4.0，供开发调试及人工测试。应用由 Node 24 和官方 DSH 运行，配置入口见 [README](../README.md#本地运行)。两环境共享代码仓库，各自拥有容器、账号、端口、卷、Profile、会话和 Worker 目录；不在退出应用或运行普通检查时重建、清空业务数据。默认启用账号认证与 Redis 限流；MQ 拓扑可独立准备，计算业务仍需媒体数据库与 COS 配置后显式启用。

| 项目                            | 开发                       | 测试                        |
| ------------------------------- | -------------------------- | --------------------------- |
| 私有配置                        | `.env`                     | `.env.test`                 |
| Compose 项目                    | `mio-dev`                  | `mio-test`                  |
| HTTP origin                     | `http://localhost:4310`    | `http://127.0.0.1:4311`     |
| PostgreSQL 回环端口／人工使用库 | `55432` / `mio_dev`        | `55433` / `mio_test`        |
| 同实例隔离自动化回归库          | `mio_regression_test`      | `mio_regression_test`       |
| Redis 回环端口／namespace       | `56379` / `dev`            | `56380` / `test`            |
| RabbitMQ AMQP／管理回环端口     | `56720` / `15680`          | `56721` / `15681`           |
| RabbitMQ vhost                  | `mio-dev`                  | `mio-test`                  |
| DSH home                        | `.runtime/dev/dsh`         | `.runtime/test/dsh`         |
| A 图片持久目录                  | `.runtime/dev/generations` | `.runtime/test/generations` |
| Worker 持久目录                 | `.runtime/dev/compute`     | `.runtime/test/compute`     |

保持不同访问主机名，避免同一浏览器的同名 Cookie 跨端口覆盖。应用均只监听回环地址；容器不向局域网暴露数据库端口。两环境可同时运行；测试应用重启加载当前构建产物，长期固定候选仍应使用独立产物目录，不把同一 checkout 的开发构建当成版本隔离。

## 初始化与日常入口

`pnpm env:init` 生成两份 mode 600 的配置及各自随机秘密。同一文件的初始化串行执行，每次取得写权限后读取现有配置。旧版配置会保留已有内容和权限，并原子补齐全部缺失设置。部分缺失的 MQ/Worker 或回归库配置拒绝自动补密钥，须恢复原配置；缺少 A 图片目录时只追加本环境的 `MIO_GENERATIONS_DATA_DIR`，不自动启用生成；完整文件重复初始化不变。公开格式见 [模板](../.env.example)，实际配置和 `.runtime/` 不入库。文件丢失时先恢复原配置，不能对已有卷换一套随机密码后期待账号自动更新。

收到 `LOCAL_ENV_BUSY` 时先确认另一初始化进程是否仍在运行。进程被强杀且已无初始化写入时，可移除错误中标出的空占用目录并重新初始化。

转码使用的 A/B 用户、权限及容量策略由部署者在中间件启动后[预置](integrations/rabbitmq.md#预置本地-broker)。完成后运行对应的 `broker:init`。

```sh
pnpm env:init
pnpm infra:up:dev
pnpm regression:init:dev
pnpm infra:up:test
pnpm regression:init:test
pnpm build
# 完成各自的 Broker 预置后运行。
pnpm broker:init:dev
pnpm broker:init:test
pnpm migrate:dev --apply
pnpm migrate:test --apply
# 在不同终端启动；pnpm start 等同 start:dev。
pnpm start:dev
pnpm start:test
```

中间件 up 等待健康检查，Docker Engine 运行期间按 `unless-stopped` 恢复容器；主机重启后还须启动 Docker Engine。应用命令在前台运行，Ctrl+C 正常关闭；本入口不安装应用的系统开机服务。普通应用启动准备对应 Profile 并只读检查数据库结构，不自动迁移。

手机号短信默认关闭。需要使用时，仅在选定环境的私有配置文件中按[模板](../.env.example)填写该环境授权的腾讯短信应用、签名、模板和凭据，再设 `MIO_AUTH_SMS_ENABLED=true`；另一个环境不会继承这些设置。应用启动不发送短信，实际调用会产生外部费用；模板须有验证码与有效分钟数两个参数。认证结构仍需先预览并显式迁移，详见[认证底座](auth.md#配置与迁移)。

`broker:init:dev/test` 核对所选 vhost、A/B 用户、权限与容量策略，补齐前置已满足的重媒体拓扑。`LOCAL_BROKER_PREPROVISION_REQUIRED` 列出部署者应补的资源，预置完按原命令重跑。已有配置冲突报 `LOCAL_BROKER_CONFLICT` 并保留现场和已有消息。旧图片队列和权限按下面的切换步骤单独对账及退役。仅启用图片生成时可跳过 Broker 初始化和 B。

启动新版 B 前先预置独立视频探测命令队列及 B 的精确读权限。已有共用绑定的环境按[独立视频探测队列迁移](integrations/rabbitmq.md#独立视频探测队列迁移)暂停发布、核对并切换，确认消费通道就绪后恢复 A。

主服务 A 与 Worker B 是两个进程，`start:dev/test` 只启动 A。构建完成后，首次使用 `pnpm compute:init:dev` / `pnpm compute:init:test` 创建独占 journal；已有目录不能重新初始化。之后在两个终端分别用 `pnpm compute:start:dev` / `pnpm compute:start:test` 启动 B。入口注入本环境的 B 身份、稳定实例 ID 和持久目录，缺 COS 配置时明确失败；不会借用历史计算环境的凭据。B 生命周期和恢复见 [Worker 说明](../compute/README.md)。

W1/W2 的供应商和文本服务不需要资产/COS 配置。转码使用媒体数据库、COS、`compute` 迁移、`MIO_COMPUTE_ENABLED=true` 和 B/MQ；图片使用同一资产域数据库、COS、`generations` 迁移、`MIO_GENERATIONS_ENABLED=true` 和 A 专属持久目录，允许完全不配置 B/MQ。两者都先迁移 assets，初始化不会新建业务媒体数据库或 COS 桶。

本地配置中的 `MIO_GENERATIONS_DATA_DIR=.runtime/dev/generations`（test 对应 test）由启动器解析为绝对路径；目录需持久保留，与媒体 PG 和 provider master key 一起备份。图片不再根据 RSA 字段推导启用，旧 `MIO_IMAGE_PUBLIC_KEY`、`MIO_IMAGE_PRIVATE_KEY`、`MIO_IMAGE_KEY_ID` 不注入 A/B。旧恢复数据未对账前仍保留私有备份。生成停止会停止认领新任务，后续从 PG 与文件检查点恢复，不重放对话工具。已有旧 B 任务无 A 执行行时保持历史只读，不被 A 接管重生成。

本地 `dev` 和 `test` 各自在同一私有环境文件设置一次 `MIO_COS_BUCKET`、`MIO_COS_REGION`、`MIO_COS_SECRET_ID` 和 `MIO_COS_SECRET_KEY`，临时凭据同时设置 `MIO_COS_SESSION_TOKEN`。同环境的 A 和 B 使用这套受限身份，其权限覆盖两项服务实际需要的 COS 操作。旧环境文件中的 `MIO_LOCAL_COMPUTE_COS_*` 可保留，由启动器忽略。`compute:start:dev/test` 仍使用本环境的 B 专用 RabbitMQ 身份和独占持久目录。独立部署的 B 进程自行注入自己的环境，见 [Worker 入口](../compute/README.md)。服务使用非 Root 凭据。临时凭据到期后，更换凭据并重启对应进程，签名 URL 受凭据有效期约束。

`pnpm migrate:dev` / `pnpm migrate:test` 默认预览认证迁移，`--apply` 才执行。可以在环境文件配置相应业务后指定 `conversations`、`providers`、`assets`、`compute`、`generations`、`materials` 或 `admin`，例如 `pnpm migrate:dev conversations --apply`；资产必须先于计算、生成或素材迁移，供应商迁移先于或随 `admin` 迁移执行，分库供应商引用迁移沿[供应商规范](providers.md)。供应商单轨模型路由通过 `pnpm route:dev <routes.json | --stdin>`（或 `pnpm route:test`）受控导入所选环境库，不向运行时暴露管理密码。管理后台在设置 `MIO_ADMIN_ENABLED=true`（及可选前端 Origin 白名单 `MIO_ADMIN_ALLOWED_ORIGINS`）并完成 `pnpm migrate:dev admin --apply` 后启用，超级管理员账号通过 `pnpm admin:dev --username <name> --password-stdin` 显式初始化，RabbitMQ 与 Redis 完整档只读监控账号通过 `pnpm monitor:init:dev`（或 `pnpm monitor:init:test`）一键生成最小权限监控凭据并完成探针核验，详见[管理后台 HTTP](apis/admin.md)。未启用域不自动迁移。

视频上传自动派生随计算开关启用。已有媒体数据库升级时先显式执行 `pnpm migrate:dev assets --apply`，为资产库增设图片缩略图表，并将已有派生意图约束升级为允许 `poster` 和 `ordinary`。先部署可处理独立 `poster` 档的 Worker，再开启新服务的双档调度。私有 COS 身份需具备[缩略图读写及清扫权限](integrations/cos.md#已解除全部持有的登记媒体)。启用了资产服务的部署都需要此迁移，含计算关闭的部署。计算启用时再核对通用媒体计算迁移、A/B 配置及媒体队列；test 环境使用对应 `migrate:test`。升级保留既有资产和任务，启动不回填历史上传。升级计算服务时先部署支持视频派生的新 Worker B，并排空旧 Worker B 的在途任务、停止旧进程，再启动会自动派生的新 A。旧 A 的通用媒体基础命令可由新 B 继续执行。旧 B 若先收到 `video.derivatives`，会以 `CAPABILITY_UNAVAILABLE` 结束该次派生，已登记原件仍可读取和下载。计算未启用时，新视频上传仍可登记、读取和下载，派生状态为 disabled。真实 COS 的 HLS 读取与浏览器跨域条件见[私有 HLS 存储契约](integrations/cos.md#私有-hls-读取)。

[语音任务和音色](apis/audio.md)沿供应商库迁移。认证和供应商启用后可读取本地音色库。执行配音及复刻还需具备资产库、私有 COS 和包含音频队列的计算服务配置。启用前预览供应商和会话迁移，备份实际的供应商与资产库，并在隔离现场恢复和重跑。先完成两域结构，再为确认过的本人模型受控导入语音路由和登记音色。已有音色和成功作品继续按原引用查询，待处理任务按原输出检查点恢复。

语音回归使用隔离的模型、音色、COS 协议替身和测试队列。开发环境的真实验证可以用本机私有旁库和临时 vhost 限定一名测试用户，并沿用其现成供应商配置和私有 COS。用可识别的最小测试任务记录实际供应商提交次数和回执，断线继续原任务，发布后通过原 assetId 重新签发地址。上游操作范围、音色导入和回退边界分别见[供应商配置](providers.md)和[语音 PRD](tasks/onelink-audio-generation/prd.md#53-验证启用与回退)。

素材管理显式设置 `MIO_MATERIALS_ENABLED=true` 后启用，沿现有认证、供应商与媒体数据库配置；先 `pnpm migrate:dev assets --apply`，再 `pnpm migrate:dev materials --apply`（test 对应 test）。迁移保留既有资产并建立素材管理、认证会话及在途视频引用结构。启动只读检查，素材的远端查询使用已有确切 ID。管理本人素材不需要模型、默认模型或目录。视频中的认证图片引用由所选路由的能力及当次素材状态共同决定。配置和 HTTP 见[素材契约](apis/materials.md)。

真人认证升级先执行 `pnpm migrate:dev admin --apply`（启用管理端时）和 `pnpm migrate:dev materials --apply`，再构建并启动新版 A。管理员在「全局配置 → 真人认证配置」保存受控公网 HTTPS origin 和开关，无需重启即可作用于新会话。仅无管理记录时使用原 `MIO_MATERIALS_PUBLIC_BASE_URL`，不推导登录回调。已有二维码固定原入口，旧隧道失效后由本人确认重新录入，未知结果先复核。手机必须访问该公开 HTTPS origin 下的精确 launch/complete，隧道/代理选择及真实权限由具体现场核对，不改其他人的 DNS/代理；本机先用协议替身完成隔离回归，真人验收需使用可达的 HTTPS 路线并由本人同意和扫码。20 分钟逻辑到期，访问即时清密文。已有会话表时，即使撤下公开配置，素材服务启动及健康运行期间每 30 秒仍分批清理，每批最多 100 条。整个素材服务停机期间的后台清理顺延至恢复运行。

漫剧 D5–D6 部署沿上述资产、素材、生成与计算配置。升级现有环境时显式运行对应环境的 `compute`、`materials`、`drama` 迁移，分别补通用媒体的业务上下文、认证图片在途引用及漫剧任务动作。抽帧与裁剪沿通用媒体 Worker 的既有命令。视频生成按[所选模型的现有能力](apis/compute.md#get-apiv1computevideo-capabilitiesmodelref)和原生执行器配置受理。

D6 的 drama 迁移新增工程稿、渲染与私有 ZIP 导出记录，保留现存项目、分集和旧版分镜。媒体 Worker 使用支持显式画幅、波形时长与内置逐流范围的 `media.probe` 构建。私有 COS 沿用现有资产配置。导出中止后的无主对象通过既有资产 GC 执行精确键清理，物理删除取决于环境中 `MIO_ASSETS_GC_DELETE_ENABLED=true` 的部署策略。测试以应用和后端 ZIP 自动化为准，本机未安装剪映专业版 11.4.0 客户端，待前端联调时人工验收。

## 常驻 dev 的 OneLink 与对话

以下只配置本人授权的开发环境。先停止旧 dev 应用，备份目标库和现有 `.env`，保留原文件的 600 权限；不要覆盖已有主密钥。向 `.env` 显式加入模板中的 `MIO_PROVIDERS_DATABASE_URL`、`MIO_PROVIDERS_MASTER_KEY`、`MIO_PROVIDERS_MASTER_KEY_ID` 和 `MIO_CONVERSATIONS_DATABASE_URL`。两个 URL 可以各自填写 `.env` 中 `MIO_AUTH_DATABASE_URL` 的完整值；这只是共用物理数据库，各域仍持独立池。文件读取不展开 `$MIO_AUTH_DATABASE_URL`，不能只写变量引用。主密钥是独立 32 字节随机数的标准 base64（初次可用 `openssl rand -base64 32` 生成），ID 可用稳定的 `dev-onelink-v1`；与数据库及 DSH 目录一起安全备份，后续启动继续使用相同值。不要放进仓库、命令历史或共享日志。`.env.test` 仅在需要该环境时独立配置，不回退 `.env`。

核对 SQL 和目标库后执行；已有对话在同库时供应商迁移会读取其旧模型引用，若对话位于独立库，按[供应商迁移](providers.md#配置与迁移)冻结源记录并显式使用 `--with-conversations`：

```sh
pnpm infra:up:dev
pnpm migrate:dev providers
pnpm migrate:dev providers --apply
pnpm migrate:dev conversations
pnpm migrate:dev conversations --apply
pnpm build
pnpm start:dev
```

启动只检查结构，不自动迁移、发现或调用模型。下面是使用当前账号的手动路径；认证、供应商和对话具体错误分别见[认证 HTTP](apis/auth.md)、[供应商 HTTP](apis/providers.md)及[对话 HTTP](apis/conversations.md)。命令中的 `REV`、`MODEL_REF`、`OWNER_ID` 和 `CONVERSATION_ID` 都应按每一步真实返回值替换，不要粘贴其他用户的值。

1. 创建私有操作目录 `mkdir -p .runtime/dev/onelink-review && chmod 700 .runtime/dev/onelink-review`。将登录正文 `{"email":"本人测试邮箱","password":"本人密码"}` 保存为其中的 `login.json` 并设为 600。执行以下登录及身份查询；Cookie 文件同样只保存在该目录。

   ```sh
   curl -sS -c .runtime/dev/onelink-review/cookies -H 'Origin: http://localhost:4310' -H 'Content-Type: application/json' --data-binary @.runtime/dev/onelink-review/login.json http://localhost:4310/api/auth/sign-in/email -o /dev/null -w 'HTTP %{http_code}\n'
   curl -sS -b .runtime/dev/onelink-review/cookies http://localhost:4310/api/v1/me
   curl -sS -b .runtime/dev/onelink-review/cookies http://localhost:4310/api/v1/providers/onelink
   ```

2. 若尚未保存 Key，将 `{"apiKey":"本人授权的万联 Key","expectedRevision":0}` 写入 600 权限的 `credential.json`；已有配置则使用上一步返回的最新 revision，注意这会轮换当前 Key。只通过文件提交，不把明文放在命令行或共享日志。需要核对新 Key 的发现结果时显式调用 `/test`。模型目录显示已上架且有启用路由的型号，同时返回当前 revision。

   ```sh
   curl -sS -X PUT -b .runtime/dev/onelink-review/cookies -H 'Origin: http://localhost:4310' -H 'Content-Type: application/json' --data-binary @.runtime/dev/onelink-review/credential.json http://localhost:4310/api/v1/providers/onelink/credential
   curl -sS -X POST -b .runtime/dev/onelink-review/cookies -H 'Origin: http://localhost:4310' -H 'Content-Type: application/json' -d '{}' http://localhost:4310/api/v1/providers/onelink/test
   curl -sS -b .runtime/dev/onelink-review/cookies http://localhost:4310/api/v1/providers/onelink/models
   ```

3. 已上架型号可用稳定引用和最新 revision 编辑展示信息。若目标尚未登记路由，先完成第 4 步。每次写入后重新读取 revision，`null` 可清除覆盖。

   ```sh
   curl -sS -X PATCH -b .runtime/dev/onelink-review/cookies -H 'Origin: http://localhost:4310' -H 'Content-Type: application/json' -d '{"modelRef":"MODEL_REF","expectedRevision":REV,"name":"我的模型","description":"开发用途"}' http://localhost:4310/api/v1/providers/onelink/models
   ```

4. 按可信协议依据准备私有 `routes.json`，通过 `route:dev` 向 `mio_dev` 导入[平台路由](providers.md#受控适配声明与实际验证)。导入按启用路由登记新平台型号，已有下架项配置启用路由后由管理员开启可见性。实测仍来自执行结果。

   ```sh
   pnpm route:dev .runtime/dev/onelink-review/routes.json
   ```

5. 重新 GET 模型目录取得 revision，以稳定引用设置 chat 默认。然后创建对话并发送唯一 requestId；`202` 仅是受理，按原 requestId 查询终态并读历史，不用新 ID 重发状态未知的请求。发送会产生真实模型调用和可能费用。

   ```sh
   curl -sS -X PATCH -b .runtime/dev/onelink-review/cookies -H 'Origin: http://localhost:4310' -H 'Content-Type: application/json' -d '{"modelRef":"MODEL_REF","usage":"chat","isDefault":true,"expectedRevision":REV}' http://localhost:4310/api/v1/providers/onelink/models
   curl -sS -X POST -b .runtime/dev/onelink-review/cookies -H 'Origin: http://localhost:4310' -H 'Content-Type: application/json' -d '{}' http://localhost:4310/api/v1/conversations
   curl -sS -X POST -b .runtime/dev/onelink-review/cookies -H 'Origin: http://localhost:4310' -H 'Content-Type: application/json' -d '{"requestId":"dev-review-1","text":"你好"}' http://localhost:4310/api/v1/conversations/CONVERSATION_ID/messages
   curl -sS -b .runtime/dev/onelink-review/cookies http://localhost:4310/api/v1/conversations/CONVERSATION_ID/requests/dev-review-1
   curl -sS -b .runtime/dev/onelink-review/cookies http://localhost:4310/api/v1/conversations/CONVERSATION_ID/history
   ```

凭据正文和登录材料用完后按本机秘密管理方式处理；不要将它们加入仓库。重启后使用原配置和原 DSH home，观察模型覆盖与历史，不自动重放已受理请求。此路径是人工验证说明，不意味着其他模型、媒体或生产已验证。

启动、迁移及 Compose 明确选择一份完整配置，不叠加开发文件作为测试默认值；继承 shell 中的 Mio/DSH/PG/Redis/RabbitMQ/Compose 配置会被清除，避免开发连接覆盖测试文件。应用只取得运行所需的配置，不继承 `MIO_LOCAL_*` 管理密码和 `MIO_TEST_*` 回归配置。`NODE_ENV` 只表达 Node 运行模式：开发为 development，人工测试为 production；环境选择由显式 dev/test 参数决定。

DSH 在所选 home 内启动，避免其内置 dotenv 层再次读取仓库根的开发配置。环境配置统一维护在根 `.env` / `.env.test`，不要在 DSH home 另放 `.env`。

## 数据与恢复

每套 PostgreSQL 的命名卷挂到 `/var/lib/postgresql`；每套 Redis 的命名卷挂到 `/data`，启用 AOF everysec，保留独占、128 MiB maxmemory、noeviction 和自身 namespace ACL。每套 RabbitMQ 使用独立 `/var/lib/rabbitmq` 命名卷和稳定节点名，固定 quorum 命令/结果队列及 DLQ；A/B 仅有相反方向的读写权限，没有 configure 或管理权限。应用 PG 账号 `mio` 无 superuser/建角色权限，Redis 账号不能 CONFIG 或清库。初始化角色只在空卷首次建立时运行，正常启动不覆盖已有数据。持久化及故障语义见 [PostgreSQL](integrations/postgres.md)、[Redis](integrations/redis.md)、[RabbitMQ](integrations/rabbitmq.md)。

`pnpm infra:status:dev` / `pnpm infra:status:test` 查看状态；`infra:stop:dev` / `infra:stop:test` 停止容器并保留卷。日常恢复使用 up；没有把删卷或业务清库包装成日常入口。备份和版本升级应保留卷及原秘密；本机持久化不等于灾难恢复备份或生产验收。

重启数据库/Redis 前停止该环境应用并确认旧操作结束。按[认证恢复](auth.md#限流存储与恢复)从排清后实际等待 65 秒，再启动应用并复查登录。AOF 不证明最后一个计数已落盘，不能据此跳过等待或加入自动重连。另一环境继续运行。对话域启用后，PG 元数据与 DSH 原生日志成对保留；计算域保留媒体 PG、MQ 卷、Worker journal 及未确认文件和 COS 对象。环境名与实例 ID 不能为了重试随意更换；历史独立 broker 不由这些入口接管或删除。

## 自动化回归与人工数据

两套常驻 PostgreSQL 实例均在同一容器内另建权限隔离的 `mio_regression_test` 与专属账号 `mio_regression`（首次空卷由初始化脚本建立，既有数据卷通过 `pnpm env:init && pnpm regression:init:dev` 或 `regression:init:test` 无损幂等补建，不重置已有密码、不清业务表）。`mio_regression` 无权连接 `mio_dev` 或 `mio_test`；集成测试仅在 `mio_regression_test` 内创建并删除本轮随机 schema。

本地测试分别探测 PostgreSQL 和 Redis 的专用回归通道，每项优先选 `mio-dev`，其次 `mio-test`。缺少对应通道的配置或找不到可达端口时，由用例为该服务启动独立临时进程。选定通道后发生的登录、初始化或权限错误按实际失败报告。测试进程只从 `.env`／`.env.test` 提取专用回归通道配置。入口与显式环境选择见[测试导航](engineering/testing.md#按变更定位测试)。

Redis 常规限流回归复用仅授权 `~mio:regtest-*:*` 前缀的 `mio_regression` ACL 账号；本轮独占 TCP 转发追踪实际 EVAL 键与连接，结束后清理本轮已观察键，释放断言只统计本轮连接。共享回归账号无 `SCAN`／`CLIENT LIST` 权限。全局 OOM 或停进程的 Redis 故障用例使用独立临时进程，可自动识别 `.runtime/redis-build/redis-8.2.11/src/redis-server`。

`pnpm test tests/integrations/rabbitmq-protocol.test.ts` 使用健康的 `mio-dev-rabbitmq-1` 和本机 Docker Unix socket。容器内的管理 CLI 只为本轮随机 `mio-regtest-*` vhost 及 A/B 账号准备拓扑与权限，验证后凭本轮所有权标记与临时密码删除对象，并逐个确认消失。创建回执未知时也核对实际对象；清理失败使测试失败。该用例只连接回环 AMQP，夹具无需读取私有环境文件或人工管理密码。未启动容器时先运行 `pnpm infra:up:dev`。GitHub Actions 使用自己的 RabbitMQ 服务容器。RabbitMQ 生命周期与 Worker 协议替身仍可独立运行。

区分**常规自动化回归**、**开发推进／协议摸底与本地真实业务验收**和**破坏性故障演练**：

- **常规自动化回归（`pnpm test`、`pnpm check` 与 CI）**：覆盖空库首迁、旧结构升级、破坏约束与故障注入，严格使用常驻服务的隔离通道（`mio_regression_test` 随机 schema、`~mio:regtest-*:*` 前缀、临时 vhost 与协议替身）或独立临时夹具，严禁读写 `mio_dev` 业务表与凭据、`mio:dev:*` 键或 `mio-dev` 业务队列，也不因本机存在凭据而自动联网。
- **开发推进、协议摸底与本地真实业务验收（默认放行常驻 `mio_dev`）**：当用户指示推进功能开发、协议摸底（如 Pre-C1）或业务验收时，默认允许直接使用常驻 `mio_dev`（`.env`、已加密落库的供应商凭据、私有测试 COS、`mio_dev` PG、`mio-dev` Redis/MQ 与 `.runtime/dev/{dsh,compute}`）执行单次有界、最小规格的真实外部调用与非破坏增量迁移并保留数据，Agent 无需为读取 `mio_dev` 既有凭据再停下二次索要账号或调用口令。`providers-live.ts`、`conversations-live.ts`、`live-cos-probe.ts` 及 `live-image-loop.ts dev` 模式均先对 `mio_dev` 执行增量迁移，再复用既有账号／凭据或保留的测试账号完成真实业务验证，不再新建即用即删的隔离库，使生成的路由、会话、资产与验证记录直接留在 `mio_dev` 中可查可用。独立 `*-live.ts`／`*-probe.ts` 脚本的显式环境变量开关（如 `MIO_RUN_COS_PROBE=yes`、`MIO_RUN_LIVE_IMAGE=yes`）保留，用作防止普通测试误触发的脚本安全阀，不再解释为需要向用户二次讨口令。
- **三条核心安全底线**：
  - **常规自动化回归离线隔离**：`pnpm test`、`pnpm check` 与 CI 仍严格走隔离通道与协议替身，严禁读取 `mio_dev` 凭据或自动联网；`*-live.ts`／`*-probe.ts` 的环境变量开关继续作为防误触发安全阀。
  - **只读与纯文档不联网**：纯讨论、只读审阅或纯文档编制任务不触发真实外部调用。
  - **单次有界与高敏例外**：真实外部调用须保持单次有界与最小规格，禁止自动无限重试（保留单次生成 POST 审计等防失控机制）；若传入新 `apiKey` 覆盖既有用户凭据、改写影响他人的全局路由、发送真实扣费手机短信、采集需本人扫码配合的真人生物识别信息或执行大额批量付费生成，仍须最小必要触发或由用户明确指定／配合。
- **破坏性中间件／重放故障演练**：如强杀在途执行器与故障重放（使用隔离 generation 场景；旧 `live-image-loop.ts prepare/execute` 已退役）、容器停启探针（`local-environments-live.ts`、`local-brokers-live.ts`）或队列容量告警探针（`live-compute-queue-probe.ts`），因会中断在途进程或触发容器级告警，仍按场景使用显式隔离现场。

Redis 故障测试保留独占夹具，不能对常驻 Redis 执行 OOM、淘汰策略修改或停机。CI 不读取私有环境文件，使用相同 PostgreSQL 镜像版本。改变常驻配置后须重新核对外部条件和实际行为，不能直接复用旧环境的验证结论。

显式现场探针 `node tests/environment/local-environments-live.ts --restart-local-environments` 要求两套中间件已经 up、认证迁移完成且应用已停止。它真实注册同邮箱的独立账号、检查跨环境凭据拒绝、依次重启各套中间件并实际等待 65 秒，验证账号、旧会话和 Redis AOF 数据保留。探针不属于普通测试，会保留账号和 Redis 标记；私有账号记录及日志在 `.runtime/local-acceptance/<run>/`。退出后关闭它启动的应用，中间件继续运行。

MQ 显式探针 `node tests/environment/local-brokers-live.ts --restart-local-brokers` 要求拓扑已初始化、A/B 停止、四个重媒体队列（命令、结果及各自 DLQ）为空且 Worker 无保留任务。它拒绝清理未知数据，检查 A/B 权限及跨环境连接拒绝，保留已确认消息后重复初始化、逐套停启 MQ 并验证另一环境继续收发。它还用不访问 COS 的配置实启空闲 Worker、停启两次并核对 journal 身份；不能据此宣称媒体处理或 COS 已验收。日志在 `.runtime/local-broker-acceptance/<run>/`，退出后关闭探针启动的 Worker 并保留中间件和 journal。自动故障回归须使用单独 vhost/身份或独立实例，不清空人工测试队列。

## 图片生成迁移与切换

先暂停新的图片提交但继续历史查询。对媒体库执行增量迁移，再运行 `node scripts/service/local.ts dev generations-preflight`（或 test）；默认只读，不发送供应商生成请求。它核对旧 PG 状态/outbox、旧图片命令和 DLQ 的消息与消费者、B journal 的未完成项及未确认上传身份，并确认 A 目录可读、可写、可进入且磁盘有可用空间。目录检查不创建文件。目录缺失先创建权限为 700 的专属目录；不自动删除现有内容。

旧 B 的 `partial` 要与 journal 完成记录中的任务、命令和请求数量对账，并逐项核对 PG 已登记产物的原序号、对象键、类型和大小。早期数组载荷需要至少一项能与 PG 核对的实际产物，且所有产物都要一致。journal 缺失、缺少对应终态记录或证据不符时，预检报告 `LEGACY_IMAGE_PARTIALS_UNRECONCILED` 并停止切换。已对账的旧部分结果保留 `partial` 状态，未确认上传仍单独阻断。仅有已确认的完整旧历史或 A 自有任务时，继续核对其余门禁。

本地 dev 的项目负责人明确决定放弃某笔旧 `partial` 的未确认上传后，可用 `node scripts/service/local.ts dev generations-preflight --legacy-partial-disposition <file>` 提交单笔决定。把来源核对和人类决定保存在私有证据中，并将决定存为权限 `0600` 的 JSON 对象。字段包括 `decision` 固定为 `abandon-unconfirmed-upload`，任务、旧命令和上传标识 `jobId`、`commandId`、`index`、`fileId`，旧 SQLite `image_attempts.payload` UTF-8 文本的 `journalPayloadSha256`，以及确认人 `acceptedBy`、时间 `acceptedAt` 和依据 `reason`。预检只为与原 PG `partial` 和旧 journal 完成记录一致的单个未确认上传报告 `acceptedLegacyUpload`。原状态、任务、上传记录和旧 journal 继续保留，其他切换条件照常核对。后续独立业务请求的结果另行关联原决定。

`generations-preflight --probe-cos` 显式在 A 现有 COS 身份范围内写入一个唯一小 PNG，再 HEAD/条件读取并核对原始字节。探针对象保留在报告的唯一键供对账，不自动删除；此选项验证实际写读权限。没有 COS 探针证据的只读预检保持不就绪。旧 unknown、未确认上传/消息、缺失恢复文件或权限不足均阻止切换，不能把失败标为已排空。

预检不停止进程、不消费/清空队列、不接受或重跑任务。操作者逐项处理阻断并确认旧进程已不再发送生成 POST 后，才启动 A 图片执行器。新链路及历史读取验证后恢复接单，再退役图片专用队列和 RSA 密钥；视频队列、B 重媒体 journal、历史任务表及旧恢复原件保留。A 尚无新任务时可回旧版本；存在 A 新任务时先对账，不把任务交旧 B 重跑。

新的 `live-image-loop.ts dev` 只启动 A，并在进程中安装单次生成 POST 审计；入口不配置 RabbitMQ 或启动 B，继续走正式登录、目录刷新、图片 HTTP、资产下载、重启和幂等读取。用户指示推进开发或验收时，默认允许复用常驻 `mio_dev` 既有账号／凭据与私有测试 COS 执行单次有界、最小规格的真实供应商验收（脚本的 `MIO_RUN_LIVE_IMAGE=yes` 环境变量保留为防普通测试误触发的脚本安全阀，不再要求为此二次索要口令），正式验收取证仍须基于干净候选且未执行不算通过；若传入新 `apiKey` 覆盖既有凭据或改写影响他人的全局路由，仍须最小必要触发或由用户明确指定。该入口保留测试用户、业务任务、COS 产物及私有审计证据。

本地 `pnpm start:dev` 在 `MIO_MATERIALS_ENABLED=true` 时自动运行[认证过滤代理](../scripts/service/material-auth-proxy.ts)，仅监听 `127.0.0.1:8080`，向本机 IPv4 回环地址的 `MIO_PORT` 转发，随 A 退出。代理端口占用、与 API 同端口或 API 未绑定 IPv4 回环时启动失败。测试、Worker 和生产启动不自动打开此端口。代理只转发 `GET /api/v1/materials/auth-sessions/{UUID}/launch` 和 `/complete`，不转发 Cookie、Authorization、Origin，不记录 query 或 token，最多 4 个在途请求。

手机验收时由操作者自行将一条 HTTPS 隧道（如 cpolar 的 HTTP 隧道）指向上述代理，关闭流量检查、请求日志和重放。只转发该端口，不公开应用或管理端，不启动其他隧道。把分配的 HTTPS 域名填入后台，不带路径；无须给本地 HTTP 服务另配证书。公网地址需指回创建会话的实例或共享会话库的服务。保存不探测公网连通性，需本人在手机端完成扫码回跳验证。临时域名失效或归还前关闭新建并停用隧道，避免把新会话导向失控地址。

素材文件如需经公网只读拉取，由操作者另行启动[素材文件代理](../scripts/service/material-file-proxy.ts)：`node scripts/service/material-file-proxy.ts` 仅监听 `127.0.0.1:18081`，只接受 `GET /f?key&exp&sig`。对象键限于 `mio/raw`、`mio/derived`、`mio/thumbnails` 下的安全路径，HMAC 有效期最多 600 秒。密钥优先读 `MIO_MATERIAL_FILE_HMAC_SECRET`，否则使用忽略目录中的 `.runtime/dev/material-file-hmac.secret`。`node scripts/service/material-file-proxy.ts mint <https://origin> <cos-key>` 签发短时地址。该代理不随 `start:dev` 自动启动，不改变素材登记使用的 COS 签名，也不暴露登录、管理端或完整 API。

### Worker 观测与调限

新版 A 开始消费遥测前先执行 `pnpm compute:migrate --apply`，确认没有锁超时。旧库即使已有 `inbox.kind` 列，未解除样本对 inbox 的外键仍会阻止心跳落库。再用部署拓扑入口预置 `MIO_COMPUTE_WORKER_INSTANCE_IDS` 中的准确实例。只要配置了该实例清单，A 即使未启用管理后台也会持续消费并保存这些实例的遥测以防队列积压。需要查询与在线动态调限时，A 启用管理后台 `MIO_ADMIN_ENABLED=true`（并按需配置 `MIO_ADMIN_ALLOWED_ORIGINS`），开放 `/api/v1/admin/compute/*` 纯 JSON 接口，统一复用超级管理员会话 Cookie（`mio.admin_session`）与精确 `Origin`，由独立同级前端工程 `mio-admin-web`（「计算 Worker」菜单）访问。PG 按接收时间保留样本 6 小时，执行摘要和事件保留 30 天，调限审计和已投递控制消息保留 90 天。仍待投递的控制及必要审计保留到可安全清理。隔离回归使用本机专属 PG schema 和 RabbitMQ 临时 vhost。更多见[管理后台 HTTP](apis/admin.md)。

升级后，A 启动时及此后每分钟独立清理过期样本和旧心跳 inbox 记录，每类每轮最多 2000 条，跳过锁定行。约 1 小时后复查 `mio_compute_worker_inbox` 中 `kind='sample'` 的积压和 `mio_compute_worker_samples` 中接收时间早于 6 小时前的样本。仍有事件或调限审计引用的 inbox 记录会保留。

#### 跨环境业务联调库同步

普通业务联调只同步 Worker 运行态表的结构。实例心跳、任务占槽历史和调限指令属于各自环境。导出计算服务所在的媒体库时，给 `pg_dump` 逐表添加 `--exclude-table-data`。以下示例以 `public` 为业务 schema，`SOURCE_DB` 和 `DUMP_FILE` 分别指向源库和导出文件。

```sh
pg_dump --format=custom --dbname="$SOURCE_DB" --file="$DUMP_FILE" \
  --exclude-table-data=public.mio_compute_worker_instances \
  --exclude-table-data=public.mio_compute_worker_inbox \
  --exclude-table-data=public.mio_compute_worker_samples \
  --exclude-table-data=public.mio_compute_worker_events \
  --exclude-table-data=public.mio_compute_worker_executions \
  --exclude-table-data=public.mio_compute_worker_limit_changes \
  --exclude-table-data=public.mio_compute_worker_control_outbox
```

- **新建联调库**。恢复后确认这 7 张表为空，完成计算迁移和本机实例配置，再启动本机 Worker，由本机遥测建立运行态。
- **覆盖已有联调库**。排除导出数据不会保护目标表免受删表重建或清空。优先保留本机有效控制态，包括实例期望版本、调限审计和待投递指令。若必须重建，先停本机服务并备份，按实例对账 PG 的 `desired_revision` 与本机 Worker SQLite 的 `worker_observation_state.handled_revision`、已应用版本及命令 ID。需要重置时同步重置两端控制态，避免新指令被当作旧版本拒绝。不要单独改低 `handled_revision` 或删除业务 journal。
- **完整灾备恢复**。导出时取消以上 7 个排除项，保留全部 7 张表的数据，按[数据与恢复](#数据与恢复)与同一环境的 MQ、Worker journal 和未确认文件一并恢复、对账。
