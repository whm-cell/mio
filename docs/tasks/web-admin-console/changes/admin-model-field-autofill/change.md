# 模型字段一键回填（OneLink 优先、官网补足）

```mio-change
{"version":1,"type":"feature","section":"3.1 Unit 1：web-admin-console（后台管理 API、模型策略与独立 Web 控制台）"}
```

> **文档状态**　当前增量涵盖 OneLink 视频清晰度与预写入确认。后端全量检查和管理端人工点测待验。正式接受沿父 PRD 成果入口核对。

## 1. 背景与目标

路由抽屉原有的单按钮拉取成功后直接改写草稿，管理员难以逐项核对来源。Seedance 2.0 和 2.5 共用的模板预设了 `4k`，需要按中转站实际开通的清晰度修正。

「一键回填官方配置」沿用策略 2「中转站未确认不扩权」。OneLink 决定能否开启输入，并提供视频清晰度。官网补充格式和参考上限。中转站未确认输入时保留输入开关及视频参考上限。管理员先核对预写入预览，再整批确认写入草稿，保存仍走既有路由发布与审计链路。

## 1.1 端到端链路

1. 管理员在「2. 协议路由与参数规格」打开某个操作，点「一键回填官方配置」（`ModelAutofillAction`）。
2. 抽屉向 `POST /api/v1/admin/models/autofill` 提交 `{targets:[{rawModelId,operation,draft?}]}`。当前草稿只发送 `vendor`、`driver`、`submitPath` 以及对话视觉或图片参考开关 `acceptsReferences`、视频已开启的 `videoMediaKinds`。管理员 Cookie、精确 `Origin`、无查询参数、各层键白名单、65536 字节及 1 至 100 个不同目标由 HTTP 入口校验。相对路径允许 Gemini 和 Veo 的冒号动作后缀，仍禁止 URL、连续斜杠及点路径段。
3. `AdminService.fetchModelAutofill` 优先使用草稿。只为缺少 `draft` 的目标匹配已保存路由，全是草稿时不查询路由表。传入未映射的草稿不会退回旧路由。
4. 先对每个精确型号读取一次 OneLink 公开详情。视频清晰度复用详情中活跃线路的定价条件，无需额外请求。对话型号缺窗口时同批至多补查一次列表。活跃线路的视觉声明优先，其次才使用非空的已知 `inputMethods`。明确关闭时跳过官网，明确开启时即使原本只支持文本也读取图片格式。
5. 请求官网前排除明确否决的模态。无有效输入时，只有能识别版本的火山 Seedance 且 OneLink 明确支持至少一种媒体才读取上限。纯文本草稿的视觉未获确认时不查图片页。每阶段并发上限 4。文档每目标共用 10 秒，最多 3 次同厂商白名单内 HTTPS 跳转，单页 2 MiB，不重试。
6. 结果按输入顺序逐项返回 `fields`、`onelink`、`officialDocs`、`warnings` 和 `status`。有值才附上 `contextRange`、`maxOutputRange`、`videoReferences`、`ignoredFormats`。仅视频清晰度有分歧时附 `commonResolutions`。详情与官网独立报告状态。回填不写库、不发布。
7. `buildAutofillPreview` 在本地计算变更。标题行与表单之间原地展开「预写入预览 · 共 N 项变更（尚未写入草稿）」，仅列实际变更的字段、当前草稿、预写入值和来源。有告警、区间、被忽略格式或仅供参考的上限时才显示提示。无变化或请求失败时只在按钮旁反馈。
8. 点击「确认写入草稿」一次写入整批变更，保留 `sourceKind`、`source`、`sourceVersion`。预览收起，按钮旁显示变更数量。取消、编辑草稿、切换操作、套模板或切换 JSON 模式都会作废预览，过期响应无法覆盖人工修改。
9. 管理员复核后点「预览差异并发布路由」→「确认发布并写入版本历史」，走原 `POST /api/v1/admin/routes` 与修订记录，回填自身没有发布能力。

## 1.2 模块与文件地图

