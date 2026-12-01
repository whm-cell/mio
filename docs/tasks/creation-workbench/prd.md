# Mio 创作工作台接口承接 PRD

**状态**：待评审。本文规划 `miioo` 独立创作工作台（`/workspace/create`：`图片 / 视频 / 配音` 三栏直连生成页）接入 Mio 所需的最小后端改动。创作工作台没有自己的业务文档实体，本文因此**不新建业务模块、顶层控制转发接口或工作台任务表**，只在既有的基本能力函数层（`src/generations/`、`src/audio/`）与中层资产库（`src/asset-library/`、`src/assets/`）原位补齐缺口。本文当前仅交付规划，不改写现行规范、生产源码或数据库；开发授权、候选验证与业务接受沿[当前任务的生命周期](../../coordination.md#当前任务的生命周期)与[规划交付要求](../../coordination.md#规划交付要求)分别记录。核对基线为仓库提交 `16a35cd8`；实施前须以目标基线复核。[任务资料入口](../index.md) · [统一资产库 PRD](../unified-asset-library/prd.md) · [语音与复刻 PRD](../onelink-audio-generation/prd.md) · [旧后端数据迁移 PRD](../legacy-migration/prd.md)

## 1. 定位与架构归属

创作工作台由用户在参数面板上选定模型、比例、分辨率、时长、张数、首尾帧、参考媒体、认证素材或音色，点击后直接生成，在瀑布流里分组回看、重新编辑、保存与下载。**用户本人就是编排者**，因此工作台直接调用基本能力函数，不经过多轮对话 Agent，也不另包一层顶层 `workbench` 控制接口。

| 层级         | 现有模块                                                         | 本 PRD 中的职责                                                                                                                                    |
| ------------ | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 供应商与驱动 | `src/providers/`、`src/integrations/onelink/`                    | 不改动。模型路由白名单、协议编码与凭据解密沿现状。                                                                                                 |
| 基本能力函数 | `src/generations/image/`、`src/generations/video/`、`src/audio/` | 公开直连入口固定登记工作台来源、固化重新编辑快照并移交直传参考持有；公开视频入口接受认证素材、显式声明认证素材能力并开放恢复；配音与克隆补齐参数。 |
| 中层资产     | `src/asset-library/`、`src/assets/`                              | 生成历史按工作台来源筛选并返回任务分组键；按 Tab 一键清空进回收站；工作台历史输入参考持久持有、上下文重签与彻底清除释放。                          |
| 上层消费     | `miioo` `CreationPage.jsx`                                       | 外部前端仓库，按后端能力声明动态渲染面板并切换直连契约。漫剧、画布、多轮对话不受影响。                                                             |

- **不另建工作台控制层的原因**：`src/generations/image`、`src/generations/video`、`src/audio` 各自已具备「HTTP 边界单次严格解析（未知字段即 `400`）→ `mio_provider_model_routes` 路由能力准入、归属与并发配额核验 → 冻结执行快照与单次 POST 提交」三段式防线，用户无法绕过模型白名单传入任意参数或透传 `provider_params`。工作台所需的前置与后置处理（标记 `context_type = 'workbench'`、复用已规整参数写入 `sourceSnapshot`、接管输入参考持有）直接落在这三条既有入口内，避免双层解析与状态双写。
- **不另建工作台任务表的原因**：画布与漫剧建表是为了冻结节点连线或分镜版本并在完成后按乐观锁写回业务文档；创作工作台没有写回对象，任务真相已由 `mio_image_jobs`、`mio_video_jobs`、`mio_audio_jobs` 持有，结果真相已由统一生成历史持有。

### 已确认的决定

以下决定由项目负责人于 2026-11-30 至 2026-12-01 结合 `miioo` 现行实现确认，当前无阻塞启动的产品未决项：

| 决策项                     | 结论                                                                                                                                                                                                                                                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 公开直连入口即工作台来源   | 请求体**不增加** `source` 字段。公开直连入口 `POST /api/v1/compute/images`、`POST /api/v1/compute/videos`、`POST /api/v1/audio/jobs` 的成功产出一律登记 `context_type = 'workbench'`；漫剧、画布与对话工具走各自内部业务调用链，上下文互不混入。                                                                                             |
| 直传参考媒体留存与重新编辑 | 点「重新编辑」时，原先直接上传（未入「我的资产」）的参考图、遮罩、首尾帧、参考音视频在对应工作台历史可用期间继续可回填、可再次生成。工作台历史登记时以 `history_input`（`mio_asset_holders`）接管输入 `assetId`：在历史 `active` 或 30 天开放回收批次内计入去重存储用量并受物理 GC 保护，`purged` 或到期时释放；迁移 `M7` 同步补建同一持有。 |
| 瀑布流数据范围             | 沿用 `miioo` 现行 `creation_only` 行为：三个 Tab 只展示工作台来源的活动生成历史，全站产出在「资产库 → 生成历史」查看。「清空本页历史」只把本人当前媒体类型下的工作台历史移入 30 天回收站，不影响漫剧、画布、对话产出及「我的资产」副本。                                                                                                     |
| 卡片收藏                   | 资产级 `is_favorite` 随[统一资产库](../unified-asset-library/prd.md#9-存量归位边界)退役，卡片按钮改为「保存到我的资产」，调用 [`POST /api/v1/personal-library/saves`](../../apis/assets.md#post-apiv1personal-librarysaves)。音色星标属于音色管理，保持不变。                                                                                |
| 配音与录音克隆             | 前端 2026-11-27 交接中的统一高级配音参数和录音克隆元数据一并纳入本 PRD 的 W2。录音样本仍经私有 COS 直传取得 `sampleAssetId`，应用服务器不接收音频字节。                                                                                                                                                                                      |
| 旧 `session / shot` 与音乐 | 旧后端 `creation_sessions`、`creation_shots` 是早期借用的空壳，现行前端已不从中恢复历史，Mio 不重建。旧创作媒体由[迁移 M7](../legacy-migration/prd.md#m6--画布数据--m7--创作数据) 直接归入工作台来源的统一生成历史。`音乐` Tab 继续隐藏，归[语音 PRD](../onelink-audio-generation/prd.md)后续切片。                                          |
| 本地编辑与尾帧             | `miioo` 的图片裁剪/翻转保存在浏览器本地（`useLocalImageEdits`），视频尾帧在前端抽取（`apiGetVideoLastFrame`）。本期沿用前端实现：需要把它们作为参考图或首帧时，经既有 [`POST /api/v1/assets/uploads`](../../apis/assets.md#post-apiv1assetsuploads) 直传，后端不新增登记接口。                                                               |

## 2. 源码核对的现状缺口

| 缺口                                     | 源码事实                                                                                                                                                                                                                                                                               | 归属与最小改法                                                                                                                                                                                                               |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工作台产出与对话工具产出无法区分         | 公开 `POST /api/v1/compute/images` 走 `createImage`，与对话生图工具同一路径；无业务上下文时历史 `context_type` 为空，`sourceSnapshot` 只含 `{name, modelId}`（[图片存储](../../../src/generations/image/store.ts)、[视频执行存储](../../../src/generations/video/execution-store.ts)） | 基本能力层：公开 HTTP 入口固定走已有业务接缝（图片 `createBusinessImage`、视频 `createForBusiness`、音频任务的 `history`），写入 `context_type = 'workbench'` 与已规整参数快照。对话工具路径不变。                           |
| 直传参考媒体在重新编辑时缺持久持有与重签 | 生图/生视频仅在任务在途持有 `image_input` / `video_input`；[`POST /api/v1/assets/resolve`](../../apis/assets.md#post-apiv1assetsresolve) 无上下文选材只放行活动历史**产出**、活动个人库与有效认证素材，直传参考输入既未移交持久持有，也无法按历史条目重签预览                          | 中层资产与基本能力层：工作台历史登记时安装 `history_input` 持久持有并调用 `handoffAssetBootstrap`；`src/assets/gc.ts` 保护活动及开放回收批次关联的 `history_input`，彻底清除时释放；`assets/resolve` 支持 `historyId` 重签。 |
| 公开视频缺认证素材、能力标记与恢复路由   | 认证 `materialId` 解析与预留已在 [视频业务入口](../../../src/generations/video/business.ts) 与 [素材视频引用](../../../src/materials/video-references.ts) 实现，但公开入口只经 `decodeVideoCreateRequest`；视频能力接口未显式声明认证素材支持；服务已有 `recover`，HTTP 未注册         | 基本能力层：公开 `POST /api/v1/compute/videos` 参考槽位允许 `{materialId}`；`GET /api/v1/compute/video-capabilities/{modelRef}` 显式返回各模式认证素材支持标记；注册 `POST /api/v1/compute/videos/{id}/recover`。            |
| 历史接口不能按来源筛选，也不返回分组键   | [`GET /api/v1/asset-history`](../../apis/assets.md#get-apiv1asset-history) 明确不支持来源筛选，条目不含 `businessTaskId` / `outputIndex`                                                                                                                                               | 中层资产：增加可选 `source=workbench`，条目追加 `taskId`、`outputIndex`；前端按 `taskId` 归并同批多图卡片。                                                                                                                  |
| 没有按 Tab 清空                          | 只有逐项 [`POST /api/v1/asset-history/deletions`](../../apis/assets.md#post-apiv1asset-historydeletions)（每次最多 200 条）                                                                                                                                                            | 中层资产：新增按来源与媒体类型的集合式批量清空，复用逐条删除的开放回收批次语义。                                                                                                                                             |
| 配音参数与克隆元数据不全                 | [`POST /api/v1/audio/jobs`](../../apis/audio.md#post-apiv1audiojobs) 的 `parameters` 仅 `speed / volume / pitch / format`；克隆只收 `{requestId, modelRef, sampleAssetId, name, auditionText, sampleAuthorization}`；没有删除音色接口，列表不区分克隆中/失败                           | 基本能力层：按 W2 扩展 `src/audio/`。                                                                                                                                                                                        |

## 3. 参数流转与跨接口约定

### 参数流转：能力声明 → 前端组装 → 准入固化与重新编辑

创作工作台的参数不再由前端静态字典（原 `miioo` `modelAdapter.js`）维护，统一走「后端能力声明 → 前端动态渲染与收敛提交 → 后端单点准入与快照留存」闭环：

1. **能力声明获取（决定面板画什么控件、开放什么范围）**：均取自管理员在 `mio_provider_model_routes` 配置的已启用路由与驱动能力，前端禁止按模型名称写正则猜测能力：
   - **图片**：[`GET /api/v1/providers/onelink/models`](../../apis/providers.md) 的 `items[].image.parameters`（支持模式、比例枚举、分辨率档位、单次张数上限 `maxN`、参考图上限 `maxReferenceImages`、遮罩支持等）。
   - **视频**：[`GET /api/v1/compute/video-capabilities/{modelRef}`](../../apis/compute.md) 返回 `capabilitiesVersion` 与按 `mode` 划分的参数白名单（比例、分辨率、时长档位或区间、首尾帧要求、多参考媒体类型与数量上限、主体参考、多镜头/多帧、原生音频开关及认证素材支持标记）。
   - **配音与克隆**：[`GET /api/v1/audio/models`](../../apis/audio.md)（`operation=tts|clone`：语速/音量/音调范围、输出格式、文本上限、样本时长与体积上限，以及 W2 增补的 `voiceModify` 和标记支持能力）与 [`GET /api/v1/audio/voices`](../../apis/audio.md)。
2. **前端请求组装（废弃 `miioo` 旧字段）**：前端仅组装当前模型与模式声明允许的字段，视频请求原样带回 `expectedCapabilitiesVersion`：

| 原 `miioo` 请求字段（`creation.js` / `modelAdapter.js`）  | Mio 直连契约处理方式                                                                                       |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `session_id`、`shot_id`、`project_id`、`save_to_assets`   | 废弃不传；生成成功自动进统一生成历史，点卡片按钮再显式调 `personal-library/saves`                          |
| `image_count` / `count` / `imageCount`                    | 图片统一为 `n`                                                                                             |
| `generation_mode` + `reference_mode` 双字段组合           | 视频统一收敛为单字段 `parameters.mode`                                                                     |
| 参考图外链 URL、`attachments`、`audio_urls`、`video_urls` | 先经直传或选材拿到本人 `assetId`、有效 `{materialId}` 或 `voiceRef`，严禁传 URL / `blob:` / `data:`        |
| `provider_params.live_material` 与 Seedance 名称正则判断  | 废除 `provider_params` 透传包与模型名正则；认证素材直接放入参考槽位 `{materialId}`，由能力标记决定 UI 显隐 |

3. **后端准入固化与重新编辑留存**：
   - 各域 HTTP 入口单次剥离未知字段并校验基本结构；准入层按路由快照核验模型可用性、参数组合、归属与并发配额（视频不一致 `expectedCapabilitiesVersion` 返回 `409`），产出规整后的任务生效参数与冻结输入引用。
   - 任务结果登记工作台历史时，`sourceSnapshot` **直接复用任务已通过准入规整的生效参数、展示提示词与有序输入引用（`assetId` / `materialId` / `voiceRef`）**，不在 HTTP 层另行手拼第二份未规整参数副本。
   - 用户点击卡片「重新编辑」时，前端读取 `sourceSnapshot`，携带 `{ historyId, assetIds, materialIds }` 调用 [`POST /api/v1/assets/resolve`](../../apis/assets.md#post-apiv1assetsresolve) 一次性重签参考槽位预览并回填表单；因模型下架、认证失效或资产不可用无法回填的项在面板显式标出，不静默丢弃后直接提交。

### 跨接口公共约定

沿各域现行约定：登录 Cookie 身份，写请求校验精确 Origin 与 JSON 正文，字段 `camelCase`，响应 `no-store`，错误体 `{error:{code,message,requestId}}`，状态码取自 `@mio/foundation/http-status`。

- **来源标记**：工作台来源固定记为历史 `context_type = 'workbench'`，`project_id`、`context_id` 为空。实施时放宽 `HistoryContext` 类型以允许无项目工作台上下文，并为 `(owner_id, media_type, completed_at DESC NULLS LAST, history_seq DESC) WHERE state='active' AND context_type='workbench'` 增加部分索引；表列已可空，无需加列。
- **输入参考持有生命周期**：工作台历史登记时，将本次任务引用的本人输入 `assetId`（图片原图/参考图/遮罩、视频首尾帧/多参考/主体图/关键帧）写入 `mio_asset_holders(owner_id, asset_id, holder_type='history_input', holder_id=historyId)`，并调用 `handoffAssetBootstrap` 移交直传引导持有。同一底层对象按 `mio_storage_objects` 去重计入存储配额；只要关联历史处于 `active` 或未过期的开放回收批次（`mio_recycle_batches.state = 'open'`），`src/assets/gc.ts` 即保留该输入对象；当历史经回收站彻底删除、清空或 30 天到期转为 `purged` 时，同事务删除对应 `history_input` 持有，无其他存活持有方的直传原件进入物理 GC。
- **幂等与在途恢复**：提交与清空沿各入口 `requestId` 幂等。前端沿用 `miioo` 现行做法按账号保存任务编号，刷新后经 `GET /api/v1/compute/images/{jobId}`、`GET /api/v1/compute/videos/{id}`、`GET /api/v1/audio/jobs/{jobId}` 续查；`unknown` 不自动重发。跨浏览器在途任务列表不在本期范围。

## 4. 本期开发单元与 C0/C1 安排

| 单元                         | 成果键                                        | 结果                                                                                                                    | 依赖                                                                           |
| ---------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| W1 图片/视频直连与工作台历史 | `workbench-direct-generation-and-history`     | 公开图片/视频登记工作台来源、快照与输入持有；视频显式声明认证素材能力、支持认证素材与恢复；历史筛选、分组键、清空与重签 | `src/generations/`、`src/materials/`、`src/asset-library/`、`src/assets/` 现状 |
| W2 配音参数与录音克隆升级    | `workbench-audio-and-voice-cloning-v2`        | 配音高级参数与能力声明、克隆元数据与脚本校验、克隆状态列表、删除音色；公开配音登记工作台来源与快照                      | `src/audio/` 现状；工作台来源标记随 W1 落地，可先行或并行                      |
| W3 存量归位核验与前端联调    | `workbench-legacy-reconciliation-and-handoff` | 迁移 M7 工作台历史（含参考输入持有）展示与重新编辑核验；`miioo` 创作页移除静态适配器切换至新契约                        | W1、W2、迁移 M7/M8、外部前端                                                   |

### W1 · 图片/视频直连与工作台历史

- **结果与范围**：公开图片、视频入口产出带工作台来源、规整重新编辑快照与 `history_input` 持有的历史；公开视频能力显式声明认证素材支持，创建入口接受认证素材并开放恢复路由；`assets/resolve` 支持按 `historyId` 重签工作台参考输入；历史接口支持 `source=workbench` 与分组键；新增按来源与媒体类型清空。
- **非目标**：不新建 `src/workbench/`、顶层转发控制层或任务表；不新增请求侧 `source` 字段；不新增跨浏览器在途列表、服务端裁剪登记或尾帧抽取；不改变对话工具、漫剧、画布的生成与历史行为。
- **C0 就绪条件与缺口动作**：
  - 逐条比对 `miioo` 前端现有本地参数守卫（如 `assertVideoReferencePixels` 图像像素/宽高约束、HappyHorse 参考媒体限制等）与 `src/generations/image`、`src/generations/video` 准入层，存在后端漏检项则在 W1 补入准入层，确保非法输入在后端单点拦截。
  - 核对 `GET /api/v1/compute/video-capabilities/{modelRef}` 各 `mode` 的参数输出，确定显式认证素材能力布尔位命名与驱动映射，消除前端按模型名正则判断。
  - 冻结图片与视频工作台 `sourceSnapshot` 结构（直接取自任务规整后的生效参数与有序输入引用，不含内部入模改写词或上游供应商标识），并核对 `history_input` 在登记、回收、恢复、彻底清除/到期及 `src/assets/gc.ts` `hasLiveHolders` 中的锁序与触发器行为。
  - 用代表性数据量核对 `POST /api/v1/asset-history/clear` 的执行计划：单事务集合式写入开放回收批次，保持“每条历史独立开放批次、回收站可单项恢复”语义。
- **C1 实施顺序**：放宽 `HistoryContext`、补工作台部分索引与 `history_input` 持有/GC 规则 → 扩展 `assets/resolve` 支持 `historyId` 重签 → 补齐准入缺口与视频认证素材能力标记 → 公开图片/视频入口接入工作台历史与快照、开放视频 `{materialId}` 与恢复路由 → 历史接口加 `source` 与分组键、新增清空接口 → 同步 `docs/apis/compute.md`、`docs/apis/assets.md`。

| 接口                                                     | 变化与约束                                                                                                                                                                                                     |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 扩展 `GET /api/v1/compute/video-capabilities/{modelRef}` | 各 `mode.parameters` 显式声明是否支持认证素材引用，供前端动态控制认证素材入口显隐。                                                                                                                            |
| 扩展 `POST /api/v1/compute/images`                       | 请求形状不变（不加 `source`）。成功产出登记 `context_type='workbench'`，`sourceSnapshot` 复用已规整生效参数与输入引用，并为输入 `assetId` 安装 `history_input` 持有及移交引导持有。                            |
| 扩展 `POST /api/v1/compute/videos`                       | 参考槽位可传 `{materialId}`（与 `assetId` 互斥），经已有业务入口实时核验本人有效认证状态；失效返回明确重认证错误，网络异常返回 `503`，响应不含上游素材标识。登记与输入持有方式同图片。                         |
| 新增 `POST /api/v1/compute/videos/{id}/recover`          | 正文 `{}`，调用已有 `recover`：只继续已有检查点的查询与物化，不重发生成。                                                                                                                                      |
| 扩展 `POST /api/v1/assets/resolve`                       | 新增可选 `historyId`（UUID v4，与 `canvasId`、`dramaProjectId` 互斥）：核验该记录为本人 `active` 的工作台历史后，允许重签其 `history_input` 关联的本人就绪输入资产；回收中或已清除的历史不放行重签。           |
| 扩展 `GET /api/v1/asset-history`                         | 新增可选 `source`，当前只接受 `workbench`；与 `mediaType` 组合，游标绑定筛选条件。条目追加 `taskId`、`outputIndex`；排序与分页规则不变。                                                                       |
| 新增 `POST /api/v1/asset-history/clear`                  | 正文 `{requestId, source:'workbench', mediaType}`；单事务把本人该来源与媒体类型下全部活动历史转为 `recycled` 并各建开放批次，返回 `200 {clearedCount}`。同键同参回放，异参 `409`。不影响其他来源和个人库副本。 |

- **验收**：
  - 一次生成 4 张图，`GET /api/v1/asset-history?source=workbench&mediaType=image` 返回 4 条同 `taskId`、`outputIndex` 0–3 的条目，与全局历史 `historyId` 一致；对话工具生成的图片不出现在工作台筛选中。
  - 直传一张未保存进「我的资产」的参考图完成生图/生视频且原任务终结后，物理 GC 不回收该原件；携带 `historyId` 调 `POST /api/v1/assets/resolve` 返回 `available: true`，可直接用于再次生成；移入回收站期间物理 GC 仍保留原件，但 `assets/resolve` 对该回收态 `historyId` 返回 `available: false`；从回收站恢复后重新可重签；彻底删除该回收批次后，`history_input` 释放、物理 GC 回收无其他持有的直传原件且存储用量回落。
  - 视频能力接口显式返回认证素材支持位；携带有效 `materialId` 的视频提交成功且响应不含上游标识，认证失效被拦截；卡住的物化可经恢复接口继续且生成 POST 次数不变。
  - 清空图片 Tab 后，图片工作台历史为空，视频/配音工作台历史、漫剧/画布历史、个人库副本不变；回收站可逐项恢复。
  - 常驻 `mio_dev` 完成一次最小规格工作台生图与生视频，历史可见且带直传参考的条目可完成重新编辑重签。

### W2 · 配音参数与录音克隆升级

- **结果与范围**：音频模型能力接口与配音任务支持 `voiceModify` 及经模型能力核验的停顿、语气词、情绪标记；克隆接收并持久化标签、备注、朗读脚本版本与固定试听文案版本；我的音色列表展示克隆中、成功、失败；新增删除本人自定义音色；公开配音登记工作台来源与规整快照。
- **非目标**：不开放文本音色设计、音乐、歌词、翻唱；不新增请求侧 `source` 字段或接收音频字节的 multipart 入口；不改变漫剧、画布、对话中的配音调用。
- **C0 就绪条件与缺口动作**：
  - 在受控环境核实 OneLink MiniMax TTS 对 `voice_modify`（`pitch / intensity / timbre / sound_effects`）、停顿 `<#秒数#>`、语气词与情绪的实际支持范围。站内 `{happy}…{/happy}` 分段情绪若上游不支持，确定是拒绝还是转为整体 `emotion`，不得原样发送导致被朗读出来。
  - 核实克隆链路是否透传 `text_validation`、`accuracy`；不支持时明确拒绝相应校验需求或记录为不启用，不静默忽略。
  - 在服务端常量中固化 `recording_zh_v1`（S01–S10 原文）与 `voice_preview_zh_v1` 试听文案；确认标签规则（默认标签加最多 8 个自定义标签、每个不超过 12 字，不限制已选标签总数）与备注上限 200 字。
  - 确认删除音色与在途克隆结算的行锁顺序，删除后不复活，且不连带删除已生成的配音作品。
- **C1 实施顺序**：providers 库音频表增量迁移与常量 → 扩展克隆入口与音色列表/详情 → 新增删除音色 → 扩展音频模型能力输出、TTS 参数与标记处理 → 公开配音登记工作台来源与快照 → 同步 `docs/apis/audio.md`。

| 接口                                                                   | 变化与约束                                                                                                                                                                                                        |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 扩展 `GET /api/v1/audio/models`                                        | `operation=tts` 的模型能力补齐经 C0 核实的 `voiceModify` 与停顿/语气词/情绪标记支持声明，供前端按能力渲染配音控件。                                                                                               |
| 扩展 `POST /api/v1/audio/voices/clone`                                 | 追加 `previewTextVersion`、`scriptId`、`scriptVersion`、`recordingText`、`tags`、`notes`。`recordingText` 须与服务端对应脚本逐字一致；试听由固定文案合成，不以原录音冒充。样本仍须实测 10–300 秒、不超过 20 MiB。 |
| 扩展 `GET /api/v1/audio/voices`、`GET /api/v1/audio/voices/{voiceRef}` | 克隆来源条目返回 `cloneStatus`（`pending / ready / failed`）、`tags`、`notes`、脱敏 `errorCode`；未就绪音色 `generationAvailable=false`，但保留在列表中。                                                         |
| 新增 `DELETE /api/v1/audio/voices/{voiceRef}`                          | 仅本人自定义音色；与在途克隆结算互斥；释放音色侧持有，保留已生成的配音记录与资产。                                                                                                                                |
| 扩展 `POST /api/v1/audio/jobs`                                         | `parameters` 追加 `voiceModify`；正文中的停顿、语气词、情绪标记按模型声明能力处理，不支持的组合返回 `400`。成功产出固定登记 `context_type='workbench'`，快照复用已规整参数、音色与完整标记文本。                  |

- **验收**：篡改脚本原文、时长或体积越界、伪造 WAV 头均被拒绝；同 `requestId` 重试不重复复刻；标签与备注刷新后保留；克隆中/失败音色可见且不能用于配音；删除与克隆完成并发时不复活、不误删作品；不支持的标记快速失败；工作台配音历史的快照可完整回填。常驻 `mio_dev` 用获授权样本完成一次克隆（核对试听为固定文案合成）并用新音色完成一次带效果参数的配音。

### W3 · 存量归位核验与前端联调

- **结果与范围**：核验迁移 M7 写入的工作台历史及其输入参考 `history_input` 持有在三个 Tab 中的展示、排序、删除防复活与重新编辑；协同 `miioo` 移除静态模型参数字典并切换至新契约。不新增运行时接口。
- **C0**：W1、W2 已合入；迁移工具链具备脱敏快照演练能力；与前端确认 `src/api/creation.js`、`src/api/voices.js`、`modelAdapter.js` 到能力声明与新直连契约的替换清单。
- **C1**：用脱敏存量快照核对 `completedAt` 倒序、`completedAt = null` 排后、已删墓碑不复活、旧多图按 `taskId` 归组、迁移参考输入 `history_input` 持有与 `historyId` 重签，以及旧记录重新编辑时对已下架模型的明确提示；前端关闭 Mock 做双账号联调。
- **验收**：工作台历史数量满足“源成功创作媒体数 = 工作台活动历史 + 已删墓碑 + 单列残留”；老账号「我的资产」初始为空；迁移带参考图的工作台历史可正常重新编辑，彻底删除后释放参考持有；前后端走通图片、视频（含认证素材）、配音（含录音克隆）、保存到我的资产、清空后从回收站恢复、单选与批量下载。

## 5. 开发反防御硬约束（DESIGN-OVER-001）

1. **不新增层**：不建 `src/workbench/`、不建顶层控制转发层、不建工作台任务表或会话/镜头表，不经过 `ConversationService` 转发生成，不在应用进程接收录音字节或打包 ZIP，不在请求体加冗余 `source` 字段。
2. **复用已有业务接缝与已规整快照**：公开入口直接调已有的 `createBusinessImage`、`createForBusiness` 与音频 `history` 接缝；`sourceSnapshot` 必须复用准入层已规整的生效参数与冻结输入引用，不另拼未校验参数副本，也不复制认证素材校验逻辑。
3. **单次解析与能力驱动**：请求结构、UUID、URL 拒绝、槽位互斥、互斥上下文（`canvasId / dramaProjectId / historyId`）、脚本编号只在各域 HTTP 入口解析一次；模型的比例、像素/尺寸、时长、参考数量、语速/音调范围只由 `src/generations/`、`src/audio/` 准入层按路由能力校验，前端与后端均禁止用模型名正则硬编码能力分支。
4. **集合式读写与精确持有交接**：历史筛选、批量清空与 `history_input` 持有安装/释放均用集合式 SQL 单事务完成，不按条目循环查库；直传输入安装 `history_input` 后须移交 `asset` 引导持有，杜绝彻底删除后残留幽灵配额占用。
5. **快速失败**：未知字段、不支持的标记、非法脚本编号返回 `400`；非本人或已被 GC 认领的资产返回 `404`；同键异参、能力版本过期、认证失效、未就绪音色返回 `409`。不用宽泛 `try/catch` 吞错，不用 `||` 覆盖合法的 `0`（如 `pitch: 0`、`outputIndex: 0`）。

## 6. 验证分流

- **编码阶段必跑**：隔离 PostgreSQL、Redis、RabbitMQ 与受控 COS/OneLink 替身下的状态码、幂等重放、能力声明一致性、来源筛选与清空、`history_input` 生命周期（活动/回收/恢复/清除）与物理 GC 持有释放、跨库 outbox、存量归位守恒；常驻 `mio_dev` 下最小规格的真实生图（含直传参考重新编辑）、生视频、配音与样本克隆各一次。
- **人工后置点测**：浏览器麦克风采集与权限释放、`CreationPage.jsx` 瀑布流与动态参数面板交互、预览域名内联播放。编码期间不在宿主机下载、安装或启动外部桌面软件。
