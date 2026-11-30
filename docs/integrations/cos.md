# 腾讯云 COS 使用契约

## 适用范围与接入事实

用户资产和计算结果使用项目独立私有桶，服务端通过固定的 `cos-nodejs-sdk-v5 3.0.0` 接入；A 的源码入口为 [COS 适配器](../../src/integrations/cos.ts)，消费者为[素材登记](../apis/materials.md)、[用户资产](../apis/assets.md)与[计算任务](../apis/compute.md)。此能力不启用公开桶，也不复用旧项目的桶或 Root 凭据。实际桶、最小权限、CORS 和真云行为须在目标环境单独验证。

## 必须遵守的约束

- A 的服务端配置为 `MIO_ASSETS_DATABASE_URL`、`MIO_COS_BUCKET`、`MIO_COS_REGION`、`MIO_COS_SECRET_ID` 和 `MIO_COS_SECRET_KEY`。全部未配置时不注册资产入口，部分配置或缺认证时启动失败。凭据仅从受控环境注入，URL 日志与报告只记录脱敏信息。仓库本地 `dev/test` 的 A/B 使用所选私有环境文件中的一套受限 COS 凭据，对应两项服务实际所需的权限并集。独立部署各自注入符合分工的最小权限身份。对象访问范围随部署和实际读写路径验收。
- 服务使用非 Root 凭据。长期受限 `SecretId/SecretKey` 可直接使用。采用临时凭据的环境额外注入 `MIO_COS_SESSION_TOKEN` 并核对其有效期。本地 A/B 使用同一会话令牌。W1/W2 文本流程无需 COS 会话。
- PUT 使用 5 分钟签名和服务端生成的 `mio/staging/<assetId>`；签名绑定声明长度与 Host，HEAD 仍再次核验实际大小与 ETag。浏览器需对应精准 Origin 的 COS CORS；禁止通配公开权限。签名和请求映射以官方 SDK 和真实 COS 验证为准。
- 资产库前端 ZIP 断流续读使用浏览器直连 GET 的单段 `Range`，要求对象存储返回正确的 206 和 `Content-Range`，并对精确前端 Origin 暴露该响应头。部署前须验证签名是否允许 Range、CORS 是否允许请求并暴露头；缺少支持时客户端中止 ZIP，不交付残包。此处为待验证的集成要求，不代表目标桶配置已满足。
- 按冻结的 ETag 条件复制至唯一 `mio/raw/<assetId>/<attemptId>`，发出禁止覆盖头并以抢占身份条件登记。过期抢占可重试，旧执行者不能更改获胜登记；ETag 是 COS 条件标识，不是防碰撞内容证明。复制成功而登记失败可能遗留孤儿，须保留身份供对账，不得把其当已登记资产。
- 上传在 24 小时后过期；服务启动及之后每分钟扫描最多 100 条属于本服务、已过期且不在有效抢占内的 staging，按生成键逐项删除。离线、积压、失败和活跃抢占会延迟清理，失败稍后重试；不扫描桶、不删除未知对象、已登记 raw 或成品。孤儿 raw 不自动删除。
- 下载只对本人已登记资产签发 5 分钟 URL，并要求 attachment 响应；不持久化 URL，普通下载字节不经 A。桶权限、接口和网络规则不能将临时 URL 或对象键当作用户身份。
- 对话视觉输入和检查经资产服务只读本人 ready 的 original/derived 图片，按完整登记键 HEAD，再以 raw ETag 的 `If-Match` 有界流读取并核对实际长度和 SHA-256；每次重读重新核对归属、状态和键。raw ETag 与 staging 复制源 ETag 各自取值，不能互换。读取取消、大小超限时销毁 SDK 流；非 2xx 与长度不符不能作为成功正文。内存预览不修改 COS 原件，不向 DSH 日志写入字节、签名 URL 或对象键。
- 图片素材登记使用相同条件流读取机制，但独立上限为 20 MiB，绝不把视觉 10 MiB 全局放大；按本人 ready 的 immutable raw/受控 derived 键冻结真实 raw ETag、实际长度与 SHA-256，签名前再次 HEAD 核对该冻结值。供应商专用 `materialUrl` 为固定键签发 600 秒 GET，不含 attachment，继续经 `encodeUrlToken` 编码临时 token；不持久保存签名 URL、不改公开桶。当前长效测试凭据与 STS 的真实剩余寿命分别核验；SDK 签名参数测试不证明任意 STS 部署可用。失败/本地或远端素材删除均保留 COS 原件。
- 任务受理前 A HEAD 本人输入资产并冻结实际对象键与 ETag（视频转码仅限本人 `raw` 原件，图片参考图/编辑允许本人 `raw` 原件或已落库图片 `derived` 键 `mio/derived/<jobId>/images/<index>-<fileId>.<format>`）。收到成功结果后，A 仅 HEAD 当前 attempt 的 derived 键，核对长度、ETag 和 SHA-256 元数据，再在 PG 同时登记 owner 结果资产和终态。A 条件读取冻结图片输入、禁止覆盖地写图片 derived。B 条件读取冻结重媒体输入、禁止覆盖地写重媒体 derived，并按[计算协议](../tasks/compute-service/protocol.md)恢复未知上传。A/B 对原件和成品的授权限于读取、写入和校验。HEAD 核验对象元数据，完整内容校验按协议读取字节。
- B 的统一对象写入点对单路转码成品、[通用媒体任务](../apis/compute.md#通用媒体处理)的全部产物及内部 manifest 固定使用 `private` ACL、禁止覆盖，并发送 `Content-MD5` 和 SHA-256 元数据，不依赖桶的默认对象权限。新写入的 ACL 不会追补旧对象；存量须按精确任务/对象身份及内容核对后单独处理，不能凭签名读回成功推定匿名访问已拒绝。
- [通用媒体任务](../apis/compute.md#通用媒体处理)受理时冻结真实 raw 对象 ETag 和长度，B 使用条件 GET 并流式校验实际字节数。上传结果未知时，保留本地文件，按同一对象键核验长度、ETag 和真实字节 SHA-256。对象仍缺失或摘要无法对账时继续保留该事实。A 读取不超过 2 MiB 的 manifest 并验正文 SHA-256，只对当前 attempt 前缀内的产物逐项 HEAD 核对长度、ETag 和 SHA-256 元数据，再原子登记本人结果。
- A 的 URL 图片结果在受控 HTTPS 连接存活期间边读边写专属持久目录，逐张同步并保存原索引和字节摘要，不将整批下载结果转为 Base64；下载中断保留已同步前缀，已知上游任务仍按原查询次数和期限恢复取回，不重复生成。A 图片结果先保留原始字节到专属持久目录并登记 PG 检查点；COS/PG 对账成功才清理，未知或失败文件保留。图片与音频结果的统一 PUT 固定指定 private ACL，图片结果还携带本地计算的 Content-MD5 供 COS 校验提交内容；成功后由结果采用层执行新对象的一次 HEAD，比较实际 PUT 回执与 HEAD 的 ETag、长度和 SHA-256 元数据，适配器不重复 HEAD。新写入的 ACL 不追补旧图片对象权限。已保存输出和曾尝试对象键的恢复仍按记录身份重新 HEAD；ETag 用作关联标识，不当作 MD5。视频未知上传恢复仍按协议 GET 并流式校验完整内容。
- 资产服务关闭时停止受理新操作和启动新的清理删除，等待在途操作；正常对象调用在本地等待最多 180 秒，关闭时最多再等待 5 秒后停止等待 COS 调用，再收敛操作并关闭 PG 池。SDK 的普通请求不提供取消句柄：本地超时不证明云端请求已取消或进程已退出，晚到复制只能形成未登记对象，晚到清理仅作用于到期 staging；重启后按冻结标识和租约恢复。

### 私有 HLS 读取

Worker 把预览、封面、主/子清单、分片及内部 manifest 按明确的 private ACL 写入绑定当前任务与 attempt 的对象键。A 只通过已登记的当前 attempt 和本人身份读取清单，以冻结 ETag、长度和 SHA-256 校验正文，返回改写后的主/子清单。对同一播放包逐个经验证的 MPEG-TS 对象签发 HTTPS inline GET，请求响应类型为 `video/mp2t`。分片签名按开始时点加 300 秒并有档位上限，具体见[播放契约](../apis/compute.md#私有-hls)。现行音频 inline 签名和可下载资产的 attachment 签名仍使用 300 秒。A 不持久化签名，也不代理分片字节。部署须让 COS CORS 接受实际播放器的精确 Origin 和分片 GET。

### 音频对象的私有访问

配音成品、复刻原件和试听按对象指定 private ACL。签发浏览器音频 PUT 时绑定 `content-length`、`host` 和 `x-cos-acl: private`，客户端使用签发响应的 `uploadHeaders`。COS CORS 须允许准确的客户端 Origin、PUT 及该 ACL 请求头。完成上传时核对本人已冻结的 staging 键、大小和 ETag，然后保证 staging 私有，并将新 raw 对象复制为 private。两份对象身份分别保留。

跨库恢复和试听导入只在本人归属、确定的对象键、期望 ETag、大小及可用内容摘要一致时重用对象，并为已确认的同一对象补齐 ACL。ACL 已为 private 时只读取验证。发起已授权的复刻前，对已完整解码并按冻结 ETag 核对实际字节的本人样本明确私有 ACL。旧上传复制可以缺少 SHA-256 元数据，此时以已独立核实的内容摘要和冻结 ETag 关联同一对象。普通读取沿既有访问契约，权限收窄限定在受理使用或恢复的确切对象。浏览器上传非音频原件继续沿现有签名和对象约定。部署核对实际匿名读取被拒绝且本人短期签名可读取。详情见[资产 HTTP](../apis/assets.md)和[语音 HTTP](../apis/audio.md)。

## 验证入口与变更影响

`tests/assets/assets.test.ts` 使用隔离真实 PostgreSQL、实际插件 HTTP 和受控对象存储替身；`tests/assets/assets-cos.test.ts` 核对 SDK 签名及调用参数。本机隔离测试桶已做小对象 SDK 签名、条件复制、下载和 A/B 分离身份权限正反例；还经真实插件登录入口和 Chrome 以指定 Origin 直传、登记并下载，并确认另一 Origin 的预检被拒。真实 A/B 本机链路与断线恢复也有开发探针。以上均只适用于所测小样本、测试桶和实际候选，不证明生产权限、生产负载或人类接受；已登记测试原件与成品按清单保留。

## 逻辑原件下载签名

[逻辑下载接口](../apis/assets.md#post-apiv1downloadsresolve)在本人活动历史或已验证个人文件位置授权后，使用本地SDK签发300秒原件GET，不HEAD/GET或中转媒体。签名Query绑定response-content-disposition（attachment、ASCII回退与UTF-8 filename*）和response-content-type；expiresAt从实际q-sign-time结束秒生成，STS可能提前失效。旧downloadUrl函数及已有上传/播放签名语义保留。

逻辑名称和MIME由服务端事实决定，文件名有界净化只影响下载展示；COS原件及其元数据不改。授权快照后的签名是短期bearer，无法因源条目随后隐藏而立即撤销；续签须重新核验逻辑身份。部署须允许准确客户端Origin的GET CORS，不能仅凭服务端读取成功或PUT预检通过证明浏览器可读。[下载清单](../apis/assets.md#post-apiv1downloadsmanifest)在同一只读快照中展开完整活动目录，保留空目录和独立副本，按已确认的5000目录/文件节点保护完成路径与已核验摘要预检后，才为所有文件本地签发原件票据；无COS HEAD/GET，不增加服务端ZIP文件或媒体租约。浏览器流式ZIP、续签对账、失败中止和实际解压仍须前后端联合验收。

受控存量摘要核验由 `pnpm asset-integrity:verify --asset-id UUID [--apply]` 显式触发，直接按数据库登记键读取当前原件。先后 HEAD 只核对长度和 ETag，条件 GET 逐块计数并计算 SHA-256；忽略对象自报摘要，不以 ETag 代替内容摘要。该摘要读取复用图片/视频/音频现有 SDK 状态、精确长度、完成回执及取消处理，但不收集或拼接整文件缓冲。默认预览不写数据库，登记冲突不覆盖；摘要核验与下载清单签名的无媒体读取边界分别保留。HEAD 不具备 SDK 取消接口，命令的本地超时或取消会如实报告在途对象调用，不声称已取消云端请求。

## 开发浏览器读取核对与 GC 权限

`pnpm assets:cos:check` 只读检查开发桶；`--apply-cors` 先将完整旧规则备份到权限 0600 的私有文件，再仅为实际开发前端 `http://localhost:4320` 补 GET/HEAD、Range/If-Match 和 Content-Range/Content-Length/Accept-Ranges/ETag 暴露，保留其他规则，不使用通配 Origin。重复调用不重复写入。`--verify-read <精确已有对象键>` 有界读取一个字节并核对预检、206、Content-Range 和 HEAD；`--restore-cors <备份文件>` 可恢复原规则。应用与 Worker 不承担 ZIP 字节中转。

正式 raw 清理与 staging 清理权限分离。当前 GC 运维适配器要求单独受限凭据，权限限定已批准的测试对象键及其具体版本的 HEAD/DeleteObject，不申请全桶枚举或版本删除权限。SDK 的 VersionId 用于原件身份冻结和精确版本删除，未启用版本身份的对象不进入该执行路径。历史原件与安全派生包实际清理仍未放行，须先完成所有消费者与依赖闭包覆盖及精确清单复核。