| 环节         | `mio` 入口                                                                                                                                                                                                    | `mio-admin-web` 入口                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 触发与取消   | —                                                                                                                                                                                                             | `components/ModelAutofillAction.tsx`                                          |
| 预览与确认   | —                                                                                                                                                                                                             | `components/modelAutofill.ts`（`applyModelAutofill`／`buildAutofillPreview`） |
| 契约类型     | `admin/contracts.ts`（`AdminModelAutofillResult`）                                                                                                                                                            | `modelAutofillTypes.ts`                                                       |
| HTTP         | `admin/http.ts`（`POST /models/autofill`）                                                                                                                                                                    | `api.ts`（`fetchModelAutofill`）                                              |
| 服务编排     | `admin/service.ts`（`fetchModelAutofill`，共用关闭取消信号）                                                                                                                                                  | —                                                                             |
| 来源合并     | `integrations/model-autofill.ts`                                                                                                                                                                              | —                                                                             |
| OneLink 规格 | `integrations/onelink/model-specs.ts`（仅 `fetchOneLinkAutofillSpecs` 解析扩展声明）                                                                                                                          | —                                                                             |
| 官方文档     | `integrations/input-formats.ts`（共用格式解析，仅回填读取数字上限）                                                                                                                                           | —                                                                             |
| 现行契约     | [管理 API](../../../../apis/admin.md#post-apiv1adminmodelsautofill)、[万联集成](../../../../integrations/onelink.md#管理后台公开模型规格查询)、[模型字段自动回填](../../../../integrations/model-autofill.md) | —                                                                             |

## 1.3 字段来源与优先级决策表

| 草稿字段                                                            | OneLink 依据                                               | 文档依据                               | 应用规则                                                     |
| ------------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------ |
| `capabilityMetadata.contextWindow`（chat）                          | 活跃线路 `contextWindow`／单位，其次详情模型级、列表级     | 不提供                                 | 十进制换算 `k/m`；疑似单位错误不写窗口，保留原有值           |
| `capabilityMetadata.maxOutputTokens`（chat）                        | 活跃线路 `maxOutputTokens` 最小值                          | 不提供                                 | 线路差异取小并告警。上游已排除的值不写入，草稿超窗保留并标红 |
| `capabilityMetadata.inputModalities`（chat）                        | 线路 `supportsImageRecognition`，其次模型级 `inputMethods` | 不提供                                 | 线路优先于模型级；关闭视觉时连带删除图片格式与预算           |
| `capabilityMetadata.reasoning`（chat）                              | 模型级 `featureReasoning === true`                         | 不提供                                 | 只开布尔开关，不推断档位；草稿已有 `efforts` 保留            |
| `allowedInputImageTypes`／`allowedInputMedia`／`allowedSampleTypes` | 明确否决时排除，未知时仅保留原已开启的模态                 | 图片／视频／音频格式语句               | 只保留有效模态的规范 MIME，越界进 `ignoredFormats`           |
| `paramSpec.maxReferenceImages`（image.generate）                    | 不提供                                                     | OpenAI 图片编辑参考的输入张数          | 仅对已接受参考图的路由写入，上限 16                          |
| `parameters.maxImages/maxVideos/maxAudios`                          | 确认支持才能开启，否决的模态上限归零                       | 火山方舟按 Seedance 系列声明的参考上限 | 已确认且收窄后三项最大值 ≤16 确认后写入，未确认或 >16 仅提示 |
| `parameters.resolutions`（video.generate）                          | `priceSetting` 中的 `quality` 或 `resolution`              | 不提供                                 | 仅按有效声明取并集，分歧时提示公共交集                       |

预览将额度、视觉、推理和视频清晰度标为「OneLink」，将输入格式、参考图张数、视频参考上限及其联动的 `maxInputs` 标为「官方文档」。来源、前后值由前端确定。预览只提供「取消」和「确认写入草稿」，不逐项应用。

## 1.4 官方文档映射与逆向取证

2026-12-18 的取证包括使用 REA 7.1.0 核对 OpenAI vision 页的渲染正文，以及通过 `accept: text/markdown` 直取验证 6 个现网页面。REA 核对范围仅限前者。本次修复复用这些观测，未重新调研官网。命中语句与页面清单见[模型字段自动回填](../../../../integrations/model-autofill.md#官方文档映射与观测依据)。

- OpenAI 图片编辑参考已把 `each image should be an X file` 改写为 `Supply up to 16 input images. Each must be a PNG, WebP, or JPEG file smaller than 50 MB.`——旧解析在该页会 `parse_failed`，现同时保留两句，并由同一句补出 `maxReferenceImages = 16`。
- 火山方舟视频文档中 `Seedance-2.5` 为 30/10/10、`Seedance-2.5-flash` 为 10/5/5、2.0 系列条目为 9/3/3（音频单位是「个」）。`seedance-v2-0`、`seedance-2.0` 都匹配 2.0，`seedance-2-5-flash-261115` 匹配 2.5-flash。主次版本必须相同，优先取精确变体，其次取无变体的系列声明。缺少匹配时不借用其他变体。新增的 Max、Pro Fast 是变体解析测试样例，验证水平空白与连字符等价、保留多词变体、忽略 `new` 徽标和换行后的正文。
- 可灵生图 omni 文档保留 `contents[].type.refer_image: Supported image formats: .jpg/.jpeg/.png.`；可灵视频 omni 文档当前不声明输入格式，维持 `parse_failed`，不猜测。

## 2. 失败与边界矩阵

| 情况                                                      | 接口表现                                                                                                                                                 | 前端表现                                                                                     |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| OneLink 明确不存在                                        | `onelink.status='not_found'`                                                                                                                             | 提示未找到该型号，保留已有输入开关                                                           |
| OneLink 超时、限流、不可用或损坏                          | `onelink.status='failed'`，附错误分类。窗口列表补查失败保留已确认的详情声明                                                                              | 提示查询失败，不展示内部错误码                                                               |
| 对话额度异常或线路差异                                    | `warnings` 透传 `MAX_OUTPUT_MISSING`、`CONTEXT_UNIT_SUSPECT`、`MAX_OUTPUT_EXCEEDS_CONTEXT`、`CHANNEL_LIMITS_DIVERGED` 及适用的顶层额度区间               | 复用原规格告警与区间格式，草稿输出超窗由既有表单校验拦截                                     |
| OneLink 判定对话不支持图片输入                            | 不访问官网。`officialDocs.status='skipped'`，原因和告警均为 `VISION_DISABLED_BY_ONELINK`                                                                 | 预览列明即将清除的图片格式和预算，确认后关闭视觉，不报官网故障                               |
| OneLink 非空的输入声明排除某模态                          | 仅对原已开启或命中正参考上限的输入报告 `ONELINK_REJECTS_IMAGE`、`ONELINK_REJECTS_VIDEO` 或 `ONELINK_REJECTS_AUDIO`。视频建议中对应格式为空，参考上限归零 | 按更新后的上限规范化输入格式                                                                 |
| 详情失败、型号未找到或没有明确声明（含空 `inputMethods`） | 返回已开启输入的官网格式、参考图张数或视频上限时附 `ONELINK_UNCONFIRMED`。没有采用官网字段时不加此告警                                                   | 显示「OneLink 未确认该能力，以下官方配置仅供参考，请核实中转站支持后再发布」。视频上限仅提示 |
| 视频清晰度声明缺失或异常                                  | 忽略无效项，无任何有效声明则省略 `fields.resolutions`                                                                                                    | 保留原有清晰度                                                                               |
| 活跃线路声明的清晰度集合不同                              | `fields.resolutions` 返回并集，`warnings` 附 `CHANNEL_RESOLUTIONS_DIVERGED`，顶层 `commonResolutions` 返回交集                                           | 提示交集或「无公共交集」，确认后使用并集                                                     |
| 没有匹配文档或可查的媒体输入                              | `officialDocs.status='unsupported_vendor'`                                                                                                               | 仍可预览 OneLink 已声明的清晰度，此时条目为 `ok`                                             |
| 仅查上限，官网未命中对应版本                              | `officialDocs.status='parse_failed'`，原因为 `REFERENCE_LIMITS_MISSING`                                                                                  | 提示官网未给出该型号的参考上限                                                               |
| 官网网络失败、超时或跳转越界                              | `officialDocs.status='upstream_unreachable'`                                                                                                             | 提示不可达，可继续使用已有的 OneLink 建议                                                    |
| 官网正文超限或缺少必需模态                                | `officialDocs.status='parse_failed'`。不返回残缺的 MIME，已解析的上限可以独立返回                                                                        | 提示文档不完整                                                                               |
| 两侧都没有建议，或建议与草稿相同                          | 无建议时 `status='failed'`，有建议不代表草稿有变化                                                                                                       | 实际变更为空时提示未回填，保留原草稿                                                         |
| 没有会话、来源不符、请求结构非法或超限                    | 401、403、400 或 413                                                                                                                                     | 不发出上游请求，不动草稿                                                                     |

## 3. 实施安排

| 单元                     | C0 范围与依赖                                            | C1 实施与验证                                                                                                                                         |
| ------------------------ | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit A · `mio`           | 沿用单模型详情、固定厂商映射与现有权限，保持批量接口不变 | 按[定价规则](../../../../integrations/onelink.md#管理后台公开模型规格查询)聚合清晰度。通过集成测试及 HTTP、隔离 PostgreSQL 回归核对字段边界和请求次数 |
| Unit B · `mio-admin-web` | 沿用 Unit A 契约与既有发布校验，仅调整单模型表单         | 复用当前草稿合并逻辑，验证预览、整批确认、取消、过期响应、上限及格式联动                                                                              |

批量弹窗 `BatchFetchSpecsModal` 和 `BatchFetchInputFormatsModal` 保持独立。`POST /onelink/model-specs` 成功项保留九个原字段，不解析模型级扩展声明和线路定价规则。`POST /models/fetch-input-formats` 只提供原有格式建议和来源信息。

清晰度和视频参考上限只写进已有的 `paramSpec.parameters` 纯对象。OneLink 清晰度独立于官网映射及参考上限。写入视频参考上限还须同时满足 `onelink.status='ok'`、无 `ONELINK_UNCONFIRMED` 和收窄后三项均不超过 16。`maxInputs` 取原合法总上限与三项上限的最大值。原总上限无效时按三项最大值修正并显示结果。`allowedInputMedia` 按新上限同步，零上限清空，正上限保留可用格式。未确认或任一项超过 16 时，保留三项及总上限，已开启模态的格式仍能独立更新。

## 4. 验收与规范

- 本轮基线为 `mio@f5b91b87` 与 `mio-admin-web@a9a8d46`。本地检查针对未提交改动，尚无正式候选或接受记录。
- 后端 `pnpm format:check`、`pnpm typecheck`、`pnpm lint`、`pnpm guard`、`pnpm build` 与 `pnpm work documents` 通过。资料登记无问题。
- 后端通过 `pnpm test` 经 `validation-entry.ts` 定向执行 5 个文件、68 例，全部通过。包含[字段合并](../../../../../tests/integrations/model-autofill.test.ts)、[单模型管理 HTTP](../../../../../tests/admin/model-autofill.test.ts)、[规格解析](../../../../../tests/integrations/onelink-model-specs.test.ts)、[原规格接口](../../../../../tests/admin/onelink-model-specs.test.ts)及[原格式接口](../../../../../tests/admin/input-format-docs.test.ts)。覆盖异常定价结构、无映射型号、分歧及空交集、非视频字段隔离和 Seedance 两代清晰度。管理测试使用回环 HTTP 和 PostgreSQL 18 隔离库 `mio_regression_test`，外部 OneLink 与官网均用协议替身。两个旧管理测试文件保持原样。运行期间有 `SITE_DISPLAY_REFRESH_UNAVAILABLE` 告警。
- 管理端 `pnpm check` 通过格式、类型、ESLint、护栏、生产构建和 25 个测试文件的 407 例。覆盖清晰度差异与来源、分歧提示、确认前草稿不变、取消和过期预览、无变更与失败提示、关闭视觉的联动清除。5 条代码形态提示均来自本次未修改的文件，Vite 提示主包超过 500 kB。组件测试未使用真实浏览器。
- 后端全量验证由 GitHub Actions 的 `Foundation checks` 承接，当前 pending。尚未取得真实供应商联调、人工浏览器验收或发布结论。
- 现行规范见[管理 API](../../../../apis/admin.md#post-apiv1adminmodelsautofill)、[万联集成](../../../../integrations/onelink.md#管理后台公开模型规格查询)、[模型字段自动回填](../../../../integrations/model-autofill.md)。

### 人工后置点测

1. 打开 `doubao-seedance-2-5-260628`，套用含 `4k` 的默认 Seedance 模板，点「一键回填官方配置」。核对「视频清晰度」一行从 `480p / 720p / 1080p / 4k` 变为 `480p / 720p / 1080p`，来源为 OneLink，提示公共交集 `720p / 1080p`，下方表单仍有 `4k`。
2. 点「取消」核对草稿不变。重新拉取，点「确认写入草稿」，核对预览收起、草稿移除 `4k`。点「预览差异并发布路由」核对通过校验。

### 相关回归场景

1. 选择上游支持视觉的纯文本对话路由，核对预览同时包含视觉与图片格式，确认后两者生效。
2. 制造输出大于窗口的草稿，核对原值保留、表单标红、校验阻止发布。
3. 使用 OneLink 未确认的输入，核对纯文本保持关闭视觉、视频零上限不开启。已有输入取得官网建议时显示核实提示，视频三项及总上限保持不变。
4. 在中转站明确支持图、视频、音频的路由上，核对 Seedance 2.0 的 9/3/3 确认写入与 2.5 的 30/10/10 仅提示。按需人工换算后点「预览差异并发布路由」，核对总上限与格式校验。

## 5. 未覆盖与后续

- 可灵视频文档无输入格式声明、MiniMax 声音复刻无稳定机器可读来源，两者分别保持 `parse_failed` 与 `unsupported_vendor`，不猜格式。
- 火山方舟视频参考上限高于平台上限（30 > 16）时只提示不换算，换算规则需人工按路由发布校验确定，本次不引入自动推导。
- 平台未声明 `streamIdleTimeoutMs`、`cacheRetention` 的上游依据，回填不推导这两项。
