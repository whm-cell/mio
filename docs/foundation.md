# 插件服务底座

## 当前范围与来源

本仓库是 TypeScript 后端 service，通过固定版本的 DeepSeek Harness（DSH）公开插件接口逐步积累后续业务所需的公共能力，不包含前端 UI，也不以旧 Python 行为替代需求。未来客户端与独立管理控制台（如 `mio-admin-web`）通过公开服务接口消费能力；必要的调试与管理前端可另建同级独立项目，不成为本服务构建或验收的硬依赖。

当前底座提供基础 HTTP 探针、受保护的能力查询，以及可配置的账号认证与持久会话；认证配置、迁移、模块职责和业务验证边界在[认证底座](auth.md)维护，数据库驱动、资源约束与隔离测试按 [PostgreSQL 使用契约](integrations/postgres.md)查询。外部行为按[API 领域规范](apis/index.md)查询。工程护栏、任务协调和正式插件产物检查随仓库提供。

业务接口按 [HTTP API 领域导航](apis/index.md)展开。[本地对话服务](conversations.md)维护用户归属、多轮、持久回执、历史和 SSE、取消、恢复，以及受控的图片和音频工具。[语音 HTTP](apis/audio.md)维护标准配音、声音复刻和作品查询。实际接受范围与限制见各 PRD 的成果入口。真实模型、联合验收和生产就绪各有单独证据。

[用户万联配置](providers.md)维护凭据、动态目录、稳定模型身份、用途偏好与适配声明；出站职责沿[OneLinkAI 集成](integrations/onelink.md)。文本选择、图片和音频工具桥接、请求去重与持久化分工沿[对话规范](conversations.md)，具体开发安排与接受结果从[万联 PRD](tasks/onelink-integration/prd.md)与 [Agent 工具 PRD](tasks/onelink-agent-tools/prd.md) 进入。领域细则在对应页面维护，目录成功不代表全部协议或真实业务已接受；根级与非授权 Agent 工具策略继续默认全拒绝，全局能力探针 `tools` 保持为空。

需求、安排和未采纳设计从[任务资料](tasks/index.md)进入；已接受范围从[成果索引](tasks/index.md)查找。历史接受只绑定当时受验候选，不代替当前源码、业务验收或生产证据。

## 结构决定

| 对象          | 决定       | 理由和边界                                                                                 |
| ------------- | ---------- | ------------------------------------------------------------------------------------------ |
| 官方 DSH      | reuse      | 使用已发布 `0.2.2-rc.1`；参考源码提交 `66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db`，不改上游 |
| mio 插件包    | create     | 单个 ESM TS 包，使用 Profile/Bundle 装载；不维护第二套 Agent 循环                          |
| HTTP 处理     | create     | 基础探针/能力与认证各按领域规范处理；DSH 路由适配集中于插件入口                            |
| 账号认证      | create     | 已提供注册、登录与持久会话，具体运行契约见认证底座；登录状态不代替项目资源授权             |
| 项目/素材模块 | unresolved | 等具体业务需求后确定模块与数据归属，不创建空层                                             |
| 对话服务      | create     | 用户归属的本地测试范围，独立 PG 元数据 + 官方 DSH/JSONL；模拟验证与真实模型接受分别判定    |
| 生成任务      | unresolved | 等具体业务需求明确外部副作用与恢复，不作为近期对话服务的前置                               |

