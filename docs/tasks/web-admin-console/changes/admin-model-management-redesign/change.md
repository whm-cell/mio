# 模型管理模块重构与垂直业务动态模型配置

```mio-change
{"version":1,"type":"feature","section":"3.1 Unit 1：web-admin-console（后台管理 API、模型策略与独立 Web 控制台）"}
```

将独立管理前端 `mio-admin-web` 的模型治理入口重构为一级菜单「模型管理」及其 4 个二级菜单（动态模型配置、基础模型配置、手动新增模型配置、快捷配置模板），并在 `mio` 后端新增垂直业务动态模型主/备降级绑定、引用保护、上游候选直接忽略、启发式分类补强以及视频/语音初始快捷配置模板种子。

## 实施安排

C0 确认以下边界：

- 垂直业务（首个闭合注册槽位 `image.smart_upscale` 智能超清，操作 `image.generate`）在「动态模型配置」中绑定来自「基础模型配置」或「手动新增模型配置」的已入库模型，支持 1 个主模型与至多 5 个有序降级模型；不要求被绑定模型对 C 端普通选模列表公开（`user_visible` 仅在基础模型配置和手动新增模型配置页管理，普通 C 端目录与提交入口仍严格阻断隐藏模型）。
- 垂直业务列表由后端闭合注册表 `DYNAMIC_SCENE_REGISTRY` 维护，不接受未注册 `sceneKey`；场景未启用或主备模型均不可用时直接返回明确错误码（`SCENE_NOT_ENABLED` / `SCENE_MODEL_UNAVAILABLE`），不静默回退至平台默认模型。
- 垂直业务运行时解析在准入前按优先级顺延可用候选；出站失败降级严格限于 429/5xx/404 闭合白名单，超时结果未知、401/403 与 400 严禁重发降级。
- 正在被垂直业务引用的模型受外键与事务锁保护（删除模型或停用/删除/改坏已启用场景引用路由返回 `409 SCENE_BINDING_IN_USE`）；切换 `user_visible=false` 不受垂直业务引用阻断。
- 非目标：本期不新增万相/Kling 数字人/Veo 运行态/音乐生成/Gemini 生图协议驱动，不做垂直业务级参数覆盖或规则引擎，不引入内存缓存或后台轮询。

C1 分三单元推进：

1. **Unit A（`mio` 后端）**：在供应商域显式迁移新增 `mio_provider_scene_bindings` 与 `mio_provider_scene_binding_models` 及启动校验；实现 `src/providers/scene-routing.ts`、`ProviderService.resolveSceneRouteCandidates` 与锁序内 `409 SCENE_BINDING_IN_USE` 保护；扩展管理端 `GET /api/v1/admin/dynamic-models`、`PUT /api/v1/admin/dynamic-models/{sceneKey}`、`POST/DELETE /api/v1/admin/onelink/ignored` 与 `GET /api/v1/admin/models?originSource=...`；补强启发式分类/厂商推断并在 `mio_admin_seed_history` 以幂等键 `route_templates_video_voice_v1` 补充视频与语音初始模板。
2. **Unit B（`mio-admin-web` 导航与路由表单）**：将侧边栏升级为「模型管理」一级分组与 4 个二级菜单及 URL `?nav=` 持久化；拆解 `RouteEditorDrawer.tsx`，补齐视频 5 驱动、语音 3 操作以及对话推理/缓存/视觉预算可视化表单；升级 `TemplatesPage.tsx` 模态分组与表单/JSON 双模编辑。
3. **Unit C（`mio-admin-web` 四工作台落地与联调）**：交付 `DynamicModelsPage`、`OneLinkModelsPage`、`ManualModelsPage`，同波移除旧 `ModelCatalogPage` 与 `OneLinkImportModal`，补充组件测试并完成本地 `mio_dev` 迁移与联调核验。

## 验收与规范

隔离 PostgreSQL 回归覆盖迁移与启动检查、垂直业务绑定 CRUD/乐观锁/去重与未注册拒绝、隐藏模型允许绑定垂直业务且 C 端仍拦截、删除/停用路由 `409 SCENE_BINDING_IN_USE`、准入前顺延与运行时降级白名单、直接忽略/取消忽略候选、启发式推断样本与视频/语音种子幂等迁移；`mio-admin-web` 全量 `pnpm check` 通过。现行契约与规范见[管理后台 HTTP](../../../../apis/admin.md)与[供应商配置](../../../../providers.md)。
