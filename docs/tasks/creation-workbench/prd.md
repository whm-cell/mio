# Mio 创作工作台接口承接 PRD

**状态**：待评审。本文规划 `miioo` 独立创作工作台（`/workspace/create`：`图片 / 视频 / 配音` 三栏直连生成页）接入 Mio 后端的产品规则、薄编排接口、配音与录音克隆增量契约及本期开发单元安排。本文当前仅交付规划，不直接改写现行规范、生产源码或数据库。各开发单元的开发授权、候选验证与业务接受沿[当前任务的生命周期](../../coordination.md#当前任务的生命周期)与[规划交付要求](../../coordination.md#规划交付要求)分别记录。核对基线为仓库提交 `16a35cd8`；实施前须以目标基线复核。[任务资料入口](../index.md) · [统一资产库 PRD](../unified-asset-library/prd.md) · [画布接口承接 PRD](../canvas-integration/prd.md) · [语音与复刻 PRD](../onelink-audio-generation/prd.md) · [旧后端数据迁移 PRD](../legacy-migration/prd.md)

## 1. 定位、已确认决定与退役边界

`miioo` 创作工作台是面向单次/批量多模态素材生产的**无会话参数化直连生成台**（顶部切换 `图片 | 视频 | 配音` 三个 Tab，底部参数坞明确选定模型、比例/分辨率/时长/张数、首尾帧、参考媒体、Seedance 认证素材或配音音色与效果参数，直接提交确定性生成并在瀑布流中分组回看、二次回填编辑、裁剪、抽尾帧、保存与下载）。

在系统架构上，创作工作台**直接编排底层图片、视频、配音与通用媒体计算服务，绝不绕道多轮对话（`ConversationService` / DSH Agent Loop）代理转发**，避免每次点击生成额外消耗聊天模型 Token、增加推理延迟或丢失复杂多模态参数。

### 已确认的核心产品与架构决定

以下决定由项目负责人于 2026-11-30 结合 `miioo` 现行实现明确拍板冻结：

| 决策项                                         | 已确认结论                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **瀑布流数据范围与按 Tab 清空**                | 对齐 `miioo` 现行 `creation_only` 行为：创作工作台的 `图片 / 视频 / 配音` 瀑布流**仅展示创作工作台来源（`contextType = 'workbench'`）的活动生成历史**（全站跨模块产出统一在「资产库 → 生成历史」查看）。点击右上角「清空本页历史」仅将本人当前 Tab 对应媒体类型（`image`、`video` 或 `audio`）下的活动 `workbench` 历史批量移入统一资产库 [U3 30 天回收站](../unified-asset-library/prd.md#7-回收站与物理媒体清理)，绝不误删漫剧或画布生成历史，也不影响已保存到「我的资产」的独立副本。 |
| **卡片收藏动作收敛**                           | 随[统一资产库 PRD](../unified-asset-library/prd.md#9-存量归位边界)退役资产级 `is_favorite` 星标字段与切换接口；创作台结果卡右上角操作统一对接 [U2 `POST /api/v1/personal-library/saves`](../unified-asset-library/prd.md#u2--我的资产文件库搜索与专用本地上传)（「保存到我的资产」）。音色库自身的星标筛选（`PATCH /api/v1/audio/voices/{voiceRef}`）属音色资源管理，独立保留不变。                                                                                                      |
| **一并纳入 11-27 配音与录音克隆差集**          | 将前端最新完成的配音统一高级参数（停顿 `<#s#>`、语气词、分段情绪标记、`voiceModify` 效果器）及浏览器 32kHz 单声道 16-bit PCM WAV 录音克隆新增元数据（`tags`、`notes`、`scriptId` `S01–S10` + `scriptVersion` + `recordingText`、固定试听文案 `voice_preview_zh_v1`、自定义音色 `pending / ready / failed` 列表可见与安全删除）纳入本 PRD `W2` 单元一并补齐，同时保持样本文件经私有 COS 直传（`sampleAssetId`）不经应用服务器代理字节。                                                   |
| **退役旧 `session / shot` 空壳与音乐隐藏边界** | 旧后端 `creation_sessions` / `creation_shots` 仅为早期借用分镜表留下的历史包装壳（现行前端已不再从 `shots` 恢复历史），Mio **不建创作会话表或创作镜头表**；旧库 337 个会话、3,172 个镜头中的有效生成媒体由[旧后端数据迁移 PRD](../legacy-migration/prd.md#m6--画布数据--m7--创作数据) `M7` 直接归入 `contextType = 'workbench'` 统一生成历史。`音乐` Tab 维持前端隐藏与二期非目标（归属[语音与复刻 PRD](../onelink-audio-generation/prd.md)后续切片）。                                  |

## 2. 已有底座复用与薄编排职责切分

Mio 底层模型目录、媒体生成、认证素材校验、媒体处理与统一资产库 `U1–U4` 均已就绪；新增薄模块 `src/workbench/`（及 `src/audio/` 增量扩展）仅承担工作台专属的业务上下文装配、回填快照与分组历史投影：

| 能力域                            | Mio 已就绪可直接复用的底座                                                                                                                                                                                                                                                                   | `src/workbench/`（及 `W2` 音频扩展）唯一负责的增量                                                                                                                                                                                        |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **认证、模型与参数发现**          | 登录 Cookie 鉴权（[认证契约](../../apis/auth.md)）；`GET /api/v1/providers/onelink/models`（[供应商契约](../../apis/providers.md)）、`GET /api/v1/compute/video-capabilities/{modelRef}`（[计算契约](../../apis/compute.md)）、`GET /api/v1/audio/models`（[语音契约](../../apis/audio.md)） | 零重复封装；前端按当前 Tab 直接读取模型目录、默认偏好与能力边界                                                                                                                                                                           |
| **图片与视频生成 + 认证素材联动** | `ImageGenerationService`（含业务侧 `ImageBusinessHistory`）、`VideoGenerationService`（含 `VideoBusinessCreateRequest`）与 `src/materials/video-references.ts`（[漫剧和画布视频中的认证图片引用](../../apis/materials.md#漫剧和画布视频中的认证图片引用)）                                   | 暴露工作台直连提交与在途恢复入口，支持视频携带本人有效认证 `materialId`、首尾帧及多参考图/视频/音频，统一写入 `contextType = 'workbench'` 历史与完整 `reEdit` 回填快照                                                                    |
| **配音生成与录音克隆**            | `src/audio/` 标准 TTS、克隆任务状态机、跨库 `asset-outbox` 持久持有与 `GET /api/v1/audio/voices`（[语音契约](../../apis/audio.md)）；私有 COS 样本直传（[资产契约](../../apis/assets.md)）                                                                                                   | 在 `W2` 扩展 `voiceModify` 与文本标签规则、克隆 `tags / notes / scriptId / previewTextVersion` 持久化、自定义音色 `pending / failed` 列表返回与 `DELETE /api/v1/audio/voices/{voiceRef}`，并将创作台配音产出同步登记 `workbench` 统一历史 |
| **统一历史、保存、回收与下载**    | U1 `mio_asset_history`、`POST /api/v1/assets/resolve`、`POST /api/v1/asset-history/deletions`；U2 `personal-library/saves`；U3 回收站与 7 类持有物理 GC；U4 `downloads/resolve` & `manifest`（[资产契约](../../apis/assets.md)）                                                             | 提供 `contextType = 'workbench'` 按生成批次（`businessTaskId` + 有序 `outputIndex`）聚合的瀑布流查询、`reEdit` 引用可用性标注，以及按 `mediaType` 批量将本人活动 `workbench` 历史移入回收站的清空接口                                     |
| **卡片二次编辑与尾帧提取**        | 私有 COS 直传确认与 `/api/v1/compute/media` `frames.extract`（[计算契约](../../apis/compute.md)）                                                                                                                                                                                            | 将客户端 `<canvas>` 裁剪/翻转上传的本人 PNG 登记为一条 `displayPrompt = null` 的 `workbench` 新生成历史；视频「提取尾帧转首帧」直接复用 `frames.extract` 产出本人候选资产（不写生成历史）                                                 |

## 3. 跨接口通用约定

下表候选路径均带 `/api/v1` 前缀。私有接口统一从 Mio 登录 Cookie 提取可信 `userId`，写请求强制校验允许的精确 `Origin` 与 `application/json` 正文，响应统一带 `Cache-Control: no-store`，字段命名统一 `camelCase`，HTTP 状态码严格复用 `@mio/foundation/http-status`（**严禁引入 `422`**），错误体统一为 `{ error: { code, message, requestId } }`。

- **严格幂等与零 URL 入参**：所有提交生成、裁剪结果登记、按 Tab 清空、录音克隆与删除操作均携带客户端稳定 UUIDv4 `requestId`（同用户同作用域同参回放原结果，异参返回 `409 REQUEST_CONFLICT`）。服务端**严格拒绝任何包含媒体 URL / `blob:` / `data:` 的输入字段**，参考媒体与样本仅接受本人 `assetId`、有效认证 `materialId`（二者单槽位严格互斥）或本人可用 `voiceRef`。
- **双层提示词分离与 `reEditSnapshot` 回填契约**：创作台提交保留用户原始可见 `displayPrompt`（及结构化 `@` 引用槽位元数据，客户端几何裁剪固定 `displayPrompt = null`）写入 `workbench` 历史快照供卡片详情与「重新编辑」精确回填；发往下游模型的 `providerPrompt` 仅存在于生成请求内。读取历史或回填快照时，服务端批量标注所引用的历史参考 `assetId` / `materialId` / `voiceRef` 当前是否仍有效可用，避免前端静默丢弃已失效参考素材后盲目发起生成。
- **跨刷新在途恢复**：工作台持久化本人受理的生成任务记录（关联底层 `imageJobId` / `videoJobId` / `audioJobId` 与输入快照），用户刷新页面、切换标签页或跨浏览器重登后，可直接查询本人未终结或近期工作台任务恢复占位卡片与终态，不再单靠浏览器 `localStorage` 维持任务真相；提交状态 `unknown` 的任务严禁自动重发上游收费 POST。

## 4. 本期开发单元与 C0/C1 规划

按可独立核验的结果拆分为 **W1–W3 三个本期开发单元**推进（生命周期遵循[当前任务的生命周期](../../coordination.md#当前任务的生命周期)）：

| 单元                                      | 绑定成果键（`result.key`）                    | 核心交付结果                                                                                                                                                               | 直接依赖                                                                                    |
| ----------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **W1** 图片/视频工作台与同源分组历史      | `workbench-image-video-and-history`           | 图片/视频（含认证 `materialId`）工作台提交与在途恢复、`reEditSnapshot` 回填、按批次聚合的 `workbench` 瀑布流、按 Tab 清空入回收站、裁剪登记与尾帧提取衔接                  | 既有 `generations/{image,video}`、`materials`、`compute/media`、统一资产库 `U1–U4`          |
| **W2** 配音高级参数与录音克隆契约升级     | `workbench-audio-and-voice-cloning-v2`        | 配音 `voiceModify` 与文本控制标签校验/合成、录音克隆 `tags / notes / scriptId / previewTextVersion` 扩展、自定义音色 `pending/ready/failed` 列表与安全删除、工作台配音闭环 | 既有 `src/audio/`、私有 COS 直传、统一资产库 `U1`（可与 `W1` 并行或紧随其后接入工作台门面） |
| **W3** 存量 `M7` 归位核验与前端创作页联调 | `workbench-legacy-reconciliation-and-handoff` | 对接旧数据迁移 `M7` 核验老账号创作历史在工作台三栏的分组展示、`completedAt = null` 排序与重编回填，完成与 `miioo` `CreationPage.jsx` 端到端联合验收                        | `W1`、`W2`、[旧后端数据迁移 PRD](../legacy-migration/prd.md) `M7/M8`、外部 `miioo` 前端     |

### W1 · 图片/视频工作台直连生成、回填快照、分组瀑布流与快捷二次操作

- **结果与范围 / 非目标**：新建 `src/workbench/` 模块并接入插件装配与账号注销清理，交付创作台图片生成/编辑、视频生成（含首尾帧、多参考图/视频/音频及本人有效 Seedance 认证 `materialId`）、在途任务查询与恢复、客户端几何裁剪 PNG 结果登记、`contextType = 'workbench'` 按生成批次聚合的瀑布流历史分页、单卡/多卡删除（委托 U1）及按 Tab 一键清空（移入 U3 回收站）。**非目标**：不建 `creation_sessions / creation_shots` 表，不代理媒体字节，不含配音与克隆协议升级（归 `W2`），不含 AI 音乐 Tab。
- **C0 就绪条件与缺口动作**：
  - 核对 `src/generations/image/`（`ImageBusinessHistory`）与 `src/generations/video/`（`VideoBusinessCreateRequest` + `src/materials/video-references.ts`）现有业务调用契约，确认 `context: { type: 'workbench', id: taskId }` 在 U1 `mio_asset_history`、`POST /api/v1/assets/resolve` 及共享物理 GC 7 类持有中的枚举与锁序兼容（工作台自身不额外长期锁死已被用户从历史和回收站彻底清除的原件）；
  - 冻结 `reEditSnapshot` JSON 结构（覆盖 `mediaType`、`modelRef`、`displayPrompt`、有序参考槽位 `references`、首尾帧、认证 `materialId`、比例/分辨率/时长/张数/水印/原生音频开关）及单页按批次聚合上限（对齐前端图片/视频每页 6–18 组批次，`completedAt DESC` 且存量 `null` 排后稳定游标分页）；
  - 明确「按 Tab 清空本页历史」单事务边界：按 `(ownerId, contextType = 'workbench', mediaType)` 将当前全部 `state = 'active'` 历史写入 U3 开放回收批次并返回 `{ clearedCount }`，不设异步轮询表。
- **C1 实施顺序与候选接口**：先落地工作台任务/快照表显式迁移、连接池白名单（同驻媒体库 `MIO_ASSETS_DATABASE_URL`）与账号注销清理 → 接入图片/视频提交、认证素材预检与在途恢复 → 实现裁剪 PNG 登记与尾帧提取衔接 → 实现 `workbench` 聚合历史分页与按 Tab 清空接口。

| 接口（候选 / 复用）                                                                                                                                                              | 行为与关键约束                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 新增 `POST /api/v1/workbench/generations`（`image` / `video`）                                                                                                                   | 传 `requestId`、`kind`（`image` \| `video`）、`modelRef` 与对应参数（支持 `assetId` 参考、首尾帧及视频 `materialId`）；冻结 `reEditSnapshot` 并委派底层生成服务，成功产出自动以 `workbench` 上下文按 `outputIndex` 登记 U1 历史。                              |
| 新增 `GET /api/v1/workbench/tasks`、`GET /api/v1/workbench/tasks/{taskId}`、`POST /api/v1/workbench/tasks/{taskId}/recover`                                                      | 按本人及可选 `kind` / `activeOnly` 查询工作台任务状态、已物化卡片 `{ index, historyId, assetId }`、`reEditSnapshot` 与错误码；支持跨刷新恢复与受控检查点继续物化（`unknown` 零重发）。                                                                         |
| 新增 `POST /api/v1/workbench/image-edits`                                                                                                                                        | 接收浏览器 `<canvas>` 裁剪/翻转后经私有 COS 直传确认的本人 ready PNG `assetId` 与来源元数据，单事务登记一条 `displayPrompt = null`、`contextType = 'workbench'` 的新生成历史并返回卡片摘要。                                                                   |
| 新增 `GET /api/v1/workbench/history`                                                                                                                                             | 必填或可选 `mediaType`（`image` \| `video` \| `audio`）、`cursor`、`limit`；仅查询本人 `state = 'active'` 且 `contextType = 'workbench'` 的统一历史，按生成批次聚合同组有序 `cards[]`（共享 U1 `historyId`）并附带 `reEditSnapshot` 与参考资产当前可用性标记。 |
| 新增 `POST /api/v1/workbench/history/clear`                                                                                                                                      | 传 `requestId` 与 `mediaType`（`image` \| `video` \| `audio`），单事务将本人该媒体类型下全部活动 `workbench` 历史移入 U3 30 天回收站，返回 `200 { clearedCount }`；不影响漫剧/画布历史与个人库副本。                                                           |
| 复用 U1 `POST /api/v1/assets/resolve`、`POST /api/v1/asset-history/deletions`，U2 `personal-library/saves`，U4 `downloads/*` 及 `POST /api/v1/compute/media`（`frames.extract`） | 批量换取原图/封面/预览视频/私有 HLS 短签；单删/批删卡片入回收站；右上角一键「保存到我的资产」；单张/批量流式 ZIP 下载；视频卡片提取尾帧作为输入框首帧候选（不写生成历史）。                                                                                    |

- **可观察验收与接受条件**：
  - 隔离 PostgreSQL + 受控替身完整覆盖：一次生 4 图在 `workbench/history` 聚合为 1 组 4 卡且与全局 `GET /api/v1/asset-history` 共享同一批 `historyId`；单删其中 1 张后该组剩 3 张；携带有效 `materialId` 提交视频成功映射上游引用且响应零 `supplier_asset_id` 泄露，认证失效明确拦截；`reEditSnapshot` 在参考资产被删后准确标记不可用；本地裁剪 PNG 生成 `displayPrompt = null` 新卡片，提取尾帧不产生生成历史；`history/clear` 仅清空目标 Tab 的 `workbench` 历史（可从 U3 回收站恢复），漫剧/画布历史与已保存「我的资产」副本零受损；
  - 常驻 `mio_dev` 完成最小规格工作台生图与生视频入 `workbench` 历史、重签读取及跨刷新恢复实测通过。

### W2 · 配音高级参数、录音克隆契约升级与工作台音频闭环

- **结果与范围 / 非目标**：对接 `miioo` 2026-11-27 配音与声音克隆最新规范，升级 `src/audio/` 并打通工作台 `audio` Tab：支持统一高级配音参数（`voiceModify` 效果器、停顿 `<#s#>`、语气词模型边界校验与站内情绪标记处理），扩展录音克隆元数据（`tags`、`notes`、版本化十段朗读脚本 `S01–S10` 校验、固定试听文案 `voice_preview_zh_v1`），在自定义音色列表保留展示 `pending / ready / failed` 记录，补齐本人自定义音色删除接口，并将工作台配音结果接入 `workbench` 统一历史与详情回读。**非目标**：不开放已取消的文本音色设计（`/v1/voice_design`），不开放 AI 音乐/歌词/翻唱，**不新增经应用服务器中转原始音频字节的 multipart 上传路由**（前端录音转 32kHz WAV 后统一走既有私有 COS 直传取得 `sampleAssetId`）。
- **C0 就绪条件与缺口动作**：
  - **上游网关协议核实**：在受控环境核实当前 OneLink `/minimax/v1/t2a_v2`（及长文本异步路径）对 `voice_modify`（`pitch / intensity / timbre / sound_effects`）、停顿 `<#0.01..99.99#>`、语气词（如 `speech-2.8-hd/turbo` 限定）与分段/整体 `emotion` 的真实支持边界（严禁将站内 `{happy}...{/happy}` 花括号原样裸发给不支持的上游导致直接朗读花括号）；核实克隆链路对 `text_validation` / `accuracy` 的网关透传支持度，不支持的字段明确拦截或按实证策略处理，不静默假装生效；
  - **固定朗读脚本与试听文案冻结**：在服务端受控常量中内置 `recording_zh_v1`（`S01–S10` 十段完整原文）与 `voice_preview_zh_v1` 固定试听文案，校验客户端传入的 `(scriptId, scriptVersion, recordingText)` 与服务端内置原文逐字一致，且试听资产固定由 `voice_preview_zh_v1` 合成（绝不用原始录音冒充克隆试听 `previewAssetId`）；
  - **音色标签与删除竞态边界**：确认 `mio_provider_voices` / `mio_audio_jobs` 增量列（`tags text[]` 允许默认标签加最多 8 个不超过 12 字的自定义标签，不错误收紧已选总标签数；`notes` 最多 200 字；脚本审计字段），明确 `DELETE /api/v1/audio/voices/{voiceRef}` 与后台克隆任务落库的数据库行锁互斥（防删后复活，删除自定义音色释放样本/试听音色侧持有但**绝不连带删除**已生成的历史配音作品）。
- **C1 实施顺序与候选接口**：先执行 `providers` 库音频表显式增量迁移与脚本常量固化 → 扩展 `POST /api/v1/audio/voices/clone`、`GET /api/v1/audio/voices`（自定义音色含 `pending / ready / failed` 态）与 `DELETE /api/v1/audio/voices/{voiceRef}` → 扩展 TTS 参数解析支持 `voiceModify` 与受控文本标签处理 → 在 `POST /api/v1/workbench/generations` 接入 `kind: 'audio'`，将完整序列化原文（含停顿/情绪/语气标签）、音色快照与 `voiceModify` 存入 `reEditSnapshot` 及音频作品记录，并经跨库 outbox 幂等写入 `contextType = 'workbench'` 统一生成历史。

| 接口（候选 / 扩展）                                                                  | 行为与关键约束                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 扩展 `POST /api/v1/audio/voices/clone`                                               | 在既有 `{ requestId, modelRef, sampleAssetId, name, sampleAuthorization: true }` 基础上扩展接收 `previewTextVersion`（`voice_preview_zh_v1`）、`scriptId`（`S01–S10`）、`scriptVersion`（`recording_zh_v1`）、`recordingText`、`tags`（字符串数组）、`notes`（可选，`<= 200` 字）；强制解码实测 WAV/MP3/M4A `10–300` 秒且 `<= 20 MiB`，幂等防重计费。 |
| 扩展 `GET /api/v1/audio/voices`、`GET /api/v1/audio/voices/{voiceRef}`               | `source=voice_cloning`（我的音色）返回 `cloneStatus`（`pending \| ready \| failed`）、`tags`、`notes`、`favorite`、`previewAssetId`（仅克隆合成试听）与脱敏 `errorCode`；未 `ready` 音色 `generationAvailable = false` 禁止选入配音，但保留在列表中供轮询与排错。                                                                                     |
| 新增 `DELETE /api/v1/audio/voices/{voiceRef}`                                        | 校验本人自定义音色归属，单事务标记音色删除并与在途克隆结算互斥（防删后复活），释放音色试听/样本持有；历史已生成的配音记录与资产完整保留。                                                                                                                                                                                                             |
| 扩展 `POST /api/v1/audio/jobs` 与 `POST /api/v1/workbench/generations`（`audio`）    | 支持长短文统一异步任务受理、`voiceModify`（`pitch / intensity / timbre / soundEffects`）及经模型能力校验的停顿/语气词/情绪处理；保存含标签的原始序列化文本供「重新编辑」无损恢复；成功发布后在 `workbench/history`（`mediaType=audio`）可见。                                                                                                         |
| 复用 `PATCH /api/v1/audio/voices/{voiceRef}`、`GET /api/v1/audio/records/{recordId}` | 维持官方音色与我的音色星标开关及「仅显示星标」筛选；音频详情弹窗读取音色快照、实测时长与完整配音参数。                                                                                                                                                                                                                                                |

- **可观察验收与接受条件**：
  - 隔离回归覆盖：10 段脚本原文篡改拦截、`< 10s` / `> 300s` / `> 20 MiB` / 伪造 WAV 头拒绝、同 `requestId` 重试零重复上游复刻、`tags`（默认+8 自定义）与 `notes` 持久化、`pending -> ready / failed` 列表可见且未就绪音色拒绝合成、删除音色与后台完成并发不复活且不误删既有配音作品、不支持语气词/情绪标记的模型或非法标签快速失败不裸读花括号、长短文统一受理并落入 `workbench` 音频历史且 `reEditSnapshot` 完整保留情绪/停顿/`voiceModify`；
  - 常驻 `mio_dev` 使用获授权 32kHz WAV 样本完成 1 次真实克隆（核对试听为固定文案合成结果而非原录音）并用新 `voiceRef` 完成 1 次带效果参数的配音闭环。

### W3 · 存量 `M7` 创作数据归位核验与前端创作页联调

- **结果与范围 / 非目标**：对接[旧后端数据迁移 PRD](../legacy-migration/prd.md) `M7/M8` 与[统一资产库 PRD](../unified-asset-library/prd.md#u5--存量归位对账与跨业务联合验收) `U5`，核验旧库 337 个创作会话、3,172 个镜头迁入 `contextType = 'workbench'` 后的分组历史展示、时间排序、删除防复活与重编回填兼容性，协同外部前端仓库 `miioo` 完成 `CreationPage.jsx` 切换新接口的端到端验收。**非目标**：不在 Mio 运行时代码导入迁移脚本，不为旧失效模型伪造可用路由。
- **C0 就绪条件与缺口动作**：`W1`、`W2` 及迁移工具链（`M1–M8`）已在代码基线就绪；与前端确认 `miioo` `src/api/creation.js`、`src/api/voices.js` 到 `/api/v1/workbench/*`、`/api/v1/audio/*`、`/api/v1/personal-library/saves`、`/api/v1/downloads/*` 的字段映射清单。
- **C1 实施要点**：使用脱敏存量创作快照验证迁入记录在 `GET /api/v1/workbench/history` 的分页顺序（真实 `completedAt` 倒序、`completedAt = null` 稳定排后、已删墓碑 `state = 'purged'` 不复活且不阻塞 GC）、旧多图同批聚合及旧记录点「重新编辑」时的参数回填与下架模型明确提示；配合 `miioo` 前端关闭 Mock（`VITE_USE_MOCK=false`）执行双账号隔离联调。本单元不新增运行时公共 HTTP 接口。
- **可观察验收与接受条件**：
  - 存量创作归位满足 `源成功创作媒体数 = workbench 活动历史数 + purged 墓碑数 + 单列无法映射残留数`，老账号「我的资产」初始为空库，漫剧/画布直传素材零混入 `workbench/history`；
  - 前后端联验走通图片、视频（含认证素材与尾帧转首帧）、配音（含浏览器录音转 WAV 直传克隆与高级参数再编辑）、保存到我的资产、按 Tab 清空历史后去回收站恢复、单选/多选下载全链路。

## 5. 开发反防御硬约束（DESIGN-OVER-001）

1. **边界单次解析，模型规格唯一委派下游准入层（Parse, Don't Validate）**：请求体结构、UUIDv4 格式、禁用一切 URL/`blob:`/`data:` 字段、单槽位 `assetId` 与 `materialId` 互斥及克隆脚本编号对照，仅在 `src/workbench/http.ts` 与 `src/audio/http.ts` 入口完成**唯一一次**严格解析并转为只读强类型；各模型的允许比例、分辨率、时长、最大参考图数、音色语速/音调范围**唯一由 `src/generations/` 与 `src/audio/` 准入层校验**，`src/workbench/` 严禁重复抄写一套模型参数白名单。
2. **零空壳表、零聊天绕行、零字节中转**：严禁新建 `mio_creation_sessions`、`mio_creation_shots` 或独立三表媒体副本；严禁调用 `ConversationService` 转发工作台生成请求；严禁在 Node 应用进程接收浏览器录音二进制流或服务端流式打包 ZIP 字节。
3. **只读下传与批量解析（禁 N+1 / 禁无意义深拷贝）**：`GET /api/v1/workbench/history` 通过单次受控 SQL 窗口/关联读取本页批次及有序卡片，参考资产可用性通过单次批量集合查询判定，严禁按卡片在循环内逐条查库，严禁使用 `structuredClone` 或 `JSON.parse(JSON.stringify(...))` 拷贝只读快照。
4. **快速失败与精确状态码（Fail Fast）**：未知或额外字段、空文本、不支持的情绪/语气标签、非法脚本编号统一返回 `400`；非本人或已被物理 GC 认领的资产统一返回 `404`；`requestId` 异参、认证素材失效或未就绪音色合成统一返回 `409`；严禁使用宽泛 `try/catch` 吞错返回空数组，严禁用 `||` 覆盖合法的 `0`（如 `pitch: 0`、`outputIndex: 0`、`timestampSeconds: 0`）。

## 6. 验证分流与宿主机只读边界

- **AI 契约自测边界（编码阶段必跑）**：隔离 PostgreSQL、Redis、RabbitMQ、Worker B 实际媒体解码与受控 COS/OneLink 替身下的全部 HTTP 状态码、幂等重放、跨库 outbox、回收站联动、GC 持有释放及存量归位守恒断言；常驻 `mio_dev` 下的最小规格单次真实图片、视频、TTS 与 WAV 样本克隆 API 闭环。
- **人工后置点测清单（交回 Web UI / 真机联调，不作为后端编码阻塞门禁）**：Chrome / Edge / Safari 浏览器 `getUserMedia` 麦克风真实人声采集与权限释放、`CreationPage.jsx` 瀑布流布局与光标跟随菜单定位、自定义预览域名内联播放观感。编码期间严禁在宿主机下载、安装或挂载任何外部桌面软件或 GUI 客户端。
