# Mio 创作工作台接口承接 PRD

**状态**：待评审。本文规划 `miioo` 独立创作工作台（`/workspace/create`：`图片 / 视频 / 配音` 三栏直连生成页）接入 Mio 所需的最小后端改动。创作工作台没有自己的业务文档实体，本文因此**不新建业务模块、顶层控制转发接口或工作台任务表**，只在既有的基本能力函数层（`src/generations/`、`src/audio/`）与中层资产库（`src/asset-library/`、`src/assets/`）原位补齐缺口。本文当前仅交付规划，不改写现行规范、生产源码或数据库；开发授权、候选验证与业务接受沿[当前任务的生命周期](../../coordination.md#当前任务的生命周期)与[规划交付要求](../../coordination.md#规划交付要求)分别记录。核对基线为仓库提交 `16a35cd8`；实施前须以目标基线复核。[任务资料入口](../index.md) · [统一资产库 PRD](../unified-asset-library/prd.md) · [语音与复刻 PRD](../onelink-audio-generation/prd.md) · [旧后端数据迁移 PRD](../legacy-migration/prd.md)

## 1. 定位与架构归属

创作工作台由用户在参数面板上选定模型、比例、分辨率、时长、张数、首尾帧、参考媒体、认证素材或音色，点击后直接生成，在瀑布流里分组回看、重新编辑、保存与下载。**用户本人就是编排者**，因此工作台直接调用基本能力函数，不经过多轮对话 Agent，也不另包一层顶层 `workbench` 控制接口。

| 层级         | 现有模块                                                         | 本 PRD 中的职责                                                                                                                                                            |
| ------------ | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 供应商与驱动 | `src/providers/`、`src/integrations/onelink/`                    | 仅扩展既有能力投影与上游配音/克隆协议字段（`videoCapabilityModes` 补认证素材标记、`audioCapabilities` / `submitAudio` 补 W2 实测支持参数）；模型白名单与凭据解密机制不变。 |
| 基本能力函数 | `src/generations/image/`、`src/generations/video/`、`src/audio/` | 公开 HTTP 生成入口标定工作台来源，登记历史时直接从已落库规整命令生成快照并接管输入持有；公开视频支持 `{materialId}` 单事务原子附着并开放恢复路由；配音与克隆按 W2 扩展。   |
| 中层资产     | `src/asset-library/`、`src/assets/`                              | 生成历史按工作台来源筛选并返回任务分组键；按 Tab 批量清空进回收站；工作台历史输入参考 `history_input` 持久持有、`historyId` 上下文重签与物理 GC 精确联动。                 |
| 上层消费     | `miioo` `CreationPage.jsx`                                       | 外部独立前端仓库，按后端能力声明动态渲染面板并切换直连契约。漫剧、画布、多轮对话工具调用不受影响。                                                                         |

- **不另建工作台控制层的原因**：`src/generations/image`、`src/generations/video`、`src/audio` 各自已具备「HTTP 边界单次严格解析（未知字段即 `400`）→ `mio_provider_model_routes` 路由能力准入、归属与并发配额核验 → 冻结执行快照与单次 POST 提交」三段式防线，用户无法绕过模型白名单传入任意参数或透传 `provider_params`。工作台所需的前置与后置处理直接落在这三条既有公开入口内，避免双层解析与状态双写。
- **不另建工作台任务表的原因**：画布与漫剧建表是为了冻结节点连线或分镜版本并在完成后按乐观锁写回业务文档；创作工作台没有写回对象，任务真相已由 `mio_image_jobs`、`mio_video_jobs`、`mio_audio_jobs` 持有，结果真相已由统一生成历史持有。

### 已确认的决定

以下决定由项目负责人于 2026-11-30 至 2026-12-01 结合 `miioo` 现行实现与仓库源码确认，当前无阻塞启动的产品或契约未决项：

| 决策项                     | 结论                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 公开直连入口即工作台来源   | 请求体**不增加** `source` 字段。公开 HTTP 入口 `POST /api/v1/compute/images`、`POST /api/v1/compute/videos`、`POST /api/v1/audio/jobs` 的成功产出一律登记 `context_type = 'workbench'`；`POST /api/v1/audio/voices/clone` 的试听音频**不**登记工作台来源（仅挂在音色卡片 `previewAssetId`）；对话工具（`src/dsh/*-tools.ts`）、漫剧与画布走各自调用路径，上下文互不混入。                                                                                       |
| 直传参考媒体留存与重新编辑 | 点「重新编辑」时，原先直接上传（未入「我的资产」）的参考图、遮罩、首尾帧、参考音视频在对应工作台历史可用期间继续可回填、可再次生成。工作台历史登记时以 `history_input`（`mio_asset_holders`）接管输入 `assetId`：在历史 `active` 或未过期的开放回收批次内计入去重存储用量并受物理 GC 保护，`purged` 时同语句释放；迁移 `M7` 同步补建同一持有。                                                                                                                  |
| 瀑布流数据范围             | 沿用 `miioo` 现行 `creation_only` 行为：三个 Tab 只展示工作台来源的活动生成历史，全站产出在「资产库 → 生成历史」查看。「清空本页历史」只把本人当前媒体类型下的工作台历史移入 30 天回收站，不影响漫剧、画布、对话产出及「我的资产」副本。                                                                                                                                                                                                                        |
| 卡片收藏                   | 资产级 `is_favorite` 随[统一资产库](../unified-asset-library/prd.md#9-存量归位边界)退役，卡片按钮改为「保存到我的资产」，调用 [`POST /api/v1/personal-library/saves`](../../apis/assets.md#post-apiv1personal-librarysaves)。音色星标属于音色管理，保持不变。                                                                                                                                                                                                   |
| 视频参考图像素校验边界     | 后端不做图片像素宽高解码，保持现行路由白名单与 `src/generations/video/inputs.ts` 前 1024 字节文件头格式校验；3600 万像素限制留在浏览器前端提示，绕过前端的超大图由上游报错快速失败。                                                                                                                                                                                                                                                                            |
| 配音分段情绪标记策略       | 严禁暗中改写用户文本。若 W2 C0 实测 OneLink/MiniMax 不支持行内分段情绪 `{happy}…{/happy}`，后端直接 `400` 拒绝含 `{...}` 标记的文本，并在 `GET /api/v1/audio/models` 将分段情绪能力标为关闭（前端隐藏按钮）；若上游支持整段情绪，改用显式字段 `parameters.emotion` 传参。                                                                                                                                                                                       |
| 录音克隆单源文案与上游校验 | 公开 `POST /api/v1/audio/voices/clone` 不传冗余的 `recordingText` 或静态 `auditionText`，只传 `previewTextVersion`、`scriptId`、`scriptVersion`、`tags`、`notes`，权威脚本与固定试听文案均由服务端常量表直取（对话工具 `src/dsh/audio-tools.ts` 经内部独立调用路径保持原契约不变）。若 OneLink 克隆网关不支持透传 `text_validation` / `accuracy`，不阻塞 W2，如实持久化 `scriptId / scriptVersion` 供审计并将上游 ASR 校验标为未开放能力，不自建本地 ASR 兜底。 |
| 旧 `session / shot` 与音乐 | 旧后端 `creation_sessions`、`creation_shots` 是早期借用的空壳，现行前端已不从中恢复历史，Mio 不重建。旧创作媒体由[迁移 M7](../legacy-migration/prd.md#m6--画布数据--m7--创作数据)直接归入工作台来源的统一生成历史。`音乐` Tab 继续隐藏，归[语音 PRD](../onelink-audio-generation/prd.md)后续切片。                                                                                                                                                              |
| 本地编辑与尾帧             | `miioo` 的图片裁剪/翻转保存在浏览器本地（`useLocalImageEdits`），视频尾帧在前端抽取（`apiGetVideoLastFrame`）。本期沿用前端实现：需要把它们作为参考图或首帧时，经既有 [`POST /api/v1/assets/uploads`](../../apis/assets.md#post-apiv1assetsuploads) 直传，后端不新增登记接口。                                                                                                                                                                                  |

## 2. 源码核对的现状缺口

| 缺口                                       | 源码事实                                                                                                                                                                                                                                                                            | 归属与最小改法                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 公开 HTTP 产出与对话工具产出无法区分       | `POST /api/v1/compute/images` 与 `src/dsh/image-tools.ts` 共调 `createImage`；`POST /api/v1/audio/jobs` 与 `src/dsh/audio-tools.ts` 共调 `jobs.create`；无业务上下文时 `context_type` 为空，且图片/视频默认快照只含 `{name, modelId}`                                               | 基本能力层：仅公开 HTTP 入口（不含 `src/dsh/*-tools.ts` 与克隆任务）向任务命令打入内部工作台标记；历史登记时直接从已落库的规整命令（`row.command.input` / `row.command.request` / `job.input`）组装 `sourceSnapshot`，不改 `dsh` 工具链，不手拼未规整副本。                                                                                                        |
| 直传参考媒体在重新编辑时缺持久持有与重签   | 生图/生视频仅在任务在途持有 `image_input` / `video_input`；[`POST /api/v1/assets/resolve`](../../apis/assets.md#post-apiv1assetsresolve) 无上下文选材只放行活动历史**产出**、活动个人库与有效认证素材，直传参考输入既未移交持久持有，也无法按历史条目重签预览                       | 中层资产与基本能力层：工作台历史登记时安装 `history_input` 持久持有并移交 `asset` 引导持有；`src/assets/gc.ts` 保护活动或未过期开放回收批次关联的 `history_input`；`purgeBatches` 同语句释放；`assets/resolve` 支持 `historyId` 重签。                                                                                                                             |
| 公开视频缺认证素材、能力标记与恢复路由     | 认证素材解析与校验已在 `src/materials/video-references.ts` 实现，能力判定已在 `videoBusinessCapabilities` 实现；但公开入口 `http.ts` / `decodeVideoCreateRequest` 不接受 `{materialId}`、`videoCapabilityModes` 未投影认证素材标记、服务已有 `recover` 但 `http.ts` 未注册路由      | 基本能力层：`videoCapabilityModes` 直接复用 `videoBusinessCapabilities` 投影 `certifiedImages` 布尔位；公开 `POST /api/v1/compute/videos` 原位接受 `{materialId}`，调 `materials.resolveVideoMaterials` 并在 `store.create` 单事务直接写入 `attached`（不走队列专用的 `createForBusiness` / `reserved` 状态机）；注册 `POST /api/v1/compute/videos/{id}/recover`。 |
| 历史接口不能按来源筛选，也不返回分组键     | `mio_asset_history` 已有 `business_task_id`、`output_index` 列，但 [`GET /api/v1/asset-history`](../../apis/assets.md#get-apiv1asset-history) 未支持来源筛选且未输出该两列                                                                                                          | 中层资产：增加可选 `source=workbench`，游标绑定 `source`；响应条目直接输出 `taskId`（`business_task_id`）与 `outputIndex`；前端按 `taskId` 归并同批多图卡片。                                                                                                                                                                                                      |
| 没有按 Tab 清空                            | 只有逐项 [`POST /api/v1/asset-history/deletions`](../../apis/assets.md#post-apiv1asset-historydeletions)（每次最多 200 条）                                                                                                                                                         | 中层资产：新增 `POST /api/v1/asset-history/clear` 集合式批量清空，复用 `replayLibraryWrite` 与逐条独立的开放回收批次语义。                                                                                                                                                                                                                                         |
| 配音参数、克隆元数据与未就绪音色可见性不全 | `POST /api/v1/audio/jobs` 仅支持 `speed / volume / pitch / format`；`mio_provider_voices` 仅在克隆成功落库后插入且 `upstream_id NOT NULL`，无 `tags / notes / cloneStatus / errorCode / deleted_at`；无删除音色接口；`POST /api/v1/audio/voices/clone` 与 `dsh/audio-tools.ts` 共用 | 基本能力层：按 W2 扩展 `src/audio/` 与 `src/providers/onelink/audio.ts`，对话工具走独立内部方法保持既有调用契约不变。                                                                                                                                                                                                                                              |

## 3. 参数流转与跨接口约定

### 参数流转：能力声明 → 前端组装 → 准入固化与重新编辑

创作工作台的参数不再由前端静态字典（原 `miioo` `modelAdapter.js`）维护，统一走「后端能力声明 → 前端动态渲染与收敛提交 → 后端单点准入与快照留存」闭环：

1. **能力声明获取（决定面板画什么控件、开放什么范围）**：均取自管理员在 `mio_provider_model_routes` 配置的已启用路由与驱动能力，前后端均禁止按模型名称写正则猜测能力：
   - **图片**：[`GET /api/v1/providers/onelink/models`](../../apis/providers.md) 的 `items[].image.parameters`（支持模式、比例枚举、分辨率档位、单次张数上限 `maxN`、参考图上限 `maxReferenceImages`、遮罩支持等）。
   - **视频**：[`GET /api/v1/compute/video-capabilities/{modelRef}`](../../apis/compute.md) 返回 `capabilitiesVersion` 与按 `mode` 划分的参数白名单（比例、分辨率、离散时长档位 `durations`/`referenceDurations`、首尾帧要求、多参考媒体类型与数量上限、主体参考、原生音频开关及 `certifiedImages` 认证素材支持标记；当前协议已明确禁用 `multiframe` 与 `multiShot`，不声明未上线模式）。
   - **配音与克隆**：[`GET /api/v1/audio/models`](../../apis/audio.md)（`operation=tts|clone`：语速/音量/音调范围、输出格式、文本上限、样本时长与体积上限，以及 W2 经上游实测后增补的 `voiceModify`、整段 `emotion` 和停顿/语气词/分段情绪支持标记）与 [`GET /api/v1/audio/voices`](../../apis/audio.md)。
2. **前端请求组装（废弃 `miioo` 旧字段）**：前端仅组装当前模型与模式声明允许的字段，视频请求原样带回 `expectedCapabilitiesVersion`：

| 原 `miioo` 请求字段（`creation.js` / `modelAdapter.js`）  | Mio 直连契约处理方式                                                                                                  |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `session_id`、`shot_id`、`project_id`、`save_to_assets`   | 废弃不传；生成成功自动进统一生成历史，点卡片按钮再显式调 `personal-library/saves`                                     |
| `image_count` / `count` / `imageCount`                    | 图片统一为 `n`                                                                                                        |
| `generation_mode` + `reference_mode` 双字段组合           | 视频统一收敛为单字段 `parameters.mode`                                                                                |
| 参考图外链 URL、`attachments`、`audio_urls`、`video_urls` | 先经直传或选材拿到本人 `assetId`、有效 `{materialId}` 或 `voiceRef`，严禁传 URL / `blob:` / `data:`                   |
| `provider_params.live_material` 与 Seedance 名称正则判断  | 废除 `provider_params` 透传包与模型名正则；认证素材直接放入参考槽位 `{materialId}`，由 `certifiedImages` 决定 UI 显隐 |
| 克隆 `recording_text` / `audition_text` 静态正文          | 废弃不传；公开克隆接口只传 `scriptId`、`scriptVersion`、`previewTextVersion`，权威原文与试听文案由服务端常量直取      |

3. **后端准入固化与重新编辑留存**：
   - 各域 HTTP 入口单次校验基本结构并拒绝未知字段；准入层按路由快照核验模型可用性、参数组合、归属与并发配额（视频 `expectedCapabilitiesVersion` 不一致返回 `409 VIDEO_CAPABILITIES_STALE`），产出规整后的任务生效参数与冻结输入引用。
   - 任务结果登记工作台历史时，`sourceSnapshot` **直接从任务已落库的规整生效参数、用户原始展示提示词（含编辑模式，不依赖历史表的 `displayPrompt` 列，且绝不含私有 `providerPrompt` 或上游素材 ID）与有序输入引用（`assetId` / `materialId` / `voiceRef`）生成**，不在 HTTP 层另行手拼第二份参数副本。
   - 用户点击卡片「重新编辑」时，前端读取 `sourceSnapshot`，携带 `{ historyId, assetIds, materialIds }` 调用 [`POST /api/v1/assets/resolve`](../../apis/assets.md#post-apiv1assetsresolve) 一次性重签参考槽位预览并回填表单；因模型下架、认证失效或资产 `available: false` 无法回填的项在面板显式标出，不静默丢弃后直接提交。

### 跨接口公共约定

沿各域现行约定：登录 Cookie 身份，写请求校验精确 Origin 与 JSON 正文，字段 `camelCase`，响应 `no-store`，错误体 `{error:{code,message,requestId}}`，状态码取自 `@mio/foundation/http-status`。

- **来源标记与类型边界**：工作台来源固定记为历史 `context_type = 'workbench'`，`project_id`、`context_id` 为空。类型层用可辨识联合类型（`{ contextType: 'workbench' } | ProjectHistoryContext`）仅放宽 `HistoryRegistration['context']`，保持 `contextHistory` / `markHistorySourceDeleted` 仍强制要求非空 `ProjectHistoryContext`（不引入多余判空）。为 `(owner_id, media_type, completed_at DESC NULLS LAST, history_seq DESC) WHERE state='active' AND context_type='workbench'` 增加部分索引；表列已可空，无需加列。
- **输入参考持有生命周期**：
  - 工作台历史登记时，将本次任务引用的本人输入 `assetId`（图片原图/参考图/遮罩、视频首尾帧/多参考/主体图）写入 `mio_asset_holders(owner_id, asset_id, holder_type='history_input', holder_id=historyId)`，并调用 `handoffAssetBootstrap` 移交直传引导持有。同一底层对象由既有 `mio_storage_holder_changed` 触发器按 `mio_storage_objects` 自动去重计入配额，业务代码不手工维护配额加减。
  - 移入回收站（逐项删除 / 批量清空）与从回收站恢复期间**不增删 `history_input` 行**；`src/assets/gc.ts` 的 `liveHolderConditions` 仅认关联历史为 `active` 或关联开放回收批次未过期（`b.state = 'open' AND b.expires_at > statement_timestamp()`）的 `history_input` 为存活持有。
  - 历史经彻底删除、清空回收站或 30 天到期进入 `purgeBatches` 转为 `purged` 时，在同一 CTE 语句内删除对应 `holder_type = 'history_input'` 行；无其他存活持有方的直传原件进入物理 GC。
- **幂等与在途恢复**：提交与清空沿各入口 `requestId` 幂等。前端沿用 `miioo` 现行做法按账号保存任务编号，刷新后经 `GET /api/v1/compute/images/{jobId}`、`GET /api/v1/compute/videos/{id}`、`GET /api/v1/audio/jobs/{jobId}` 续查；`unknown` 严禁自动重发。跨浏览器在途任务列表不在本期范围。

## 4. 本期开发单元与 C0/C1 安排

| 单元                         | 成果键                                        | 结果                                                                                                                          | 依赖                                                                           |
| ---------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| W1 图片/视频直连与工作台历史 | `workbench-direct-generation-and-history`     | 公开图片/视频登记工作台来源、快照与输入持有；视频显式声明认证素材能力、单事务附着认证素材与恢复；历史筛选、分组键、清空与重签 | `src/generations/`、`src/materials/`、`src/asset-library/`、`src/assets/` 现状 |
| W2 配音参数与录音克隆升级    | `workbench-audio-and-voice-cloning-v2`        | 配音高级参数与能力声明、克隆单源脚本/试听文案与元数据持久化、克隆中/失败音色可见性、删除音色防复活；公开配音登记工作台来源    | `src/audio/` 现状；工作台来源标记随 W1 落地，可先行或并行                      |
| W3 存量归位核验与联调交接    | `workbench-legacy-reconciliation-and-handoff` | 后端完成迁移 M7 工作台历史（含 `history_input` 持有）守恒与重签验收；向外部前端仓 `miioo` 交付契约替换清单并配合联调          | W1、W2、迁移 M7/M8、外部前端                                                   |

### W1 · 图片/视频直连与工作台历史

- **结果与范围**：公开图片、视频入口产出带工作台来源、规整重新编辑快照与 `history_input` 持有的历史；公开视频能力显式声明 `certifiedImages`，创建入口直接接受 `{materialId}` 并开放恢复路由；`assets/resolve` 支持按 `historyId` 重签工作台参考输入；历史接口支持 `source=workbench` 与 `taskId` / `outputIndex`；新增按来源与媒体类型清空。
- **非目标**：不新建 `src/workbench/`、顶层转发控制层或任务表；不新增请求侧 `source` 字段；公开视频不走 `createForBusiness` / `reserved` 队列补偿链；后端不做图片像素宽高解码；不新增跨浏览器在途列表、服务端裁剪登记或尾帧抽取；不改变对话工具、漫剧、画布的生成与历史行为。
- **C0 就绪条件与缺口动作**：
  - 冻结图片与视频工作台 `sourceSnapshot` 的确定字段结构（直接取自落库规整命令，不含私有 `providerPrompt` 或上游素材标识）。
  - 核对 `POST /api/v1/asset-history/clear` 在代表性存量规模（如单用户数千条活动历史）下触发 `mio_storage_holder_changed`（`FOR EACH ROW`）时的执行耗时与 `5s statement_timeout` 风险，确认单事务集合式执行计划可达标。
- **C1 实施顺序**：放宽 `HistoryRegistration['context']` 联合类型、补工作台部分索引与 `history_input` 持有/`gc.ts`/`purgeBatches` 联动 → 扩展 `assets/resolve` 支持 `historyId` 重签 → `videoCapabilityModes` 投影 `certifiedImages` → 公开图片/视频入口接入工作台标记、规整快照、输入持有、视频 `{materialId}` 单事务原子 `attached` 与恢复路由 → 历史接口加 `source`（游标 5 字段强校验）与 `taskId`/`outputIndex`、新增 `clear` 接口 → 同步 `docs/apis/compute.md`、`docs/apis/assets.md`。

| 接口                                                     | 变化与约束                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 扩展 `GET /api/v1/compute/video-capabilities/{modelRef}` | 复用 `videoBusinessCapabilities`，在各 `mode.parameters` 显式输出 `certifiedImages: boolean`。                                                                                                                                                                                                                                                                                                                                                      |
| 扩展 `POST /api/v1/compute/images`                       | 请求形状不变（不加 `source`）。仅公开 HTTP 入口打入工作台来源标记（不改 `dsh/image-tools.ts`）；登记历史时从 `row.command.input` 生成 `sourceSnapshot`，为输入 `assetId` 安装 `history_input` 并移交引导持有。                                                                                                                                                                                                                                      |
| 扩展 `POST /api/v1/compute/videos`                       | 参考槽位允许 `{materialId}`（与 `assetId` 互斥）。复用 `materials.resolveVideoMaterials` 实时校验（不存在 `404 MATERIAL_NOT_FOUND`、模式不支持 `400 VIDEO_MATERIAL_MODE_UNSUPPORTED`、失效 `409 MATERIAL_NOT_ACTIVE`、上游异常 `503 MATERIAL_VERIFICATION_UNAVAILABLE`），在 `store.create` 同事务直接插入 `mio_material_references(state='attached', video_job_id=jobId)`，不设 `providerPrompt`，响应不含上游素材标识。登记与输入持有方式同图片。 |
| 新增 `POST /api/v1/compute/videos/{id}/recover`          | 正文 `{}`，调用已有 `service.recover`：只继续已有检查点的查询与物化，不重发生成。                                                                                                                                                                                                                                                                                                                                                                   |
| 扩展 `POST /api/v1/assets/resolve`                       | 新增可选 `historyId`（UUID v4，与 `canvasId`、`dramaProjectId` 互斥）。单条 SQL 核验该记录为本人 `active` 工作台历史且存在对应 `history_input` 持有后放行重签；不存在、他人、非工作台、回收中或已清除的历史均按本接口统一约定返回 HTTP `200` 与 `{ assetId, available: false }`。                                                                                                                                                                   |
| 扩展 `GET /api/v1/asset-history`                         | 新增可选 `source`（仅接受 `workbench`）；游标固定绑定 `source`（拒绝旧版 4 字段游标，不做双格式兼容）。条目追加 `taskId`、`outputIndex`（`0` 为合法值）。                                                                                                                                                                                                                                                                                           |
| 新增 `POST /api/v1/asset-history/clear`                  | 正文 `{requestId, source:'workbench', mediaType}`；单事务把本人该来源与媒体类型下全部活动历史转为 `recycled` 并逐条建独立开放批次，返回 `200 {clearedCount}`（空集合返回 `0`）。复用 `replayLibraryWrite`：同键同参回放，异参 `409 IDEMPOTENCY_CONFLICT`。                                                                                                                                                                                          |

- **AI 后端契约与实测验收**：
  - 一次生成 4 张图，`GET /api/v1/asset-history?source=workbench&mediaType=image` 返回 4 条同 `taskId`、`outputIndex` 0–3 的条目，与全局历史 `historyId` 一致；对话工具生成的图片不出现在 `source=workbench` 筛选中；带 `source` 切换或伪造 4 字段旧游标返回 `400 QUERY_INVALID`。
  - 直传参考图完成工作台生图/生视频后：任务终结物理 GC 不回收该原件；携带活动 `historyId` 调 `assets/resolve` 返回 `200` + `available: true` 且可直接再次提交生成；移入回收站期间物理 GC 仍保护原件，但 `assets/resolve` 返回 `200` + `available: false`；恢复后重新 `available: true`；彻底删除/到期 `purged` 后，`history_input` 同语句释放、物理 GC 回收无其他持有的原件且去重用量回落。
  - 视频能力接口输出 `certifiedImages`；公开视频带有效 `{materialId}` 提交成功且响应不含上游标识、参考音频不被误剥离；非法/失效/上游异常返回对应既定错误码；`recover` 恢复物化且生成 POST 次数不变。
  - 清空图片 Tab 后，图片工作台历史为空且再次清空返回 `clearedCount: 0`；视频/配音工作台历史、漫剧/画布历史、个人库副本不变；回收站可逐项恢复。
  - 常驻 `mio_dev` 完成一次最小规格工作台生图（含直传参考重新编辑）与生视频。

### W2 · 配音参数与录音克隆升级

- **结果与范围**：音频模型能力接口与配音任务支持经实测确认的 `voiceModify`、整段 `emotion` 及停顿/语气词/分段情绪标记；录音克隆通过单源版本号持久化 `tags`、`notes`、`scriptId`、`scriptVersion`、`previewTextVersion`；`GET /api/v1/audio/voices`（含详情）展示本人克隆中（`pending`）、成功（`ready`）、失败（`failed`）音色；新增 `DELETE /api/v1/audio/voices/{voiceRef}` 删除本人自定义音色并防复活；公开 `POST /api/v1/audio/jobs` 登记工作台来源与规整快照。
- **非目标**：不开放文本音色设计、音乐、歌词、翻唱；不新增请求侧 `source` 字段或接收音频字节的 multipart 入口；不接受冗余 `recordingText` / 静态 `auditionText` 覆盖服务端常量；不对不支持的分段情绪标记做隐式改写降级；不自建本地 ASR 兜底；不改变漫剧、画布与对话工具（`src/dsh/audio-tools.ts`）的配音与克隆调用；`POST /api/v1/audio/voices/clone` 的试听音频不进入工作台配音瀑布流。
- **C0 就绪条件与缺口动作**：
  - 在受控环境对 OneLink MiniMax TTS（`/minimax/v1/t2a_v2`）与克隆（`/minimax/v1/t2a_pro/voice_clone`）做单次有界协议探针：
    - 冻结实际支持的 `voice_modify` 键与范围、整段 `emotion` 枚举、停顿/语气词/分段情绪支持范围；若上游不支持行内 `{happy}…{/happy}`，能力声明中直接关闭分段情绪并由入参校验 `400` 拒绝含 `{...}` 标记的文本；
    - 核实克隆网关是否透传 `text_validation` / `accuracy`：若支持则从服务端 `scriptId/scriptVersion` 常量映射发送；若不支持则记录为上游未开放能力，不阻塞 W2，不自建本地 ASR 兜底。
  - 在服务端常量中固化 `recording_zh_v1`（S01–S10 原文）、`voice_preview_zh_v1` 试听文案及 5 个预置默认标签（`影视配音、电台播音、广告营销、沉稳独白、智能客服`）；标签校验规则锁定为：**去重非空字符串数组，每项 ≤ 12 码点，非预置自定义标签 ≤ 8 个（故总计 ≤ 13 个）**，备注 `notes` ≤ 200 码点。
  - 冻结自定义音色单表生命周期：`mio_provider_voices` 增量增加 `clone_status`（`pending / ready / failed`）、`tags`、`notes`、`error_code`、`deleted_at` 墓碑列并放宽 `pending / failed` 占位行的 `upstream_id` 可空性，克隆提交即分配稳定 `voiceRef`（复用同一游标与查询）；克隆结算与 `DELETE` 共锁同一 `mio_provider_voices` 行，`deleted_at IS NOT NULL` 永不复活（包括后续目录刷新）且不连带删除已生成配音作品。
- **C1 实施顺序**：providers 库音频/音色表增量迁移与常量 → 拆分内部克隆入口保持 `dsh/audio-tools.ts` 兼容、扩展公开克隆入口与音色单表生命周期 → 新增 `DELETE /api/v1/audio/voices/{voiceRef}`（同步 outbox 释放 `provider_voice` 持有） → 扩展 `AudioCapabilities`、`GET /api/v1/audio/models`、`POST /api/v1/audio/jobs` 及 `submitAudio` → 公开配音 HTTP 入口打入工作台来源并由 `store.ts` 从 `job.input` 组装快照 → 同步 `docs/apis/audio.md`。

| 接口                                                                   | 变化与约束                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 扩展 `GET /api/v1/audio/models`                                        | `operation=tts` 的模型能力补齐经 C0 实测核实的 `voiceModify`、整段 `emotion` 与停顿/语气词/分段情绪标记支持声明。                                                                                                                                                                                                            |
| 扩展 `POST /api/v1/audio/voices/clone`                                 | 公开 HTTP 正文为 `{requestId, modelRef, sampleAssetId, name, sampleAuthorization:true, previewTextVersion, scriptId, scriptVersion, tags, notes?}`，拒绝冗余 `recordingText` / `auditionText`；权威脚本与固定试听文案均由服务端常量直取；样本仍实测 10–300 秒、≤ 20 MiB。`dsh/audio-tools.ts` 经内部独立调用保持原契约不变。 |
| 扩展 `GET /api/v1/audio/voices`、`GET /api/v1/audio/voices/{voiceRef}` | 克隆来源条目返回 `cloneStatus`（`pending / ready / failed`）、`tags`、`notes`、脱敏 `errorCode`；排除 `deleted_at IS NOT NULL`；非 `ready` 音色 `generationAvailable = false` 且保留在列表中。                                                                                                                               |
| 新增 `DELETE /api/v1/audio/voices/{voiceRef}`                          | 仅本人自定义音色；对 `mio_provider_voices` 写 `deleted_at` 墓碑并与在途克隆结算共锁互斥，经 outbox 释放音色侧样本/试听持有，保留已生成的配音作品与历史。                                                                                                                                                                     |
| 扩展 `POST /api/v1/audio/jobs`                                         | `parameters` 追加 `voiceModify` 与（若上游支持）整段 `emotion`；不支持的参数或文本标记（含上游不支持的 `{...}` 分段情绪）一律 `400` 拒绝。仅公开 HTTP 入口登记 `context_type='workbench'`（不改 `dsh/audio-tools.ts`），快照直接取自 `job.input`。                                                                           |

- **AI 后端契约与实测验收**：
  - 非法脚本编号/版本号、标签超限/超长、备注超 200 字、携带冗余 `recordingText`/`auditionText`、时长或体积越界、伪造 WAV 头均返回 `400`；同 `requestId` 重试不重复复刻；克隆提交后立即可在 `GET /api/v1/audio/voices` 看到 `pending`，成功转 `ready`、失败转 `failed` 且 `tags`/`notes` 持久保留；非 `ready` 音色发起配音返回 `409 VOICE_UNAVAILABLE`；删除与克隆结算并发时不复活、不误删已生成配音作品；不支持的标记（含未开放的 `{...}` 分段情绪）直接 `400` 快速失败；对话工具 `submit_audio_job` / `clone_audio_voice` 回归全绿且不混入 `source=workbench`。
  - 常驻 `mio_dev` 用获授权样本完成一次克隆（核对试听为固定文案合成）并用新音色完成一次带效果参数的配音。

### W3 · 存量归位核验与联调交接

- **结果与范围**：后端核验迁移 M7 写入的工作台历史及其 `history_input` 持有在三个 Tab 中的展示、排序、删除防复活与重新编辑重签；向外部独立仓库 `miioo` 输出契约替换清单并配合联调。不新增运行时接口。
- **C0**：W1、W2 已合入；迁移工具链具备脱敏快照演练能力；列出 `miioo` 中 `src/api/creation.js`、`src/api/voices.js`、`modelAdapter.js` 需切换的接口与字段清单。
- **C1**：用脱敏存量快照跑通 M7 归位与重签断言，并协助前端仓关闭 Mock 联调。
- **验收分流**：
  - **后端仓必跑（AI 可独立完成）**：脱敏快照下满足“源成功创作媒体数 = 工作台活动历史 + 已删墓碑 + 单列残留”；老账号「我的资产」初始为空；`completedAt` 倒序且 `completedAt = null` 排后；旧多图按 `taskId` 归组；已删墓碑重跑不复活；迁移带参考图的工作台历史经 `historyId` 重签 `available: true`，彻底删除后释放 `history_input` 持有。
  - **外部前端仓联调与人工点测（交回人类 / `miioo` 仓库，不阻塞后端提交）**：`CreationPage.jsx` 移除静态字典与 Mock 后的双账号全链路走查（图片、视频含认证素材、配音含浏览器麦克风克隆、保存到我的资产、清空后回收站恢复、单选与批量下载、已下架模型重新编辑 UI 提示）。

## 5. 开发反防御硬约束（供编码实现严格遵守）

- **边界单次解析（Parse, Don't Validate）**：外部 HTTP 输入的字段白名单、UUID v4、URL 拒绝、槽位互斥、互斥上下文（`canvasId / dramaProjectId / historyId`）、`source=workbench`、脚本与标签格式仅在各域入口层（`src/asset-library/http.ts`、`src/generations/image/http.ts`、`src/generations/video/http.ts` + `contracts.ts`、`src/audio/http.ts`）校验并收窄一次；路由能力约束仅在各域准入层（`admission.ts`、`video-route.ts`、`audio/jobs/service.ts`）按路线配置校验一次。下游 `store.ts` / `execution-store.ts` / `gc.ts` 必须直接信任已收窄类型，禁止二次判空、二次 Schema 解析、像素宽高解码或按模型名写正则分支。
- **实体与命令只读下传（禁重查／禁手拼副本／禁深拷贝）**：公开入口不新建 `src/workbench/`、顶层转发控制层或任务表，不经过 `ConversationService` 转发；`sourceSnapshot` 必须在登记历史时直接读取已落库的规整命令（`row.command.input` / `row.command.request` / `job.input`），禁止在 HTTP 层提前拼第二份参数副本，禁止内部函数重查数据库核验上游已鉴权主体或已加载配置，无原地修改需求时禁止 `structuredClone` / JSON 序列化深拷贝。历史筛选、批量清空、`history_input` 持有安装与 `purgeBatches` 释放均须单事务集合式 SQL 完成，禁止循环逐条查库。
- **快速失败（Fail Fast）**：
  - 未知字段、冗余 `recordingText`/`auditionText`、不支持的参数或标记（含未开放的 `{...}` 分段情绪）、非法脚本/标签、错误或旧版 4 字段游标 → `400`；
  - 生成/克隆提交中非本人或已进 GC 资产 → `404 ASSET_NOT_FOUND`；非本人或不存在认证素材 → `404 MATERIAL_NOT_FOUND`；
  - 同键异参 → `409 IDEMPOTENCY_CONFLICT` / `REQUEST_CONFLICT`；能力版本过期 → `409 VIDEO_CAPABILITIES_STALE`；认证素材失效 → `409 MATERIAL_NOT_ACTIVE`；未就绪音色 → `409 VOICE_UNAVAILABLE`；
  - 认证素材上游实时校验故障 → `503 MATERIAL_VERIFICATION_UNAVAILABLE`；
  - 唯一显式批量语义：`POST /api/v1/assets/resolve` 对缺失、他人、无权、回收态或已进 GC 资产一律按既有契约返回 HTTP `200` + `{ available: false }`。
  - 严禁使用宽泛 `try/catch` 吞错，严禁用 `??` 或 `||` 编造默认值，严禁 falsy 判断覆盖合法的 `0`（`pitch: 0`、`outputIndex: 0`、`clearedCount: 0`、`durationSeconds: 0`）。
- **零无证兼容与零暗中降级**：除正文显式声明的 `dsh/audio-tools.ts` 内部调用路径外，禁止在请求体加冗余 `source` 字段，禁止兼容 `miioo` 旧下划线字段名（如 `image_count`、`session_id`、`provider_params`、`recording_text`），禁止兼容旧版 4 字段历史游标，禁止把公开视频绕道 `createForBusiness` 制造无用的 `reserved` 补偿态，禁止把不支持的分段情绪暗中剥离折算为整段情绪，禁止在网关不支持时自建本地 ASR 兜底，禁止在 `unknown` 状态自动重发生成。
- **验证分流与宿主机只读**：编码阶段以隔离 PG/Redis/RabbitMQ + 受控 COS/OneLink 替身自动化测试、M7 脱敏快照守恒测试及 `mio_dev` 最小规格真实生成作为完成标准；浏览器麦克风采集与权限释放、`miioo` `CreationPage.jsx` 瀑布流/动态面板交互、自定义预览域名内联播放归入人工后置点测清单（Apifox / Web UI / 外部前端仓），编码期间严禁在宿主机下载、安装或启动外部桌面软件。
