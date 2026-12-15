# 私有资产与计算服务设计

本设计承接[本期需求](prd.md)；P3/P4 实施前使用[计算协议 v1](protocol.md)对齐消息和恢复边界。未来单元须在相应 C0 核对依赖后实现，不能把候选写作已部署事实。

## 服务与数据边界

A 保留现有根项目，管理登录、资产归属、任务事实与对外 API；B 位于 `compute/`，只执行明确类型的任务；跨服务数据协议位于 `contracts/compute/`。A 和 B 不导入对方内部源码。P2 按实际目录分别检查类型、构建、依赖方向与未知/重叠归属；仅检查导入文本或目录名称不足以证明隔离。

本期在本机以独立 A/B 进程、真实隔离 PG/RabbitMQ、FFmpeg 和私有测试 COS 验证；真实服务器互联、生产负载和部署验收是后续节点，不作为本机链路交回前置。生产边界需要时再明确并独立取证。

元数据放 Mio 媒体独立 PostgreSQL 域，不能把 DSH 会话或消息队列当作事实表。将任务和 outbox 同事务写入可避免已受理任务未留下待发送记录；消费者仍须以稳定任务和消息身份去重并处理不确定结果。恢复逻辑在 P3 依据实际协议设计，不能把重试等同于恰好一次。

计算任务按 owner 与 requestId 绑定输入摘要：同输入重试返回原任务，异输入冲突；accepted、queued、running、succeeded、failed 的更新需拒绝晚到消息造成的回退。视频配额为每用户 10、全局 500 个未结束任务，必须在并发受理下维持；后续 `image-io-concurrency` 变更将纯网络/对象存储 I/O 的图片任务分流至独立队列 `mio.compute.image.commands.v1`（`image.v1`，Worker 独立图片通道 `prefetch 4` + 同 `jobId` 串行互斥）并分离图片活动配额（每用户 32、全局 1000），详见[图片并发变更](changes/image-io-concurrency/change.md)与[计算协议](protocol.md)。队列满时拒绝新发布并保留已存在消息，outbox 不因发布被拒绝而误记成功。B 视频转码保持串行处理（prefetch 1），FFmpeg 的 `-threads`、`-filter_threads` 与 `-filter_complex_threads` 参数设为 2，不把它们当成进程总线程数或 CPU 硬上限；输入及输出各不超过 1 GiB，单次执行和单次上传对账各最多 60 分钟、最多三次实际执行；保守启动记账可能少于三次实际执行。消费者 ACK 无 broker 收到确认，终态持久及结果确认后的本地清理和重投由 journal 幂等恢复，具体边界见[计算协议](protocol.md)。75 分钟配置已核对，隔离队列以 2 秒验证了取消及重投机制，未作 75 分钟墙钟等待。1 CPU、1 GiB 内存、10 GiB 存储是 RabbitMQ 初始预算，容量与磁盘告警以实测确定。

quorum 队列单节点仍是单点；其默认 delivery-limit 与业务执行次数不是同一计数。P3 计划禁用 broker 的隐式投递上限，由 journal 限制实际执行，毒消息显式进入持久死信并验证保留/排查；有界队列选 reject-publish，发布和消费分连接。需要实测 consumer_timeout、死信可靠投递及资源告警下恢复，配置本身不能证明无消息丢失。

## 资产链路与不可变性

调用方请求上传时只提供文件描述和大小，A 从登录会话取得 owner、生成资产 ID 和临时对象键，签发短期 PUT。上传完成后，A 读取临时对象的大小及 ETag；不匹配或超限时拒绝登记。数据库条件抢占完成操作并持久冻结源 ETag/大小，按该 ETag 条件复制到服务端生成的原件键，再以当前抢占身份条件登记。并发或恢复尝试使用彼此独立、不可猜测的目标，过期抢占的旧执行者不能登记或覆盖获胜原件；未登记的复制残留要能识别和对账，不能混入自动删除已登记原件的规则。客户端仍可能在签名有效期内重传临时对象，条件复制只接受与冻结标识匹配的对象。完成过程崩溃后须有有界抢占恢复，不得把未确认复制当成功；提交成功后再次完成返回相同资产，不再改变已登记内容。ETag 用于 COS 条件匹配，不声称是防碰撞内容证明。