Foundation 子域的导入方向是插件入口 → 基础 HTTP，基础 HTTP 与认证 HTTP → [共同响应原语](apis/index.md#运行时公共能力)，响应原语 → 运行时独立契约；响应原语不依赖认证或装配入口。认证配置与身份、装配、持久化和生命周期按[认证底座](auth.md)维护。插件入口与有界 `src/dsh/` 适配目录可以导入 DSH/Cordis；内核生命周期与持久化按 [DSH 集成契约](integrations/dsh.md)维护。测试可使用公开 DSH API 验证集成；运行时不得导入测试与开发脚本。跨包只使用发布的接口，不导入上游源码或其内部产物。

A/B 共享 `@mio/foundation` 的六个显式子入口：`logging`、`errors`、`http-status`、`time`、`identifiers`、`hash`；没有根工具箱。日志按行输出 JSON，事件、服务和组件是代码中的固定标签，requestId、jobId、attemptId、messageId 默认仅允许小写 UUID v4。同步生图提交失败事件可使用经校验的上游请求 ID 关联供应商诊断，字段见[图片提交契约](apis/compute.md#post-apiv1computeimages)。日志不序列化正文、凭据、Cookie、签名地址或异常，输出失败不改变业务结果，标准输出背压时丢弃新日志直到恢复。这是尽力而为的应用日志，不是持久审计记录。领域错误码和恢复责任仍在各领域。时钟区分可持久墙钟与仅限进程内期限的单调钟；Redis 和数据库保留各自服务端时间。请求字节读取仍属 A 内部，消息协议和流式媒体摘要不依赖本库。

运行实例使用显式、独立的 `DSH_HOME`。Profile 装配 HTTP、受控 Agent、Session、驱动、原生 JSONL 持久化、工具注册及原生执行器。明确配置的模型通过官方适配运行。根及每个 Agent 的单调守卫默认拒绝全部工具。本人 BYOK 和图片计算桥就绪时，活动轮次可调用固定的三个生图工具。本人 BYOK、视觉路由和资产桥就绪时，活动轮次可只读调用 `inspect_image_asset`。

音频工具仅在 `purpose="audio"` 的活动对话、当轮有效的本人 BYOK 聊天绑定和音频桥同时就绪时开放。六个工具为 `list_audio_models`、`list_audio_voices`、`select_audio_voice`、`submit_audio_job`、`clone_audio_voice` 和 `get_audio_job`。一轮最多提交一笔配音或复刻。换音色按会话的已确认选择更新，当轮样本授权随该轮使用。工具受单轮调用和模型步数预算约束。轮次结束或 fiber 卸载立即撤销授权。新增允许工具时明确身份、输入、资源归属和副作用，并验证实际执行链。

## 已采用规则与验证

| ID          | 来源/触发                                   | 约束与执行方式                                                                                                               | 验证入口                                                           |
| ----------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| BASE-01     | 已确认 TS 插件路线；依赖/构建变更           | 固定 DSH 版本与锁文件；严格 TS、lint、格式与构建阻断                                                                         | `pnpm check`                                                       |
| BOUNDARY-01 | 上游升级与独立前端需求；源码变化            | 用 TS 解析和模块解析检查边界、循环依赖；未分类源码阻断                                                                       | `pnpm guard`                                                       |
| ACCESS-01   | 云端服务能力限制；接口/插件配置变化         | 最小 API 身份校验；根级/非授权默认无工具权限，按用途、当轮身份、白名单和预算放行受控图片与音频工具；实际执行链验证拒绝与边界 | `pnpm test <范围>`、`pnpm test:smoke`                              |
| LIFE-01     | 独立服务部署；加载/关闭变化                 | 正式 Profile 装载产物；就绪需插件成功；关闭释放端口与路由                                                                    | `pnpm test <范围>`、`pnpm test:smoke`                              |
| DOC-01      | 公共资料可独立接手；文档/索引变化           | 公共本地链接有效；不依赖个人目录；禁止跟踪凭证/运行数据                                                                      | `pnpm guard`                                                       |
| WORK-01     | 团队明确采用每人独立工作记录；任务/交接变化 | 本地任务按目标分页读取；正式证据绑定干净提交与当前契约，公共成果可无作者记录读取，公共 CI 不读取私人记录                     | `pnpm work check <task>`、`pnpm test <范围>`                       |
| SHAPE-01    | 维护成本；TS 源码变化                       | 报告文件/函数长度、嵌套与分支复杂度信号，人工按职责判断；无通用行数硬上限                                                    | `pnpm guard` 输出与代码审阅                                        |
| QUALITY-01  | 已确认算法与公共函数审查需求；源码任务      | verify 执行算法成本、未使用公共函数/方法与未复用实现审查；交付核对必需项、当前候选原件与结论，不自动判定算法优劣             | `pnpm work context <task> verify`、`work evidence`、`work deliver` |
| NORMS-01    | 交回前三方关系；开发成果及适用维护          | plan.norms 与 norms-review 对账需求／方案、规范和旧接受；绑定实际候选与剩余决定，维护不造 result                             | `work evidence`、`work deliver`                                    |

DESIGN-OVER-001 已采用为人工 review/report 规则：新增机制先说明真实失败模式、代价、最小替代与收益；不用行数、目录或脚本通过替代设计判断。UI-INFO-001 仍是候选，本仓库没有 UI 时不适用。

源码边界、AST 支持、编译覆盖与指标口径按[源码与依赖护栏](engineering/source-guardrails.md)维护；协调工具的记录、候选、质量审查和写入保证按[工具实现边界](engineering/work-tooling.md)核对。操作方法见[协调协议](coordination.md)，不在总览复制每轮实施经过。

BOUNDARY-01 同时覆盖[Foundation 原语定向防回退](engineering/source-guardrails.md#foundation-原语定向防回退)：service 生产代码的 UUID／系统当前时间明确形式由 `pnpm lint` 阻断并引导至公开入口；合法日期解析、加密／字节摘要和其他源码角色保留。HTTP_STATUS、sha256Utf8、sha256Bytes、ApplicationError 的复用及未承诺的数据流由 QUALITY-01 的 reuse 维度审阅。

## 验收与限制

- 核心：格式、类型、lint、护栏、测试、构建均成功；打包产物通过官方 `dsh --profile mio` 启动；受保护查询可用；正常停止后同一端口可再次绑定。
- 必要保障：缺少认证配置不可就绪；错误凭据、未知路径/方法与不允许的 Origin 被拒绝；真实工具函数在守卫下不执行；插件卸载撤销路由与守卫；结构/文档违规样例返回非零。
- 环境：Node 24（至少 24.9）、pnpm 固定版本、隔离的临时 DSH_HOME；没有生产数据、真实模型或收费供应商。源码导出可运行检查并显示 Git 索引未验证。普通 checkout 和链接工作树必须能读取 Git 索引，禁止跟踪已声明的私有和生成目录。
- CI 文件只代表已接入配置；没有远端运行和分支保护证据时，不声称远端门禁已生效。

当前验收标准见 [验收入口](acceptance.md)，已接受开发成果通过 [PRD 成果索引](tasks/index.md) 定位。护栏维护与实验、个人执行状态、每轮结果及原件在各自 `.work` 维护，不在公共文档按日期追加。接口状态见 [API 约定](api.md)，日常命令见 [README](../README.md)。

## 下一步与维护触发

正常任务从[资料导航](index.md)定位当前 PRD 与受影响契约，运行相关检查。DSH 升级、接口/权限/持久化边界变化、模块归属变化或现有护栏漏检时，增量更新对应规则和合法/违规样例，不重新初始化。文档新增、拆分或迁移时同步权威入口与链接，并登记实际遵循的子文档到 sources。

参考来源：DSH `dsh-v0.2.2-rc.1` 的 `docs/architecture.md`、`packages/host/webserver/README.md`、`packages/core/tools/README.md`、`packages/boot/app-boot/README.md`。版本与公开包接口一起验证；上游源码仅是参考资料。
