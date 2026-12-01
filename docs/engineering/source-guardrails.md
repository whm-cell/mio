# 源码与依赖护栏

[底座规则总览](../foundation.md#已采用规则与验证)。本页维护检查器的覆盖口径、依赖约束与维护验证；普通文档任务无需展开。

提示词原语目录 src/prompts/ 使用单向依赖白名单（PROMPTS_DEPENDENCY）：仅允许非受限 Node 内置模块、@mio/foundation/* 的已登记公开入口、同目录源码及精确的 src/providers/contracts.ts。检查复用 AST 导入／导出、类型查询、字面量动态导入与模块解析，按真实目标识别本地别名和符号链接；基础库的导入名须与解析后的公开入口一致。框架包、pg、src/dsh/、src/conversations/、src/generations/ 及其他业务目录均不获准，第三方普通包也不在白名单内。既有 DSH、适配器与受限 Node 能力规则继续独立执行。本规则约束依赖方向，不是任意运行时 I/O 或提示词语义的沙箱；确定性与素材隔离由 tests/prompts/ 行为测试核对，合法与违规依赖见 tests/harness/guardrails.test.ts。

开发模块的 `developmentDependencies` 按源码根声明：护栏／任务协调只导入 `scripts/harness/` 内部模块；服务工具可导入自身模块、常规部署所需的精确配置与 schema，以及共享计算合同的构建公开类型入口。离线旧数据迁移可复用逐文件登记的生产契约及业务写入原语。此依赖清单按 `scripts/service` 源根审查，见 [harness.config.json](../../harness.config.json) 中的 `developmentDependencies`。动态目录的受控部署导入另精确允许 `src/providers/store.ts`、`contracts.ts`，由存储入口统一完成归属、版本和声明校验，导入程序自持并关闭该域池；试听导入仅额外允许 `src/audio/jobs/asset-outbox.ts`，在既有音色绑定事务中登记持有事件。不开放整个业务目录、`catalog.ts`、`service.ts` 或通知 outbox。总检查入口可组合各自命令。开发角色不等于职责边界，类型、重导出和别名解析后的越界均受核对；静态规则不是任意子进程或网络副作用沙箱。

认证包的生产导入限定于 `src/auth/`；PG 驱动另允许精确的 `src/conversations/store.ts`、`src/conversations/schema.ts`、`src/providers/store.ts`、`src/providers/schema.ts`、`src/assets/store.ts`、`src/assets/schema.ts`、`src/compute/transcode/store.ts`、`src/compute/schema.ts`、`src/compute/media/schema.ts`、`src/compute/media/store.ts`、`src/compute/observability/control.ts`、`src/compute/observability/queries.ts`、`src/compute/observability/schema.ts`、`src/compute/observability/store.ts`、`src/compute/database.ts`、`src/compute/capacity.ts`、`src/generations/image/store.ts`、`src/generations/video/store.ts`、`src/generations/video/execution-store.ts`、`src/generations/schema.ts`、`src/generations/transaction.ts`、`src/materials/store.ts` 与 `src/materials/schema.ts`、`src/materials/auth-store.ts` 与 `src/materials/auth-schema.ts`，不放开整个业务目录。认证包和数据库包分别按导入名称、解析包身份及真实归属判定，PG 身份不能豁免同时识别出的认证身份。常规部署与离线旧数据迁移使用 `developmentDependencies` 精确登记的目标文件。认证内部池和护栏模块在该清单的权限范围之外。合法 PG/部署别名及临近非法目录、type-only、跨职责反例进入 `tests/harness/guardrails.test.ts`。

PG 驱动另精确允许资产库的 `src/asset-library/schema.ts`、`store.ts`、`history-store.ts`、`history.ts` 和 `references.ts`，以及个人库的 `src/personal-library/schema.ts`、`store.ts`、`listing.ts`、`tree.ts`、`operations.ts`、`saves.ts` 与 `upload-store.ts`：独立池/结构检查归资产库存储入口，个人库复用该池，历史、引用与子树操作直接接收调用方同库 `PoolClient`。个人库按列表查询、祖先/有界展开、原子子树写入和保存来源查询分开实现；不将 PG 权限授予整个目录。`http.ts`、`service.ts`、邻近文件和邻近目录仍不允许导入 PG；数据库别名与冒充 PG 的认证包按真实身份核对，正反例沿 `tests/harness/guardrails.test.ts`。资产库和个人库的常规结构部署使用各自精确登记的 schema 依赖。

漫剧的 PG 权限仅授予 `src/drama/schema.ts`、`store.ts`、`database.ts`、`projects.ts`、`references.ts`、`script-workspace.ts`、`script-publish.ts`、`tasks.ts`、`subjects.ts`、`subject-media.ts`、`subject-tasks.ts`、`subject-images.ts` 和 `subject-copy.ts`：schema 只读启动检查与显式迁移；store 持有独立媒体库池，database 复用既有短事务与资产 owner 锁；projects 的插入原语接收同库 `PoolClient`；references 将稳定位置增释委派给统一资产库；D2 的三个适配文件分别维护工作区修订、原子结构发布和任务受理/结算；D3 的五个适配文件分别维护主体聚合、候选/参考、结构化受理/结算、生图领域进度与复制快照。其他漫剧文件经该存储边界访问数据库，HTTP/service、任务执行编排、提示词编译、对话绑定、邻近文件和邻近目录不获 PG、认证或 DSH 权限。常规漫剧结构部署使用精确登记的 schema 依赖。type-only、数据库别名与冒充 PG 的认证包正反例沿 `tests/harness/guardrails.test.ts` 验证。实际身份、归档持有与迁移行为见[漫剧 API](../apis/drama.md)。

个人上传职责分别为：`http.ts` 单次解析批量数量、后缀/MIME/字节和未知字段；`upload-store.ts` 复用资产库池维护薄绑定、同库发布、取消行锁及确切孤儿定位；`upload-media.ts` 纯 sharp 图片轻量解码与音视频前缀魔数核验；`uploads.ts` 收敛生命周期及账号在途工作。只有精确的 `upload-store.ts` 获 PG 权限，媒体核验与服务入口不获 PG 或 COS SDK 权限；正反例覆盖邻近文件、别名与冒充 PG 的认证包。新增 TS 自动进入既有 src/tests 分类、类型检查与构建，不为新目录形状放大权限。`tests/asset-library/uploads.test.ts` 使用隔离 PG 与受控 COS 替身；`personal-library-live.ts` 仅在 `MIO_RUN_LIVE_PERSONAL_LIBRARY=yes` 时读取常驻凭据并执行有界真实探针，不由常规 test/check 自动触发。脚本中的真实传输和替代传输边界必须随观察原件披露，不能把本地替身通过冒充真云或浏览器验收。

根服务 A 的生产源码仅允许 `src/integrations/cos.ts` 导入 COS SDK。开发工具中唯一获准直接导入 COS SDK 的文件是 `scripts/service/legacy-migration/cos.ts`，用于离线旧数据迁移向正式原件键执行带禁止覆盖条件的 PUT，并复用生产适配器的 HEAD 校验。B 的精确适配器按下述多项目声明约束。检查按导入名称、解析包身份和真实归属识别。类型、别名及邻近非法文件反例见同一 fixture；运行权限仍由 COS 凭据、桶策略与实际测试保证。

正式 Profile 薄入口 `src/profile.ts` 可指向 `src/plugin.ts`，用于在不改变独立插件装载条件的前提下声明内核依赖；其他生产模块不得依赖这两个入口。AST 检查解析后的导入和重导出，合法组合边与业务、邻近模块的反例由 guardrail fixture 覆盖。

Redis 驱动包的生产导入只允许 `src/integrations/redis.ts`；开发工具也不能直接或通过本职责内 helper 导入 Redis 驱动。公共 Redis 不反向依赖消费者、插件、脚本或测试，只允许独立公共契约作为本地依赖；插件和认证可消费公共资源，迁移工具仍由已有 developmentDependencies 禁止导入该运行模块。AST 与包归属解析覆盖类型导入、重导出和别名；真实 Redis 测试夹具允许导入驱动。新增文件继承 `src` / `tests` 既有分类、类型检查与构建范围，不为目录形状新增冗余配置。这是静态导入边界，不能拦截任意宿主子进程或网络副作用。正反例见同一 guardrail fixture。

共同请求模块 `src/http-request.ts` 限定依赖 `node:http` 和基础库的 `errors`、`http-status`；共同响应模块 `src/http-response.ts` 限定依赖 `node:http`、基础库 `identifiers` 与解析后指向 `src/contracts.ts` 的本地模块。基础库导入名与解析目标须对应同一个已登记入口，不能借别名指向另一公开入口。业务模块、认证、插件入口、其他包和开发脚本均不可作为其依赖；正常业务消费者可导入这两个原语，无需登记消费者。现有 AST 导入/导出采集与模块解析统一检查 type-only、重导出、类型查询、别名和字面量动态导入，分别报告 `HTTP_REQUEST_DEPENDENCY` 与 `HTTP_RESPONSE_DEPENDENCY`；合法和违规场景在同一 guardrail fixture 验证。此规则检查模块方向，不是对 Node 包内符号的数据流沙箱；公开符号及真实消费者继续由 quality-review 核对，不据此宣称全部 `src` 内部方向均已隔离。

已登记的 TS 文件还必须进入类型检查配置；生产 TS 必须同时进入构建配置。新增根目录仅登记归属不足以通过，检查器会对账编译器实际匹配的文件集合。

源码根中的 Markdown 须显式进入 `documentRoots`，例如 `tests/README.md`；它仍参与文档链接核对。正式候选是干净的 Git 提交与任务契约修订号。该文档声明不豁免其他扩展名，也不代替 TS 分类与编译覆盖。

私有 `.env` / `.env.*` 不得进入源码清单或 Git 提交。唯一例外是仓库根的公开 `.env.example`：须在 `configurationFiles` 登记，且不能是符号链接；模板只放占位值，真实秘密留在忽略的私有文件。

多项目使用 `harness.config.json` 的 `projects` 具名对象：每项声明 `kind`（`service`、`contract` 或 `library`）、`packageRoot`、`sources`、`typecheck` 和 `build`。根服务的 `packageRoot` 为 `.`，且现有 `src` 只能归属根服务；其他生产根须在 `sourceRoots` 中登记并唯一分配给一个项目。项目的配置路径各自独立，源码根不得重叠，也不得与生成或私有排除路径重叠；未知 role、重复 JSON 键、越界路径及未声明的生成目录显式失败。未配置 `projects` 时仅支持现有 `src` 单生产根，不因出现第二个目录自动推断项目。

每项 `typecheck` 和 `build` 指向本项目真实 TypeScript 配置；对应生产文件须进入各自配置的文件集合，其他项目生产文件不得作为其显式编译根文件，本项目测试仍可进入类型检查。构建还须能生成运行代码、使用已登记的生成目录。生产导入按类型和构建两套配置解析，避免两者别名指向不同内部模块。此处核对配置与输入，不执行编译或证明产物存在；根入口仍须实际执行每个项目的类型检查和构建，并单独验证产物。

根类型检查和构建先构建共享基础库与合同，再检查或构建 A 与 B；基础库构建清理旧输出。A 的 `dist/tools` 额外编译auth、assets、compute、generations、providers、materials 迁移及供应商路由导入入口及 profile 准备入口，使仓库外产物可初始化和装载；这些工具仍遵守其源码的 developmentDependencies，A 生产模块不反向导入工具。只编译本期实际需要的入口，其他业务域仍使用原有迁移方式；产物和数据库变化需实际验证。

服务只能依赖自身源码或 contract 的已声明公开入口，contract 只能依赖自身项目，不能导入其他服务或 contract。普通外部校验包仍可使用，但静态包边界不证明依赖纯净或没有副作用。contract 用 `publicEntries: [{"source":"contracts/compute/src/index.ts","export":"."}]` 将受审源码入口关联其 `packageRoot/package.json` 的 `exports`；运行条件须选择该入口编译得到的 `.js`，类型条件须选择对应 `.d.ts`。当前只支持按声明顺序选择 `types`、`node`、`import`、`default` 条件，不支持条件数组或其他条件；构建后应实际加载包验证。解析目标即使被 TypeScript 标记为外部包，也按真实路径及包身份识别本仓库项目；生成的 `.d.ts` 不代替源文件覆盖。

服务也可使用 library 的已登记公开入口；library 只依赖自身源码及精确的 `node:crypto`、`node:perf_hooks`，contract 不依赖 library。库源码不得依赖自身生成目录，即使旧产物仍存在；正常同包源码和公共入口引用仍可用。使用 library 的规范包名与子路径时，类型与构建解析须分别指向该子路径登记的入口，避免别名指向另一公开入口。library 的 manifest exports 必须与 publicEntries 完全一致，不得额外开放根入口、通配或私有入口；运行和类型条件仍须对应同一入口的输出。生产源码的 no-console 范围由同一 `sourceRoots` 生产分类产生，输出仅由基础日志 sink 负责；静态检查不替代脱敏和运行故障验证。

## Foundation 原语定向防回退

`pnpm lint` 通过 `eslint.config.mjs` 注册 `foundation/consumer-primitives`，从 `harness.config.json` 的 service sources 与 production 角色交集产生检查范围。规则复用现有 TypeScript ESLint parser 的 AST 和 scopeManager，不创建 TypeScript Program／TypeChecker，不依赖 Node 类型声明的物理路径。`pnpm guard` 继续负责项目、导入及源码覆盖边界；UUID／系统时间阻断由 lint 执行。

- 系统随机 UUID 使用 `@mio/foundation/identifiers` 的 `createId`：阻断 `node:crypto`／`crypto` 的具名导入（含导入别名）、模块命名空间／默认导入的 `randomUUID()`，以及全局 `crypto.randomUUID()`。
- 系统当前 epoch／单调时间使用 `@mio/foundation/time` 的 `epochMs`、`monotonicMs`：阻断系统 `Date.now()`、全局及 `node:perf_hooks`／`perf_hooks` 导入的 `performance.now()`，以及无输入的 `new Date()`；当前 UTC 字符串可用 `utcISOString`。带输入的日期转换／解析、`Date.parse` 和已有时间格式化合法。

成员支持点号、静态字符串下标及 `globalThis` 的相同入口，支持常见 TS 表达式包装。判断依据是实际值引用与 Node import binding；不会只因第三方对象名叫 Date、performance 或 crypto 就阻断。局部／参数／导入／解构／catch／for／block 遮蔽及 var 提升由 ESLint 作用域解析；函数体 var 不遮蔽参数默认表达式中的系统全局引用。library、contract、测试与开发脚本不启用此规则。规则不读取 foundation 导出以决定是否启用，最小 guard fixture 无须伪造库能力；`tests/harness/foundation-lint.test.ts` 独立核对真实仓库的公开入口和值导出，避免 API 改名静默失效。

这是一组明确静态形式的防回退检查，不追踪任意变量／解构别名、函数传递、重导出包装、动态属性、反射及自定义对象语义。不推断 HTTP 数值用途：`HTTP_STATUS`、`sha256Utf8`、`sha256Bytes` 和 `ApplicationError` 均由既有 `quality-review` 的 reuse 维度审阅，包括 `fail`／`writeApiError` 和改写参数的错误构造器。此处移除旧 HTTP 静态断言是方案 A 的政策收窄，不是 HTTP 复用通过的证据。不禁止 `createHash`、HMAC/RSA/AES、二进制／流式摘要、MD5 或服务端时间，不强制所有 Error 继承 ApplicationError。

`@mio/foundation/hash` 的 `sha256Utf8` 计算 UTF-8 文本摘要，`sha256Bytes` 直接读取 `Uint8Array` 的当前视图，两者均输出小写十六进制。持久请求的序列化在所属业务维护；视频请求继续沿现有 JSON 字节，媒体请求沿其排序与数组规则。流式原件在同一遍读取中更新增量摘要。

聚焦测试通过实际 ESLint 有效配置的 `lintText` 和 CLI stdin 验证正负例、作用域及角色；`tests/harness/guardrail-projects.test.ts` 保留真实 guard CLI 的项目／公开入口和最小桩兼容测试。既有 CI harness 路径及全量 `pnpm check` 均含 lint 与这些测试，静态命中不证明任意复用或业务行为正确。

## 其他源码依赖与检查边界

非根服务可通过 `capabilities` 对 `fs`、`child_process`、`sqlite` 分别登记本项目内真实存在的精确 TS adapter 文件。B 的通用媒体执行将持久化、文件和子进程分别限定在 `compute/src/adapters/media-journal.ts`、`media-files.ts` 与 `media-process.ts`；三类能力不授予操作计划、运行时编排或邻近文件。`node:` 前缀及 `fs/promises` 按对应能力核对。根服务的 `fs` 许可限于 `src/generations/image/files.ts`（A 图片持久检查点）、`src/generations/video/media.ts`（视频物化暂存文件）与 `src/generations/video/submission-receipts.ts`（视频提交 ID 的私有回执）。根服务不能自行声明额外能力；邻近文件、其他业务模块、`child_process` 与 `sqlite` 仍禁止。直接的 `process.getBuiltinModule(...)` 和 `globalThis.process` 的静态属性/字符串下标形式也受检查：目标须为字面量，脱离调用的引用拒绝。计算属性、任意别名、第三方内部行为和运行时反射不在承诺内，静态规则不是进程沙箱。

`packageAdapters` 可按服务的真实 adapter 文件精确登记 `amqplib`，并允许非根服务登记 `cos-nodejs-sdk-v5`；未知包键、跨项目和不存在的文件拒绝。根服务 A 的生产入口和离线迁移的单文件例外由前述 COS SDK 规则确定。适配器声明同时受 DSH、认证、PG 和 Redis 的依赖边界约束。包名、类型包身份及解析目标的包归属共同参与核对。P2 增加这项声明是因为 B 使用独立凭据访问 COS、A/B 都可能需要各自的 MQ adapter；逐服务在检查器源码中硬编码路径会把正常新增服务变成护栏实现修改。代价是维护显式声明与正反例，不能据此推断运行时隔离。

腾讯短信 SDK `tencentcloud-sdk-nodejs-sms` 只能在根服务的 `src/integrations/tencent-sms.ts` 导入；声明位置、包名、子路径和解析后的包归属一并核对，其他生产和开发源码不能通过别名绕过。此约束隔离真实短信副作用，不允许将未知包加入 `packageAdapters`。

常驻环境的 MQ 初始化工具通过 `developmentDependencies` 精确声明复用 `src/integrations/rabbitmq.ts` 的连接/关闭能力，验证 A/B 登录；不发布或消费业务消息。服务工具仍不能直接导入 amqplib，生产代码不依赖部署工具，拓扑声明留在 `scripts/service/`。

精确的 `@earendil-works/pi-ai`（含 `/models`、`/api/*` 公开子路径）属于同一 DSH 适配边界，按导入名、解析 packageId 与真实包归属识别，不放宽其他 npm 包。conversations/providers/materials 不能反向导入本地 src/dsh。合法适配、临近非法目录、普通业务、type-only 别名及本地越界在同一 guardrail fixture 验证。

体量统计来自 TypeScript AST：物理行数（含注释/空行）、函数声明跨度、语法块嵌套深度、if/循环/case/catch/条件表达式节点数。`decisionNodes` 是文件级分支信号，不是完整圈复杂度或算法复杂度；职责聚合、时间/空间成本由相关变更审阅。配置/文档/生成文件不计入业务源码指标。依赖声明采用 `skipLibCheck`，严格类型检查覆盖本项目；第三方声明内部仍由依赖兼容与装载测试补充。

AST 入口为 `scripts/harness/check-source.ts`：通过 TypeScript Compiler API 提取静态导入、导出、`import type`、字面量动态导入/require，并调用模块解析器建立项目内依赖边。框架入口限制、运行时不得依赖开发脚本、未解析的相对导入、已识别的循环、未进入类型检查/构建的源码返回非零；未知/未分类文件由盘点入口阻断。不支持的源码类型显式报告，不降级成文本猜测。该检查不提供完整的数据流分析、任意运行时反射目标追踪或进程安全沙箱；`pnpm typecheck` 和 `pnpm lint` 仍独立执行。

DSH 边界同时核对导入名称、解析器的 `packageId` 和解析目标真实路径向上最近具名 `package.json` 的包名，任一身份指向框架包即受限制。没有 `name` 或 `name` 为空字符串的子目录元数据继续向上查询；遇到最近非空包名即确定归属，遇到 `node_modules` 目录或文件系统根则终止查询，避免把匿名嵌套依赖归到外层包。框架身份由包元数据认定，`node_modules` 只作为查询边界，不按安装目录名称或 pnpm 布局猜测身份。`paths` 别名可能缺少解析器包身份，文件级符号链接也可能保留外层包身份，因此真实目标始终参与判定。已有包元数据读取／解析异常返回失败。生产代码中只有 `src/plugin.ts` 和有界 `src/dsh/` 适配目录可访问框架包；临近 `src/dsh-other/` 不取得权限，不整体放开 `src/`。新文件继承既有生产分类、类型检查与构建范围，合法与违规的类型/别名导入沿同一 fixture 验证。普通本地别名与其他包保持可用；已有 import／require 条件解析和开发模块隔离继续生效。实际运行和持久化责任见 [DSH 集成契约](../integrations/dsh.md)。

最小维护验证：使用已有 guardrail fixtures 验证合法同模块新文件、类型导入越过框架边界、运行时依赖脚本、循环、新增根目录漏编译，以及长而低分支函数仅报告。改变 AST 支持或边界判定时再补对应样例，不以文档包含“AST”或规则 ID 代替行为验证。语言、代码形态与职责由各自适合的检查负责，不把分支数当作算法优劣。

工具链采用 TS 编译器解析源码、ESLint 和 Prettier，以及 Vitest 执行行为测试。文档用 CommonMark 解析器核对本地链接；不复制个人 Python 模板，从而保持项目开发检查只需 Node 工具链。DSH CLI 的传递依赖较多，安装依赖不意味着 Profile 已装载这些能力。锁定 `@opentelemetry/api` 为 `1.9.0` 以匹配本次 DSH 所带 OTel SDK 的 peer 范围；升级时复核该 override。