签名 URL 是短期 bearer 凭证，不记录在日志或持久化；查询须重新验证登录和 owner，临时对象不能作为最终资产暴露。24 小时清理只针对本服务持有且已过期的临时键，不扫描或删除桶中其他对象；原件和成品不自动删除。PG 与 COS 不是同一事务，复制后落库失败可能留下孤儿，需要可追踪的键和后续对账，不能声称原子提交。签名 PUT 和声明长度、COS CORS 与复制条件必须用官方 SDK/真实云分别核对；服务端 HEAD 仍是最终大小核验。

## 具体机制取舍

私有桶和短期签名解决长期公开链接及字节经过 A 的问题，代价是配置 CORS、权限和生命周期；现有鉴权下载代理不能满足直传要求。条件复制和独立原件键解决校验后临时对象被覆盖、并发完成覆盖已登记内容的问题，代价是一次服务端复制和孤儿对账；直接登记临时键无法保留不可变性。持久 outbox 解决 PG 提交与发送无法同事务的问题，代价是发布恢复和重复消费处理；直接发消息无法恢复提交后进程退出的缺口。各机制只实现实际消费所需的最小路径，不提前引入通用媒体平台。

## 本机独立产物与启动

A 和 B 各交付一个完整目录。A 由 `@mio/service-a` 装配官方 DSH `0.2.2-rc.1` 宿主和 Mio 插件，B 包含 Worker、共享合同和生产依赖。两端运行 Node 24，B 的媒体基线为 FFmpeg 8.x（含 ffprobe）。完成依赖安装后，从仓库根构建和打包。`MIO_OUTPUT_DIR` 指向绝对输出父目录，`a` 和 `b` 应为尚未创建的目标目录。

```sh
pnpm build
PNPM_CONFIG_INJECT_WORKSPACE_PACKAGES=true pnpm --filter @mio/service-a --prod deploy --ignore-scripts "$MIO_OUTPUT_DIR/a"
PNPM_CONFIG_INJECT_WORKSPACE_PACKAGES=true pnpm --filter @mio/compute-worker --prod deploy --ignore-scripts "$MIO_OUTPUT_DIR/b"
```

B 在独立目录执行 `node dist/main.js check`，仓库内执行 `node compute/dist/main.js check`。该命令不依赖业务配置，直接验证编码器、滤镜、封装器、解封装器、位流滤镜、随包字体、ffprobe 的 `stream_side_data` 与 `packet_side_data`，并用 `-fps_mode passthrough` 处理一帧黑画面。`start` 在打开 SQLite journal 或连接 RabbitMQ 之前也须通过这项 30 秒预检。缺失项写入本地 `missing` 清单，失败退出码为 1，所有队列均不会接入。

外服 B 可在仓库根执行 `docker build -f deploy/compute-worker/Dockerfile .`。该 [Linux x86_64 镜像](../../../deploy/compute-worker/Dockerfile) 用 Node 24.22.2 构建并按上面的 B 命令导出独立产物。运行阶段按固定发布标签和 SHA-256 校验 FFmpeg 8.x GPL 静态包，安装 `ffmpeg` 与 `ffprobe`，以非 root 身份执行 `node dist/main.js check` 后交付。默认命令为 `start`，持久卷应由容器内的 `node` 用户独占。

依赖缓存齐备时可加 `--offline`。pnpm 11 的 `--legacy` 预览曾使 B 的自引用指回工作树。分发时完整复制各产物及其 `node_modules`，确认符号链接的目标都在各自产物内，并从仓库外启动验证。`pnpm deploy` 的依赖元数据可能含构建源路径，安装与重建均在源仓库进行。

同机时，A 和 B 在各自产物目录中启动，使用独立的 `.env`、状态目录和 RabbitMQ 账户，连接回环地址上的 RabbitMQ。跨机时，A 主机只接收 `a/`，B 主机只接收 `b/`，跨机 RabbitMQ 连接使用内网 `amqps://` 地址和 TLS。产物含 `sharp` 等原生依赖，应在与目标操作系统及架构匹配的环境构建。PostgreSQL、DSH 和启用时的 Redis 配置归 A，B 的基础设施配置仅需 RabbitMQ、COS 和自身持久目录。

