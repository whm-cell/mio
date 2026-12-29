# OneLinkAI 集成契约

## 适用范围与接入事实

实际消费者为[用户万联配置](../providers.md)、[目录客户端](../../src/integrations/onelink/models.ts)、[供应商原厂逻辑路由模块](../../src/providers/onelink/router.ts)、[文本传输](../../src/integrations/onelink/chat.ts)/[DSH 适配](../../src/dsh/onelink.ts)以及 A [原厂图片驱动目录](../../src/integrations/onelink/router.ts)。OpenAI Images（`openai-images`）、Volcengine Ark（`volcengine-ark-images`）、Vidu（`vidu-images`）与 Kling（`kling-images`）图片能力均复用同一用户的 OneLink 凭据，首次提交持久冻结已加密凭据快照及版本，实际调用才解密；异步查询使用原任务用户的当前 Key。A 使用 PG 执行记录承接图片生成与恢复，同步图片与既有落盘回执使用专属持久目录。图片执行和 OneLink Key 保持在 A。单轨数据库路由表 `mio_provider_model_routes` 将已上架平台模型的精确 `raw_model_id` 映射到纯原厂协议驱动；W1/W2 文本仍独立于图片和 COS 现场条件。OneLink 文档示例中的 `viduq2`、`kling-v3` 仅作协议参考，不据此生成或改写目录成员；已实证的模型观察见[图片能力成果](../tasks/onelink-image-generation/complete/report.md)，路由架构与待实测模型边界见[万联原厂协议路由 PRD](../tasks/onelink-vendor-routing/prd.md)，未执行真实闭环的型号保持 `unverified`，不能外推已验证结论。视频执行器按需启用，须满足[视频生成 API](../apis/compute.md#post-apiv1computevideos)列出的配置，供应商及型号的真实验证结论以各自闭环记录为准。音乐及向量执行器仍未装配。范围见[万联 PRD](../tasks/onelink-integration/prd.md)、[万联图片 PRD](../tasks/onelink-image-generation/prd.md)与[万联原厂协议路由 PRD](../tasks/onelink-vendor-routing/prd.md)。公开[模型目录文档](https://docs.onelinkai.cloud/8882392m0)、[Seedream 接入说明](https://docs.onelinkai.cloud/8655248m0)、[Vidu 系列接入说明](https://docs.onelinkai.cloud/8653257m0)、[Kling 系列接入说明](https://docs.onelinkai.cloud/8653497m0)与[文本接入说明](https://docs.onelinkai.cloud/8882610m0)只作协议、字段和映射参考，不建立成员清单；个人发现及其数量来自当前 Key 成功 GET `/v1/models`。chat、image 和 video 的展示及准入依据平台上架状态、路由和本人的凭据与偏好。旧源码身份仅在[测试参考](../../tests/providers/fixtures/onelink-legacy-snapshot.ts)保存，不参与生产或构建。

音频域已装配 MiniMax 标准配音驱动 `minimax-tts` 与授权样本复刻驱动 `minimax-clone`。真实 OneLink 网关可用性按账号、精确模型和操作核验。[音频 API](../apis/audio.md)

## 必须遵守的约束

- 目标固定为 `https://api.onelinkai.cloud/v1/models`，方法 GET，认证为 Bearer；用户不能提交任意 URL、代理或认证头。不跟随重定向，不自动重试。
- 仅当前用户显式动作解密当前 Key；读取元数据、启动和保存不探测。发现只拉取并校验目录，不执行模型生成或工具调用；Mio 不维护费用逻辑。
- 整个请求/响应体读取期限 10 秒，正文最多 2 MiB，最多 5000 条，单项最多 16 KiB，ID 非空且最多 256 字节、无控制字符。完整校验 data 数组和分页未完成标志；精确重复且全部元数据一致才去重，冲突拒绝整份响应。保留 id 和受限 object/created/owned_by/description，缺值未知；不按名称、前缀或描述推导分类/协议。大小写、点号和套餐后缀保留。
- 认证失败、限流、上游失败、超时、取消、响应格式/体积错误分别返回服务定义的脱敏分类。响应原文、源异常和 Key 不透传；原文及 JSON 解码后的 ID/保存字段均拒绝回显 Key，不能通过 Unicode 转义绕过。关闭取消本域在途请求并等待收敛。
- 图片出站统一固定 `https://api.onelinkai.cloud` origin，拒绝绝对 URL、`..`、`//` 或跨驱动前缀路径。
- 工作台按生效路由推导生成、参考图编辑和异步模式。档位、比例与参考图顺序来自工作台参数，输出格式与查询边界来自路由设置。禁止显式指定张数的路由在工作台按单张处理。服务收到 `n:1` 时，驱动按省略张数的默认行为处理。协议字段和幂等回放规则见[生图接口](../apis/compute.md#post-apiv1computeimages)。
- `openai-images` 限 `/v1/`。配置 `resolutionSizeMap` 时，JSON 生成（`/v1/images/generations`）与 Multipart 编辑（`/v1/images/edits`）均通过映射表把档位 `size` + `aspect_ratio` 收敛为上游像素 `size` 并不发送 `aspect_ratio`；未配置映射表时，JSON 生成允许路由声明的 `aspect_ratio`，Multipart 编辑允许路由声明的 `size`。单图用 `image`，多图按输入顺序重复使用 `image[]`，直选模型的可选 PNG 遮罩用 `mask`。Mio 的编辑请求携带 `response_format=b64_json`，驱动从回包读取 `data[].b64_json`。OneLink 的示例同时包含 Base64 和 URL，目标路由在显式要求 Base64 时是否会返回仅含 URL 的结果仍待验证。[OneLink GPT Image 2 协议](https://docs.onelinkai.cloud/8729248m0)
- [局部涂抹重绘与消除笔](../providers.md#局部涂抹重绘)仅通过同步 `openai-images` 编辑发送一张未经标记的原图和冻结的语义指令，携带模型及 `response_format=b64_json`。消除笔指定 `n=1`，局部重绘沿用请求的 `n`。两者均省略 `mask`、`input_fidelity` 和 `size`。一次 `gpt-image-2` 无尺寸编辑实测输入和输出均为 1199×1312，比例偏差 0%，据此沿用模型自适应尺寸。每次物化以实际回图为准。直选编辑仍按显式输入发送原生蒙版及可选的 `input_fidelity`。
- 两种语义编辑和直选带 `mask` 的编辑最多请求 8 张。回包数量以请求张数为上限，缺省为 1。超量回图和直选带蒙版编辑的空数组按 `IMAGE_SUBMISSION_UNKNOWN` 处理。有效结果按原顺序直接写入接收回执并物化，不筛除所谓蒙版层或拼贴源图。
- `volcengine-ark-images` 限 `/volc/`（如 `POST /volc/api/v3/images/generations`）。每张图独立提交一次，共 `n` 次单图 POST，默认 1 次，最多同时执行 4 次。参考图只编码一次，各次复用同一请求体，发送 `model`、`prompt`、按路由解析的 `size`、`response_format`（默认 `b64_json`）、可选的 `image`、`output_format` 和布尔 `watermark`（优先使用 `effectiveWatermark`）。即使旧路由保留相关默认值，也不发送 `n`、`sequential_image_generation`、`sequential_image_generation_options` 或 `stream`。每次最多接收一张图，不自动重试，中止后停止派发。
- 方舟多图系统模板 `seedream-5` 和自定义供应商模板的 `maxN` 为 4，`seedream-5-pro` 为 1。管理迁移仅将未手改的 `seedream-5` 系统模板和方舟已发布图片路由的旧上限 15 改为 4。已受理任务沿用冻结的数量。结果支持 `data[0].b64_json` 或受控公网 HTTPS 下载，按请求顺序保留索引。至少一张成功时其余空位按 `null` 交给物化流程。观测信息按索引保留首个合法脱敏请求 ID，逐项累加各请求合法上报的生成张数、输出及总 token 数。无图时，任一提交结果不明（含单次返回多张）则整次为 `unknown`，其次取首个明确拒绝的错误码。全部确认无有效图时，同步图片服务沿用共享物化规则，零产物结算为 `partial`，各业务入口按既有规则映射。图片经文件签名与 `sharp().metadata()` 容器、宽高校验后写入私有 COS 并登记所有者资产。
- Volcengine 的 Base64 返回项在请求未指定 `output_format` 且路由未声明固定格式时，从已校验 Base64 的有界前缀识别 PNG、JPEG 或 WebP，交由服务级共享图片元数据校验器核验容器格式与正整数宽高；显式输出格式或固定格式仍按原约束校验。未知签名沿既有物化校验处理，不因其转而下载同项 URL。
- Vidu 图片异步（`vidu-images`）使用 `/vidu/` 前缀、Bearer 鉴权及原厂参数 `model`、`prompt`、参考图 data URI 与 `resolution`。路由可使用 `POST /vidu/ent/v2/reference2image` 和 `GET /vidu/ent/v2/tasks/{task_id}/creations`。查询模板恰好包含一个 `{task_id}`，从已冻结模板取路径并以 `encodeURIComponent` 代入持久 ID。顶层 `id` 如有提供，先核对与持久 ID 一致，再解释状态。`creations[].id` 表示单个产物的身份。兼容缺少顶层 ID 的历史网关响应，查询仍绑定原持久 ID 与冻结路径。完成响应的 `creations` 数量必须在请求张数内。
- Kling 图片异步（`kling-images`）使用 `/kling/` 前缀与 Bearer 鉴权。标准与 Omni 分别使用 `/kling/v1/images/generations` 和 `/kling/v1/images/omni-image` 及对应的 `{task_id}` 查询路径。提交发送 `model_name`、`prompt`、`n`、路由允许的 `aspect_ratio`，以及显式传入 `size` 时的小写化 `resolution`（如 `1K`/`2K` 归一为 `1k`/`2k`，避免上游大写枚举在异步阶段静默失败）。参考图按 `requestDefaults.referenceFormat` 编码为单图 `image` 或有序 `image_list`，单图模式超出一张会拒绝。仅当实际出站为非空 `image_list` 时，驱动按图片顺序将提示词中的“参考图1”“参考图2”等替换为 `<<<image_1>>>`、`<<<image_2>>>` 等槽位。编号从 1 开始，超出实际图片数量的编号、无图提示和单图 `image` 模式的文字原样保留。该替换适用于所有调用方，业务提示快照不变。[Kling Omni 官方协议](https://kling.ai/document-api/apiReference/model/OmniImage)规定参考图和参考元素合计上限为 10，实际张数仍受已发布路由限制。HTTP 2xx、`code === 0` 和合法 `data.task_id` 共同确认提交。查询先核对 `code === 0` 及持久 ID，再解释全小写或全大写状态。在途状态为 `created`、`not_start`、`queued`、`queueing`、`in_progress`、`submitted`、`processing`、`running`。经 `code === 0` 及持久 ID 核对后，明确失败状态为 `failed`、`cancelled`、`canceled`。完成状态为 `succeed`、`success`，并核对 `data.task_result.images` 张数。忽略网关计费和完成时间包装字段。
- 可灵扩图使用 `POST /kling/v1/images/editing/expand` 及 `GET /kling/v1/images/editing/expand/{task_id}`。提交携带 `model_name`、`prompt`、`n:1`、裸 Base64 `image` 以及 `left_expansion_ratio`、`up_expansion_ratio`、`right_expansion_ratio`、`down_expansion_ratio`。左右像素除以源图宽，上下像素除以源图高。各比例须在 `[0,2]`，请求的扩图面积最多为原图的三倍。在发往上游的 POST 前核对原图宽高与比例。提交确认、持久 ID、查询和产物校验沿用可灵异步协议。[扩图场景](../providers.md#扩图)
- Kling 与 Vidu 查询将明确在途记为 `processing`，将 HTTP 404、408、429、5xx、超时、网络中断及响应体读取中断记为 `retry`。Vidu 在已有任务身份约束下将明确的 `failed`、`cancelled`、`canceled` 记为 `failed`。401/403 等非瞬时 HTTP 错误、非零业务码、上游身份冲突、未知或缺失状态、畸形查询响应与异常结果图列表立即记为 `unknown`（`IMAGE_QUERY_UNKNOWN`），保留原任务 ID。通过协议与完整列表校验的完成结果返回 `returned`，后续物化保留产物原索引。每次候选的生成 POST 先持久化提交意图。提交结果未知时保留 `unknown` 状态。持久任务的续查与恢复始终使用原 ID、冻结路径及剩余次数和期限。具体轮询及场景降级见[图片生成接口](../apis/compute.md#post-apiv1computeimages)和[供应商场景规则](../providers.md#局部涂抹重绘)。
- 图片结果下载使用公网 HTTPS、默认端口和无用户信息的 URL。A 在 `undici` 8.11.2 的连接 lookup 中通过 `ipaddr.js` 2.5.0 排除非公网地址，保留原 hostname 的 TLS 校验并检查 IP 字面量。服务复用 15 秒空闲保活连接池，停机时关闭。下载拒绝重定向且不携带供应商凭据。异步原件按原索引有界下载并流式计算一次 SHA-256，核对 PNG、JPEG 或 WebP 的签名与 `sharp().metadata()` 宽高后写入私有 COS，再登记资产与实际宽高。HTTP 和工具仅投影脱敏状态与已登记的资产引用。
- 当前用户 Key 显式刷新得到的完整成功目录用于个人发现状态和数量，并为语音准入提供成员依据。chat、image 和 video 使用已上架平台模型及就绪路由，个人发现刷新与这些调用资格独立。路由按 `sourceKind=protocol-reference` 的协议或文档依据，或 `sourceKind=runtime-observation` 的实际运行观察维护。发现快照与历史 92 项清单只提供对应的历史或发现事实。刷新持久化见[供应商规范](../providers.md)，工具权限沿[DSH 契约](dsh.md)。
- 素材删除使用固定 `POST /volc/openapi?Action=DeleteAssetGroup&Version=2024-01-01`，请求只带本地已绑定的 `Id`。只有已受理的显式确认操作可发出一次组删除。供应商按执行时的组成员整体删除。响应 `Result.Id` 须匹配原目标，官方空回执 `Result:{}` 以同一 `Id` 的精确 `GetAssetGroup` 返回 HTTP 404 `ResourceNotFound` 核实。精确不存在的错误信封只接受缺省或空 Result。矛盾的成功和错误字段视为协议不明，DELETE 的明确拒绝须带合法 Error.Code。恢复沿原操作仅做单组查询。业务授权和状态见[素材 API](../apis/materials.md#post-apiv1materialsgroupsiddelete)。空回执语义与删除影响见[OneLink 素材组删除](https://docs.onelinkai.cloud/451001190e0)。

## 万相、可灵数字人与 Gemini

- [万相视频](https://docs.onelinkai.cloud/9714342m0)的 `wan3.0-video`、`wan3.0-video-prime` 使用 `wanxiang-videos`。提交到 `/wanxiang/v1/services/aigc/video-generation/video-synthesis`，带 `X-DashScope-Async: enable`。使用 `output.task_id` 按[任务查询](https://docs.onelinkai.cloud/9714660m0)回查 `/wanxiang/v1/tasks/{task_id}`，只接受同一任务的成功视频地址。
- [可灵数字人](https://docs.onelinkai.cloud/8653497m0)的 `video-kling-v3-avatar` 使用 `kling-videos` 专用路径 `/kling/v1/videos/avatar/image2video`，保留提交路径和任务 ID。请求只携带 `image`、`sound_file`、`prompt` 和 `mode=std`。查询路径附加任务 ID，不能跨普通可灵端点回查。字段依据历史协议样例，账号实测单独核验。
- [Gemini 生图](https://docs.onelinkai.cloud/8755029m0)的 `gemini-2.5-flash-image`、`gemini-3-pro-image-preview`、`gemini-3.1-flash-image-preview` 使用 `gemini-images`。仅在 `/v1beta/models/{model}:generateContent` 替换白名单内的型号。图片在请求和响应中使用 `inlineData`，纯文本、过滤结果或无效图片不能作为成功产物。各型号参数见[图片接口](../apis/compute.md#post-apiv1computeimages)。

## 管理后台公开模型规格查询

管理员可按已配置路由手动[查询输入格式](../apis/admin.md#post-apiv1adminmodelsfetch-input-formats)。从解析器映射的 `docs.volcengine.com`、`kling.ai`、`developers.openai.com` 固定 HTTPS 页面读取正文，不转发管理员会话或供应商凭据。单页最多 2 MiB，每批并发至多 4 个。每个目标在 10 秒内最多跟随 3 次同厂商白名单内的 HTTPS 重定向，逐跳检查来源，不重试。来源摘要只用于标识文档版本。建议须显式发布才生效，离线补丁不包含 URL。

管理员经 [规格 API](../apis/admin.md#post-apiv1adminonelinkmodel-specs) 手动获取已有模型的规格建议。查询使用固定 `https://api.onelinkai.cloud`，无需供应商凭据。按精确 ID 编码为单段路径，详情调用 `GET /api/v1/models/{id}`。详情与活跃线路均缺少有效且可预填的窗口时，同一批请求至多补查一次 `GET /api/v1/models?listRequest.getAll=true`，仅使用 `data.models` 中型号 ID 精确匹配的模型级窗口。列表 ID 重复时，仅该型号的补查返回 `UPSTREAM_RESPONSE_INVALID`。有单位疑似录错的窗口交给人工核对。详情及列表分别按 512 KiB 与 4 MiB 流式限界，每次请求最多 10 秒（包括读取响应体），每批在途请求最多 4 个（含列表补查）。沿用管理服务关闭取消信号，拒绝重定向，不重试或跨请求缓存。

2026-12-08 的公开接口协议观测确认了成功回执 `code=0`、详情 `data.modelId`／`data.resources`、列表 `data.models` 以及精确不存在回执（HTTP 200、`code=50301`、`data=null`）。只将线路的数字 `status=1` 视为活跃，停用态枚举仍待实际样本验证。额度以 JSON 数字和 `k`／`K`（千）或 `m`／`M`（百万）按十进制换算为正安全整数，保留能精确换算的小数额度，其中详情模型级窗口仅在活跃线路既无有效窗口也未触发单位告警时校验。缺失、`null` 或零表示未声明。已声明的正额度须有具体单位。未知单位、非数字额度、无法换算为正安全整数的已声明额度、非布尔的已声明视觉字段，都使对应型号返回 `UPSTREAM_RESPONSE_INVALID`。网络中断、拒绝跳转及非 2xx HTTP 映射为 `UPSTREAM_UNAVAILABLE`，其中 HTTP 429 映射为 `UPSTREAM_RATE_LIMITED`。请求期限耗尽映射为 `UPSTREAM_TIMEOUT`，损坏的响应体与超字节上限映射为 `UPSTREAM_RESPONSE_INVALID`。

优先采用活跃线路已知额度的最小值和差异区间，缺少线路窗口时采用详情模型级窗口，其次采用列表级窗口。活跃线路的 `supportsImageRecognition` 全为 `true` 才建议启用视觉，任一活跃线路明确为 `false` 则建议关闭，其余返回 `null`。窗口为正数且不超过 `8 k` 时返回 `CONTEXT_UNIT_SUSPECT` 并清空窗口建议及区间。线路输出超过本线路窗口或补用的模型级窗口时返回 `MAX_OUTPUT_EXCEEDS_CONTEXT` 并清空输出建议及区间。线路均缺输出返回 `MAX_OUTPUT_MISSING`，有效线路的额度不同返回 `CHANNEL_LIMITS_DIVERGED`。

[批量规格查询](../apis/admin.md#post-apiv1adminonelinkmodel-specs)继续返回原有的九个成功字段。仅[一键回填](../apis/admin.md#post-apiv1adminmodelsautofill)读取详情里的模型级 `inputMethods` 和 `featureReasoning`。这两项的内容或格式异常不影响批量查询。回填要求前者为字符串数组，忽略未知方法，后者为布尔值。缺失、`null`、空数组或过滤后为空均视作未声明。仅显式 `featureReasoning:true` 建议开启推理，不推断档位。

`fetchOneLinkAutofillSpecs` 还从同一份详情的 `data.resources` 读取视频清晰度。只检查 `status === 1` 的线路，在 `priceSetting.rules[].conditions[]` 中仅接受 `key` 等于 `quality` 或 `resolution` 且 `values` 为数组的条件。只保留匹配 `/^(?:\d{3,4}p|\d+k)$/i` 的字符串，转为小写，在线路内跨规则去重。缺失或异常的定价数据直接忽略。无需额外请求，不解压 `pgTemplateJson`，不从官网补清晰度。

只有声明至少一档的线路参与聚合。`video.generate` 的 `fields.resolutions` 取并集，按 `Np` 计 N、`Nk` 计 N × 1000 升序排列，同值按字典序。各线路集合不一致时附 `CHANNEL_RESOLUTIONS_DIVERGED` 和同序的顶层 `commonResolutions`，无公共档位时为 `[]`。没有有效声明时省略清晰度建议，保留草稿原值。批量规格和批量格式接口均不读取定价规则。

回填先按精确型号去重查询 OneLink，再按有效模态选择官网。请求可带 `draft` 协议，只有未传草稿的目标使用已保存路由。只有对话请求需要补查窗口列表。补查失败会报告 `onelink.status='failed'`，详情里已经确认的能力仍生效。仅对话条目透传上述四类额度告警与非空的 `contextRange`、`maxOutputRange`。详情判断视觉时，优先使用活跃线路结论，其次看非空的已知 `inputMethods` 是否包含 `image`。关闭时跳过官网，返回 `officialDocs.status='skipped'`，原因和告警均为 `VISION_DISABLED_BY_ONELINK`。开启时直接查询图片格式，即使旧路由是纯文本也可一次补齐。

中转站未确认时不自动开启媒体输入，仅对已开启的模态补官网格式和适用的参考图张数，视频上限仅提示。返回未确认的官网建议时附 `ONELINK_UNCONFIRMED`。被明确排除的视频参考模态对应空格式列表和零上限。火山 Seedance 仅在输入能力已确认且收窄后三项上限均不超过 16 时可写入现有视频草稿参数，任一超过 16 时只提示人工换算。官方页、版本匹配与草稿规则见[模型字段自动回填](model-autofill.md)。单模型回填先展示预写入预览，管理员整批确认后才写入本地草稿。两种批量接口和单模型回填均不自动发布。

## 使用经验与适用条件

聊天只允许固定 origin 下经路由校验的相对提交路径：`openai-chat` 要求以 `/v1/` 开头且以 `/chat/completions` 结尾（默认 `/v1/chat/completions`），`anthropic-messages` 固定为 `/v1/messages`（兼容固定 Anthropic SDK 精确的 `?beta=true` 查询），不放行 `..`、`//` 或其他路径/查询。两协议统一 Bearer，SDK x-api-key 被移除，无 ambient/native credential 回退。重定向为 error。SDK 通用重试和 Anthropic strict-tool 自动降级重发均关闭。鉴权、端点、并发快照不通过共享环境变量切换。正常响应保留公开 PiAi 编码语义。

固定 `@earendil-works/pi-ai@1.5.0` 按冻结的聊天路由发送缓存策略。`anthropic-messages` 默认用 `short` 在公开 SDK 允许的断点发 `cache_control: {type:'ephemeral'}`，`long` 额外请求 `ttl:'1h'`，`none` 不发送缓存标记。`openai-chat` 依赖上游自动前缀缓存，省略 `prompt_cache_key`、`prompt_cache_retention` 与 SDK 会话关联头。实际缓存可用性和读写量由供应商响应确认。

选中已声明的推理档位时，`openai-chat` 编码 `reasoning_effort`。该协议且 `vendor: 'deepseek'` 的路由额外编码 `thinking.type: 'enabled'`，并保留工具衔接所需的 `reasoning_content`。同一类路由未选档时明确发送 `thinking.type: 'disabled'`，适用于普通对话、剧本协作、压缩摘要、无会话结构化任务及画布文本。`anthropic-messages` 的显式档位对应支持自适应推理的模型，编码 `thinking.type: 'adaptive'` 和 `output_config.effort`。仅支持旧版预算的模型可声明推理支持并省略可选档位。DeepSeek Chat Completions 的两种思考模式均通过 `supportsDeveloperRole: false` 将系统提示编码为 `system`，保留原有提示文本与消息顺序。其他 Chat Completions 和所有 Messages 路由未选档时省略思考控制字段，其他 Chat Completions 未选档时使用 `system` 角色。本地目录和 SDK 协议编码结果不能代替端点的实际档位证据。

固定 SDK 的公开响应观察钩子读取上游明确报告的 `completion_tokens_details.reasoning_tokens`（Chat Completions）或 `output_tokens_details.thinking_tokens`（Messages）。合法值按原计数进入 `model_observations.usage.reasoningTokens`，显式零也保留。字段缺失时省略，输出用量沿 SDK 原值，已经包含的思考 token 不另行累加。提前结束流时，已报告的推理用量可作为 `partial` 观察独立保存。

HTTP 401/403、402、408/504、429 分别分类为鉴权、额度、超时、限流，其他 5xx 是上游失败。400/413/422 响应仅在 1 秒内取得不超过 8 KiB 的完整错误体时识别白名单上下文超限诊断。成功 HTTP 响应里的已知流终止诊断也可识别上下文超限。其他拒绝保持一般失败。非 2xx 响应进入 SDK 前替换为固定诊断，观察只保存白名单 HTTP 状态、供应商请求 ID、用量、终止原因和失败分类。原响应和异常详情不会透传。取消、超时和观察持久化失败分别按实际状态记录。[公开回执错误码](../apis/conversations.md#get-apiv1conversationsidrequestsrequestid)

M3 在声明了上下文窗口的路由上使用同一请求冻结的账号、模型、路径、凭据和取消信号调用漫剧摘要。摘要请求只携带文本。模型返回的正式摘要写入会话日志，隐藏思考和未完成摘要丢弃。检查点同时保留成功图片工具调用中已验证的参考图、蒙版、任务或检查对象 UUID。每轮最多发一次摘要调用。适配器明确归类为 `CONTEXT_OVERFLOW` 时，该次尝试尚未发布非空正文且有用摘要已持久化，才可重发一次当前正文步骤。若该次尝试已发布正文，保留已发流式片段并以 `MODEL_CONTEXT_OVERFLOW` 结算。原始会话日志保留失败尝试，公开历史按既有消息规则投影。此前步骤的正文、该次尝试的隐藏思考和空文本增量不影响恢复。普通限流、上游故障、超时和 SDK 根据体积推测的超窗均无计费重发。单条新消息的估算已达到窗口容量时，仍由供应商判定正常正文请求结果，该轮无摘要调用或自动重发。手动压缩使用本次授权会话的冻结路由和凭据。实际发出的调用按顺序追加到同一请求的 `model_observations`，摘要带 `purpose: compaction`。省略用量时按实际标记未知，记录不携带摘要提示词或上游错误原文。

明确声明视觉输入的 chat 路由沿相同固定端点与认证，通过公开 PiAi 编码向 OpenAI 或 Anthropic 协议发送有界图片预览。预算预检和旧图卸载发生在供应商 transport 启动之前；本地失败或卸载重试不登记虚假的上游调用观察。测试替身的线级成功不等于真实视觉模型已验证，现有 chat verified 也不区分文字与图片。

路由声明的 `maxOutputTokens` 和 `contextWindow` 均须为正安全整数，两项均有值时最大输出须在上下文窗口内。普通 chat 路由解析时以 1024 tokens 作为缺省输出能力，未知供应商上下文保持未知。平台默认 chat 与漫剧结构化任务需要在路由中显式声明输出上限。Mio 向固定 SDK 提交冻结输出能力与业务预算的较小值。已知窗口下，SDK 发包前还按其输入估算和 4,096 tokens 余量收紧 `max_tokens`，最低为 1 token。对话未选档为 16,384 tokens，选档为 32,768 tokens，摘要按窗口另外限制为至多 1024 tokens。结构化任务按模板使用 16,384 或 32,768 tokens，画布文本为 32,768 tokens。普通路由的 HTTP 请求期限和 SDK 流式空闲期限均为 30 秒。明确支持推理的路由可声明最长 120 秒的 `streamIdleTimeoutMs`，并同时用于 HTTP 请求期限和流式空闲期限。普通 check 使用协议替身；独立 conversations-live 经正式用户入口执行真实文本，失败记录实际白名单观察。各协议保留确定性回归，真实验证目标与开发安排沿[万联 PRD](../tasks/onelink-integration/prd.md)与[万联原厂协议路由 PRD](../tasks/onelink-vendor-routing/prd.md)，实际接受范围与限制见对应成果入口。各目标依据对应的成功观察分别验证，尚无成功观察时保持 `unverified`。

无会话提示词沿同一双协议 SDK/transport 执行，每次使用冻结的本人路由快照，不创建会话、工具或持久附件。内联 JPEG、PNG 和 WebP 先核对图片输入能力、格式、数量、像素和字节预算，再按原顺序从请求内存读取。文本与图片同属一条用户消息，系统声明将素材视为不可信输入。`reasoningEffort` 默认省略，显式选择须由 `supportsChatReasoning` 放行，输出剥离 thinking/reasoning 块。沿用 `streamIdleTimeoutMs`，SDK 与网络重试均为零，不注入 `response_format` 或 `json_object`。

局部重绘与消除笔均在写入图片任务前检查 `chat.vision_understand`，执行时使用[双图定位](../providers.md#视觉理解与消除笔)和 `generations.masked-edit@v1`，输出预算为 512 至 1024 tokens。仅明确的 429、404 和上游 5xx 允许切换视觉候选。超时、鉴权失败、中断、无效或截断输出均不重发。首次派发前在 `admitted.eraseVisionObservations` 写入空数组，随后按尝试追加模型和脱敏观测。重启时已开始识图却无冻结指令的任务以 `MODEL_STREAM_INTERRUPTED` 终止。生图降级或恢复复用已冻结的指令。预览和解密凭据只保留在请求内存中。

结构化首轮仅在明确 `stop` 且 Spec 校验失败并声明 repair 时允许一次 `structured-repair`；首轮或修复收到 `max-tokens` 都以 `MODEL_OUTPUT_TRUNCATED` 失败。修复取路由能力与修复预算的较小值，未单独声明修复预算时沿用模板预算。`minOutputTokens` 不足返回 `MODEL_MAX_TOKENS_INSUFFICIENT`，不支持的显式思考档位返回 `MODEL_REASONING_UNSUPPORTED`，均零出站。出站前取消零观测；活动传输取消持久化 `aborted` 后返回 cancelled，非主动取消的未确认流中断返回 `unknown / MODEL_STREAM_INTERRUPTED`。观测落库失败优先返回 `unknown / OBSERVATION_UNAVAILABLE`，包括活动取消；上述 unknown 路径绝不重发。正常调用、修复及纯文本观测分别标识 `structured`、`structured-repair`、`prompt-text`，两次尝试按顺序保留。漫剧结构化任务在每次实际尝试前核对冻结型号和 chat 路由，包括唯一一次修复。最终校验失败时按各轮的观测追加脱敏校验摘要，每轮最多 10 条，仅含受控字段路径、错误类型和固定消息。只在观测持久化后、实际 HTTP 200 且终止为 stop/max-tokens 时登记 chat 验证；验证写入失败沿既有对话语义记录脱敏诊断，不推翻已持久观察。普通回归使用[双协议替身](../../tests/prompts/runner.test.ts)，真实模型及业务接受另行取证。

已实现的 MiniMax 配音与复刻沿[语音路由声明](../providers.md#音频操作和音色登记)固定相对路径。接收任务时冻结精确模型、参数、音色及加密凭据并持久化提交意图。配音发送 JSON，复刻发送 multipart，复刻样本须有当次授权和本人资产校验。HTTP 成功仍需解析业务状态和输出；只有确认的供应商结果才写实测验证。提交结果未知时保留原任务；已收到的输出沿本地检查点继续发布。OneLink 音色浏览与刷新查询本人本地库。上架的官方音色适用于本人当前可用的所有已启用 MiniMax TTS 型号。后台录入、发布、下架和试听文件处理均不调用供应商或产生配音任务。[音频 API](../apis/audio.md)

旧地址归一化允许其他 host 原样通过，不能作为允许列表复用；旧 TLS 补链、回退和重试没有作为当前必需能力搬入。旧预设及其冲突仅是迁移参考。其余非文本协议路径、错误和生成重试在后续真实消费者出现时另行采纳，不从目录成功推导 Messages、图片、MiniMax 或素材线路可用。

## 验证入口与变更影响

[确定性协议/权限测试](../../tests/providers/providers.test.ts)与[live 审计单测](../../tests/compute/live-image-audit.test.ts)覆盖固定地址、限界、错误与关闭；[独立目录 live 入口](../../tests/providers/providers-live.ts)与[图片场景化 live 入口](../../tests/compute/live-image-loop.ts)（含[单次生成 POST 审计拦截](../../tests/compute/live-image-audit.ts)，支持 `vidu-async`、`kling-async`、`seedream-sync`、`gpt-sync`、`gpt-edit`、`seedream-45-sync`、`seedream-50-lite-sync` 和 `kling-omni-async`）经实际用户 HTTP 和正式打包 Profile 执行目录发现与受限图片闭环（目录无匹配模型时以 `LIVE_MODEL_NOT_FOUND` fail-closed 停止，0 次上游生成 POST）。单次 POST 审计会拦截 `seedream-50-lite-sync` 多图场景的第二次提交，不能用该入口验收多图。新增场景目前仅说明脚本支持和离线候选，不代表真实调用成功。普通检查不读取 Key 文件或自动联网。改变目标、鉴权、响应解析、凭据范围或新增协议/副作用时，同步业务/API 规范、对应负向验证和此契约；真实结果与静态、打包通过分别报告。
