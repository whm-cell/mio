# 基础设施与外部集成契约

本目录维护项目已采用的依赖使用约束和有依据的使用经验，供业务需求直接引用。覆盖存储服务、本地执行工具、模型能力与外部供应商，按实际接入逐步建立正文；当前已整理的契约见下表。返回[资料导航](../index.md)。

| 使用场景                                             | 现行契约                                                                                                                                       | 实际接入入口                                                                                                                                                      |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 使用 PostgreSQL，调整驱动、连接资源或隔离测试        | [PostgreSQL](postgres.md)；认证配置与迁移另见[认证底座](../auth.md)                                                                            | [认证服务](../../src/auth/service.ts)、[认证迁移](../../scripts/service/migrate-auth.ts)、[测试数据库](../../tests/support/auth-database.ts)                      |
| 使用 Redis，调整连接、命令、资源策略或首个限流消费者 | [Redis](redis.md)；业务规则见[认证底座](../auth.md#限流存储与恢复)                                                                             | [公共资源](../../src/integrations/redis.ts)、[认证消费者](../../src/auth/rate-limit.ts)、[插件装配](../../src/plugin.ts)                                          |
| 用户万联目录发现、固定出站与凭据隔离                 | [OneLinkAI](onelink.md)；业务规则见[供应商配置](../providers.md)                                                                               | [目录客户端](../../src/integrations/onelink/models.ts)、[用户服务](../../src/providers/service.ts)                                                                |
| 用户私有资产直传、条件复制与下载                     | [腾讯云 COS](cos.md)；用户入口见[资产 API](../apis/assets.md)                                                                                  | [COS 适配器](../../src/integrations/cos.ts)、[资产服务](../../src/assets/service.ts)                                                                              |
| 手机验证码真实短信发送                               | [腾讯云短信](tencent-sms.md)；业务规则见[认证底座](../auth.md)                                                                                 | [短信适配器](../../src/integrations/tencent-sms.ts)、[认证插件](../../src/auth/phone.ts)                                                                          |
| 微信网站应用登录与显式绑定                           | [微信网站应用](wechat.md)；HTTP 行为见[认证契约](../apis/auth.md)                                                                              | [微信适配器](../../src/integrations/wechat.ts)、[认证插件](../../src/auth/wechat.ts)                                                                              |
| 管理后台按字段回填模型路由，OneLink 优先、官网补足   | [模型字段自动回填](model-autofill.md)；接口见[管理后台契约](../apis/admin.md#post-apiv1adminmodelsautofill)                                    | [字段合并](../../src/integrations/model-autofill.ts)、[官方文档解析](../../src/integrations/input-formats.ts)                                                     |
| 万联 OneLink 第三方登录配置、注册与授权回调          | [万联 OneLink SSO](onelink-sso.md)；管理入口见[管理后台契约](../apis/admin.md)，C 端入口见[认证契约](../apis/auth.md#post-apiauthonelinkstart) | [SSO 集成](../../src/integrations/onelink/sso.ts)、[管理服务](../../src/admin/service.ts)、[认证插件](../../src/auth/onelink.ts)、[插件装配](../../src/plugin.ts) |

DSH Agent/Session/原生持久化的采用与约束见 [DSH 内核](dsh.md)，实际入口是[受控内核](../../src/dsh/kernel.ts)和[正式 Profile](../../cordis.patch.yml)。

计算服务的消息拓扑、A/B 权限、环境归属与持久化见 [RabbitMQ 契约](rabbitmq.md)，实际入口是 [A 集成](../../src/integrations/rabbitmq.ts)、[Worker 集成](../../compute/src/adapters/rabbitmq.ts)，本机运维见[常驻环境](../local-environments.md)。

Redis 的需求与采用决定见[接入 PRD](../tasks/auth-rate-limit-redis/prd.md)，结果接受仍沿所属成果入口核对。FFmpeg 和后续供应商协议随实际接入扩展，不预建空页面或目录。

## 内容与职责

每份契约按以下四类内容组织，只有实际适用的内容才展开：

- **适用范围与接入事实**：已采用版本及其依据、实际入口、当前消费者与能力边界；区分项目已采用内容和上游可提供的能力。
- **必须遵守的约束**：配置、资源归属、生命周期、错误与副作用，以及适用的依赖边界；给出实现、检查或人工审阅入口。
- **使用经验与适用条件**：注明适用版本、场景、依据和限制，优先链接现有实现与测试；推荐做法不自动成为所有业务的硬性要求。
- **验证入口与变更影响**：实际验证方法、哪些变化影响已有消费者，以及尚未覆盖的范围。

集成专属的公共使用约束在本目录唯一维护，共同工程规则引用原权威页，业务规范直接引用适用契约。业务数据模型、授权、限流规则、缓存失效、产物规格和业务结果由相应业务规范维护；文档集中不改变运行时模块归属，也不要求不同依赖共用一个接口。模型能力契约与具体供应商契约按实际协议划分，共同行为引用、供应商差异保留，不因接口外形相似就认定行为一致。

## 读取与维护

任务沿实际调用关系选择适用契约，包括通过适配器间接使用的依赖；读取和声明方法见[任务建档](../coordination.md#关联并建立当前记录)，变更关系与验证沿[三方对账](../coordination.md#交回与下一步)。导航不等于已经读取，目录和工具不能自动发现全部业务依赖。

采用新依赖时，在首个实现切片的验证前形成必要契约及消费者引用。尚未采用的方案继续保留在所属 PRD 或设计提案中，不写成现行约束。任务结束不搬迁契约页；后续变更更新同一权威正文，已失效经验及时修订或删除，历史由 Git 和接受记录追溯。

本目录属于公共规范，使用现有文档检查、源码边界检查和 `norms-review`。不登记为各 PRD `documents.json` 中的任务资料，不另建状态、进度或契约注册表；检查通过不能代替适用性、遗漏依赖与消费者行为的审阅。