先准备隔离 PostgreSQL、独立私有桶和 A/B 各自的 RabbitMQ 身份。在干净的进程环境中，分别通过 `MIO_A_ENV` 和 `MIO_B_ENV` 指定仅运行身份可读的环境文件绝对路径。A 额外设置 `MIO_COMPUTE_ENABLED=true`、`RABBITMQ_URL`、`MIO_COMPUTE_BROKER_USER` 和 `MIO_COMPUTE_EXPECTED_RESULT_USER`。参见[认证底座](../../auth.md)、[COS 契约](../../integrations/cos.md)、[RabbitMQ 拓扑及独立身份](../../../deploy/rabbitmq/README.md)和 [Worker 说明](../../../compute/README.md)。

部署时，`MIO_OUTPUT_DIR` 指向接收端的产物父目录。核对 A 的目标数据库及运行身份后，在 `a/` 目录调用插件的 `dist/tools/scripts/service/migrate-*.js` 执行所需增量迁移。每次 `--apply` 都会写入目标数据库。

```sh
cd "$MIO_OUTPUT_DIR/a"
MIO_A_PLUGIN="$PWD/node_modules/@mio/plugin"
node --env-file="$MIO_A_ENV" "$MIO_A_PLUGIN/dist/tools/scripts/service/migrate-auth.js" --apply
node --env-file="$MIO_A_ENV" "$MIO_A_PLUGIN/dist/tools/scripts/service/migrate-assets.js" --apply
node --env-file="$MIO_A_ENV" "$MIO_A_PLUGIN/dist/tools/scripts/service/migrate-compute.js" --apply
```

A 的环境文件配置了 `MIO_CONVERSATIONS_DATABASE_URL` 时，在同一终端追加对话迁移。

```sh
node --env-file="$MIO_A_ENV" "$MIO_A_PLUGIN/dist/tools/scripts/service/migrate-conversations.js" --apply
```

迁移成功后，用 `MIO_DSH_HOME` 指定 A 独占的 DSH home 绝对路径，在同一终端准备 Profile 并启动 A。

```sh
node "$MIO_A_PLUGIN/dist/tools/scripts/service/prepare-profile.js" "$MIO_DSH_HOME" "$MIO_A_PLUGIN"
DSH_HOME="$MIO_DSH_HOME" DSH_AGENTS_HOME="$MIO_DSH_HOME/agents" \
  node --env-file="$MIO_A_ENV" ./node_modules/@deepseek-ai/dsh/lib/bin.js --profile mio
```

B 的每个实例使用独立且稳定的 `MIO_COMPUTE_INSTANCE_ID`，其 `MIO_COMPUTE_DIRECTORY` 由该实例独占，保存 SQLite journal 和待恢复文件。首次建立目录时，在 `b/` 下运行一次 `node --env-file="$MIO_B_ENV" ./dist/main.js init`，随后用同一实例身份和原目录启动 B。

```sh
cd "$MIO_OUTPUT_DIR/b"
node --env-file="$MIO_B_ENV" ./dist/main.js start
```

协议变更先升级 B 并确认能力，再升级 A。停止或回滚时保留 PostgreSQL、RabbitMQ、DSH home、journal 和 COS 数据。具体候选仍须分别通过迁移、独立实启、完整链路和人类审阅。

## 可观察结果

资产测试通过实际登录、HTTP、真实隔离 PG 和受控 COS 边界观察两个用户隔离、错误、过期、重复及并发；明确记录替身不能证明真实云权限、签名、CORS 和服务行为。完整链路还需独立 A/B、真实消息和 Worker、真实私有桶及人类接受；各项结果和候选分别保留。

本期验收与延期边界以 [PRD](prd.md#本期验收与延期项) 为准。正常视频业务验收聚焦 5 分钟以内（含 5 分钟）；现有 30 分钟保护及已完成的拒绝观察保留，更长视频的进一步验证后置。四组承载性能长窗口及其专用准备待目标环境明确后再执行；本期继续验证断线／重启、重复与失败恢复、配额及满队列拒绝、权限和资源约束。保留已有 CORS 与恢复原件，按当前差异增量复核；不能由功能或缩时故障观察推导长视频完整能力、服务器容量、高负载延迟、长期稳定性或单节点高可用。
