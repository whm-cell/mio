# 模型字段自动回填

管理后台把「拉取官方格式」与「从 OneLink 拉取规格」合并为一个「一键回填官方配置」按钮，一次请求生成预写入预览，管理员整批确认后才更新草稿。本文维护字段来源、优先级、官方文档映射与实际观测依据；需求、端到端链路与验收口径见[模型字段一键回填变更](../tasks/web-admin-console/changes/admin-model-field-autofill/change.md)。接口契约见 [管理后台 API](../apis/admin.md#post-apiv1adminmodelsautofill)，OneLink 侧重见[万联 OneLink](onelink.md#管理后台公开模型规格查询)。返回[集成契约](index.md)。

## 适用范围与接入事实

- `mio-admin-web` 的 `ModelAutofillAction` 发送当前表单草稿的协议信息。`buildAutofillPreview` 用 `applyModelAutofill` 计算候选草稿和实际变更，在「2. 协议路由与参数规格」标题行下方显示变更计数和「字段 / 当前草稿 / 预写入 / 来源」四列。来源在前端按字段确定，服务端无需接收完整草稿或计算差异。
- 「确认写入草稿」一次应用整批变更，收起预览，在按钮旁提示写入数量。取消、编辑草稿、切换操作、套用模板或切换 JSON 模式均使预览失效，过期响应不能覆盖编辑。无实际变化或请求失败时只在按钮旁反馈，保留适用的告警、区间、忽略格式或参考上限提示。
- `src/admin/http.ts` 校验管理员会话、精确来源、正文及各层键。每个目标可带 `draft:{vendor,driver,submitPath,acceptsReferences?,videoMediaKinds?}`。对话用 `acceptsReferences` 传当前视觉开关，生图用同一字段传参考图开关。提交路径允许 `{model}:generateContent` 与 `{model}:predictLongRunning` 这类动作后缀。`src/admin/service.ts` 仅在有目标未带草稿时读取已保存路由。`documentFor` 根据操作、厂商、驱动及必要的路径后缀选择固定页面，路径不会拼接进请求 URL。
- `src/integrations/model-autofill.ts` 先批量查询 OneLink，再从 `src/integrations/input-formats.ts` 读取所需文档。详情按精确型号去重，缺窗口的对话型号共享至多一次列表补查。补查失败不抹去详情里已明确的视觉或媒体声明。文档请求最多并发 4 个，每个目标在 10 秒内最多跟随 3 次同厂商白名单内的 HTTPS 跳转，单页最多 2 MiB，不重试。
- 只读 OneLink 公开规格和固定官方页面，不转发会话或供应商凭据，不改路由、版本或草稿来源。管理员复核后通过原有预览与发布入口保存。

## 必须遵守的约束

采用策略 2「中转站未确认不扩权」。先按 OneLink 详情判断每种输入。对话图片优先看活跃线路的明确结论，其余按非空的已知 `inputMethods` 判断。仅对话返回额度、推理、输入模态、非空的 `contextRange`／`maxOutputRange` 和四类规格告警。

| OneLink 对该模态的结论    | 官方文档的使用范围                                                                                                                                                         |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 已确认支持（`confirmed`） | 可以开启对话视觉并补图片格式。Seedance 命中可自动应用的上限时，可以开启原为零的相应输入。生图仍需草稿已接受参考图                                                          |
| 明确否决（`denied`）      | 排除该模态，不采纳对应的官网格式。视频建议中对应上限归零                                                                                                                   |
| 未确认（`unknown`）       | 型号不存在、详情失败或没有明确声明，包括方法缺失、`null`、空数组或只含未知方法。仅对已开启的输入补 MIME 和适用的参考图张数。视频上限可提示，不写入任何上限，不改变输入开关 |

只要返回未确认模态的官网字段（含单独解析出的上限），就附 `ONELINK_UNCONFIRMED`。抽屉显示「OneLink 未确认该能力，以下官方配置仅供参考，请核实中转站支持后再发布」。若没有可用的官网建议，不显示这条提示。只有上限提示且草稿无变化时，不报告回填成功。

| 草稿字段                                                              | 来源                                                               | 映射规则                                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `capabilityMetadata.contextWindow`                                    | OneLink 活跃线路，其次详情和列表的模型级窗口                       | `k/m` 十进制换算。正数不超过 8 k 的疑似异常声明不采用                                      |
| `capabilityMetadata.maxOutputTokens`                                  | OneLink 活跃线路有效额度最小值                                     | 保留线路差异区间和告警。上游校验排除的值不覆盖草稿，落入草稿的输出超窗时保留原数并提示核对 |
| `capabilityMetadata.inputModalities`                                  | OneLink 线路 `supportsImageRecognition`，其次模型级 `inputMethods` | 仅 `['text']` 或 `['text','image']`。关闭时同时删除图片格式与图片预算                      |
| `capabilityMetadata.reasoning`                                        | OneLink 详情 `featureReasoning`                                    | 仅显式 `true` 开启，保留已有 `efforts`，不推断档位                                         |
| `allowedInputImageTypes` / `allowedInputMedia` / `allowedSampleTypes` | 厂商文档中的输入语句                                               | 只保留对应模态能执行的规范 MIME，越界格式列入 `ignoredFormats`                             |
| `paramSpec.maxReferenceImages`                                        | OpenAI 图片编辑参考                                                | 仅对接受参考图的图片路由采用 1 至 16 张的声明                                              |
| `parameters.maxImages/maxVideos/maxAudios`                            | 火山方舟 Seedance 对应系列                                         | 顶层 `videoReferences` 在 OneLink 确认后才按收窄后的三项最大值决定可否写入草稿             |
| `paramSpec.parameters.resolutions`                                    | OneLink 活跃线路的 `priceSetting`                                  | 仅视频生成使用已声明清晰度的并集，草稿已有参数对象且数组不同才列入预览                     |

视频清晰度独立于输入模态和参考上限。按[线路定价规则](onelink.md#管理后台公开模型规格查询)读取 `quality` 或 `resolution`。仅当声明线路有分歧时，`CHANNEL_RESOLUTIONS_DIVERGED` 提示公共交集 `commonResolutions`，空数组提示「无公共交集」。以 `doubao-seedance-2-5-260628` 的回归样例为例，线路 1 和 4 支持 `480p / 720p / 1080p`，线路 2 只支持 `720p / 1080p`。确认写入后保留这三档并移除模板中的 `4k`，公共交集 `720p / 1080p` 只供核对。无声明时保留模板原值，未映射官网的型号仍可使用 OneLink 清晰度建议。

对话线路明确关闭视觉，或线路没有结论且非空的已知输入方法不含 `image` 时，直接返回 `officialDocs:{status:'skipped',reason:'VISION_DISABLED_BY_ONELINK'}` 和同名告警。预览在输入能力一行列明将随视觉关闭而清除的图片格式和预算。确认支持视觉时，同一批预览可包含开启视觉和官网图片格式，即使之前只接收文本。只有格式声明时，前端不会自行开启视觉。

对话的 `warnings` 保留 `MAX_OUTPUT_MISSING`、`CONTEXT_UNIT_SUSPECT`、`MAX_OUTPUT_EXCEEDS_CONTEXT`、`CHANNEL_LIMITS_DIVERGED`，含义见[万联规格查询](onelink.md#管理后台公开模型规格查询)。其他操作仅对草稿已开启或命中视频正上限的模态报告 OneLink 的明确否决。例如仅接收图片的 Seedance 1.5 Pro 未命中视频上限声明，且中转站声明文本和图片时，不提示视频或音频被拒。缺少必需格式时返回 `parse_failed`，保留已经解析的独立数字声明。

访问官网前先从当前输入中排除被否决的模态。没有有效输入时，只有能识别 Seedance 主次版本的 `volcengine-ark-videos` 路由，且 OneLink 已确认至少一种媒体，才需要查找可开启输入的参考上限。若没有命中对应上限且没有已开输入，返回 `parse_failed` 和 `REFERENCE_LIMITS_MISSING`。其他无有效输入的已映射路由返回 `NO_MEDIA_INPUT`，不发官网请求，不返回空格式建议或过滤告警。

## 官方文档映射与观测依据

2026-12-18 使用 REA 7.1.0 核对 OpenAI vision 页的渲染正文，另以 `accept: text/markdown` 直取验证 6 个现网页面。下表按协议列出已采用的固定映射与命中语句。自动化回归使用保存的语句样例和传输替身。

| 厂商／驱动                 | 页面                                                                                                | 命中语句                                                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| openai／`openai-chat`      | `developers.openai.com/api/docs/guides/images-vision?api-mode=chat`                                 | 表格行 `File types │ PNG (.png), JPEG (.jpeg or .jpg), WEBP (.webp), and non-animated GIF (.gif)`                                                        |
| openai／`openai-images`    | `developers.openai.com/api/reference/python/resources/images/methods/edit`                          | `Supply up to 16 input images. Each must be a PNG, WebP, or JPEG file smaller than 50 MB.`                                                               |
| volcengine／`openai-chat`  | `docs.volcengine.com/docs/zh/ark/image-understanding.md`                                            | `### 图片格式说明` 表格的 `Content Type` 列                                                                                                              |
| volcengine／`*-ark-images` | `docs.volcengine.com/docs/zh/ark/image-generation-tutorial.md`                                      | 表格行 `图片格式 │ jpeg、png、webp、bmp、tiff、gif、heic、heif │ png、jpeg`                                                                              |
| volcengine／`*-ark-videos` | `docs.volcengine.com/docs/zh/ark/create-video-generation-task-api.md`                               | `传入单张图片要求`／`视频格式`／`传入单段音频要求`；`Seedance-2.5：参考图片 0–30 张…`、`Seedance-2.5-flash：…0–10 张…`、2.0 系列的 `参考图片（0-9 张）…` |
| kling／`kling-images`      | `kling.ai/document-api/api/image/3-0-omni/{image-generation,image-omni}/create-image-generation.md` | `contents[].type.refer_image: Supported image formats: .jpg/.jpeg/.png.`                                                                                 |

已知未覆盖：可灵 `video/3-0-omni/*` 文档当前未声明输入格式，`kling-videos` 维持 `parse_failed`；MiniMax 声音复刻没有已核实的稳定机器可读来源，返回 `unsupported_vendor`。两者都不猜测。

## 使用经验与适用条件

- 文档会改句子。OpenAI 图片编辑参考已从 `each image should be an X file` 改为 `Each must be an X file`，两种语句都在解析器里保留，命中任一即可。新增厂商或改版后必须重新核对命中语句，而不是只看接口返回成功。
- 火山方舟的图片格式门槛和视频参考上限共用版本提取。`seedance-v2-0` 与 `seedance-2.0` 对应 2.0，`seedance-2-5-flash-261115` 对应 2.5-flash。变体名中的水平空白与连字符等价，按完整词组比较，忽略 `new` 徽标、日期后缀和下一行正文。解析测试中的 `Seedance 2.5 Max` 和 `Seedance 2.5 Pro Fast` 分别对应 `max` 和 `pro-fast`。参考上限只匹配同主次版本，精确变体优先，其次使用没有变体的系列声明。没有匹配就不提供该上限。
- 视频上限列入预览要求 `onelink.status='ok'` 且没有 `ONELINK_UNCONFIRMED`。草稿已有 `paramSpec.parameters` 纯对象且收窄后三项均不超过 16 时，确认后写入三项。`maxInputs` 取原合法总上限与三项上限中的最大值。若手改 JSON 使原总上限无效，使用三项中的最大值，并在预览中显示。用写入后的有效上限规范化 `allowedInputMedia`，零上限对应空列表，正上限对应非空列表。中转站确认三种输入时，2.0 的 9/3/3 与 2.5-flash 的 10/5/5 都可整批确认写入。
- 任一参考上限超过 16 时保留原上限并提示人工换算，例如 2.5 的 30/10/10。当前已开启模态的格式仍可独立回填。
- 保持 `sourceKind`、`source`、`sourceVersion` 及未涉及的协议配置。不从上游推导 `streamIdleTimeoutMs`、`cacheRetention`。

## 验证入口与变更影响

[模型字段合并测试](../../tests/integrations/model-autofill.test.ts)覆盖查询顺序、去重、额度补查、视觉、版本规则、清晰度排序、空交集及无映射型号。[管理 HTTP 测试](../../tests/admin/model-autofill.test.ts)经隔离 PostgreSQL 覆盖登录、入参、草稿优先、已保存路由、Seedance 两代清晰度与字段隔离。原[规格查询](../../tests/admin/onelink-model-specs.test.ts)和[格式拉取](../../tests/admin/input-format-docs.test.ts)继续独立回归。前端 `modelAutofill.test.ts`、`chatRouteEditor.test.ts`、`routeEditorDrawer.test.ts` 与 `api.test.ts` 覆盖变更预览、写入确认、取消、过期响应与发布前确认。

改变字段映射、文档页、命中语句、平台上限或告警码时，同时核对本文、[管理后台 API](../apis/admin.md#post-apiv1adminmodelsautofill)和上述测试。
