# 用户服务商 HTTP 契约

仅在完整配置供应商域与认证后注册。[API 导航](index.md) · [服务商配置、迁移与验证](../providers.md) · [万联出站集成](../integrations/onelink.md)

## 本域共同约定

身份来自登录 Cookie 的 Authentication.identity，服务 Bearer 不能替代用户。身份与资源归属取自认证会话。OneLink 使用固定服务地址。自定义卡接受公网 HTTP/HTTPS Base URL 与认证方式，管理员可另外开放 Mio 插件进程所在环境的回环地址。写入要求精确允许 Origin，JSON 写入使用 application/json。GET 提供 Origin 时也须匹配。OPTIONS 无需登录，需允许 Origin。JSON 最多 8192 字节、10 秒，拒绝额外字段/非法类型；读取正文前完成单次登录鉴权。

错误为 `{error:{code,message,requestId}}`，所有响应 no-store，带 X-Content-Type-Options 与 X-Request-Id，不透传源错误或凭据。通用状态：400 BODY_INVALID/QUERY_INVALID，401 UNAUTHORIZED，403 ORIGIN_DENIED/ORIGIN_REQUIRED，404 NOT_FOUND/PROVIDER_NOT_CONFIGURED，405 METHOD_NOT_ALLOWED，408 BODY_TIMEOUT，413 BODY_TOO_LARGE，415 JSON_REQUIRED，409 PROVIDER_REVISION_CONFLICT，503 PROVIDER_UNAVAILABLE。

ProviderView 保留 `id/type/enabled/hasKey/masked/credentialVersion/revision/defaultImageWatermark/defaultVideoWatermark`，并提供：

- `catalog={version,credentialVersion,succeededAt,current,stale}`：从未成功时前三项 null；轮换保留旧成功版本但 current=false；同凭据最近失败时 stale=true。
- `credentialAuthState=unchecked|valid|rejected`。
- `lastAttempt=null|{seq,credentialVersion,startedAt,finishedAt,status,error}`，status 为 running/connected/failed，进行中 finishedAt=null。
- `discovery=null|{credentialVersion,refreshSeq,checkedAt,status,scope:'models-only',ids,error}`：最近完成的本凭据尝试；失败 ids=[]，不能代替 catalog 判断成功快照，升级承接的旧成功通过 catalog 展示。

revision 在配置/模型展示信息/偏好修改、刷新开始及结束递增（平台模型路由更新独立递增路由 `declarationVersion`）；客户端修改先读取最新值。

## GET /api/v1/providers

身份：当前登录用户。

输入：无查询参数。

成功：200 `{customProvidersEnabled,customProvidersAllowLoopback,onelink,customProviders}`。总开关与回环开关均启用时，`customProvidersAllowLoopback` 为 `true`。`onelink` 为本人 OneLink 配置或 null。各张卡片包含启用状态、`sortOrder`、`modelCount`、水印、凭据状态和 `revision`。OneLink 固定排在首位，模型数按其现有配置目录统计。自定义卡另含名称、Base URL、协议与认证方式。关闭总开关或回环开关后，仍可查看已保存的卡片。

错误：见本域共同约定。

副作用：只读。

## GET /api/v1/providers/models

身份：当前登录用户。

输入：可选单个 `category=chat|image|video|voice|music`。

成功：200 `{items,defaults,scenes}`。目录条目沿用 OneLink 目录的用途资格结构，附带 `providerId`、`providerKind` 和 `providerName`。自定义模型引用为 `custom:model:<uuid>`。常规默认按当前可用卡片和个人偏好解析。普通图片使用各条目的 `image` 能力及参数，其中可执行的生成模型可设为个人图片默认。自定义图片的 `verification.status` 为 `unverified`，运行结果以原任务为准。纯扩图模型在卡内目录可见，只用于 `image.outpaint` 场景。解析顺序见[服务商规范](../providers.md#自定义服务商)。

撤销回环权限后，回环卡的对话、图片、视频和语音模型退出 `items` 与有效默认。未装配视频执行器时，自定义视频模型也不参与目录和默认选择。卡内已保存的声明和偏好继续可读。

`scenes` 独立于 `category` 筛选。视频智能超清 1080P、4K 和去字幕沿用下文 `GET /api/v1/providers/onelink/models` 的可用状态和错误原因。视频场景只使用 OneLink，忽略自定义卡和图片默认模型。

消除笔与局部重绘均要求 `image.inpaint` 和 `chat.vision_understand`，两者只支持 OneLink，分别投影可用状态。本人未配置或已停用 OneLink，且自定义总开关开启并有启用的自定义卡时，两个场景均返回 `{available:false,reason:"SCENE_CUSTOM_PROVIDER_UNSUPPORTED"}`，准入返回同码的 409。自定义默认图片模型即使支持 PNG 蒙版也无法承接。

图片智能超清、局部涂抹重绘和扩图须先启用场景。本人 OneLink 账号就绪，且至少一个主备模型有已启用且合法的 `image.generate` 路由时，场景可用，优先选择 OneLink。OneLink 未满足上述条件且自定义总开关开启时，扩图先选首个启用且能力合格的专用扩图模型，无专用模型才检查当前生效的图片默认；智能超清仅检查该默认。自定义候选不匹配后台槽位名称，每次只有一个模型，不跨模型降级。可用时返回 `{available:true,resolvedSource}`。OneLink 的 `resolvedSource` 为 `{providerKind:'onelink',providerName:'OneLinkAI'}`，自定义卡为 `{providerKind:'custom',providerName,modelName}`，其中 `modelName` 为选中模型的展示名。智能超清另返回 `supportedSizes`。OneLink 固定返回 `["2K","3K","4K"]`，自定义卡仅返回所选模型支持的档位。

`available:true` 表示已选出来源。提交时逐个判断候选能否传递本次场景参数，全部不支持则返回 409 `IMAGE_OPERATION_UNSUPPORTED`，不发起生成，也不切换供应商。上游 400 或 422 以任务错误 `IMAGE_REJECTED` 返回，不切换模型。

图片场景不可用时返回 `{available:false,reason}`。自定义总开关已开且本人有启用的自定义卡时，未启用或未配置的扩图、智能超清场景使用 `SCENE_NOT_ENABLED`，同名合格模型也不能绕过；场景已启用、OneLink 无法承担且按上述规则未选出合格模型时，`reason` 为 `SCENE_CUSTOM_PROVIDER_UNSUPPORTED`。新建场景请求返回同码的 409。无启用自定义卡或总开关关闭时按原 OneLink 原因及优先顺序判定。场景档位与来源为本地资格投影，具体请求仍须通过图片参数和资产校验。[图片场景选模](../providers.md#图片场景选模)

错误：无可选默认时，对应用途返回 `unavailableReason=MODEL_DEFAULT_NOT_SET`。请求错误见本域共同约定。

副作用：读取模型、默认项与场景，不修改偏好或访问上游。

## GET /api/v1/providers/custom

身份：当前登录用户。

输入：无查询参数。

成功：200 `{providers}`，包含本人保存的自定义卡片。

错误：见本域共同约定。

副作用：只读。

## POST /api/v1/providers/custom

身份：当前登录用户。

输入：`{displayName,baseUrl,defaultProtocol,authMode,apiKey}`，另可设置 `enabled`、`sortOrder`、`defaultImageWatermark`、`defaultVideoWatermark`。`defaultProtocol` 为 `openai-chat`、`anthropic-messages` 或 `openai-responses`。Base URL 应包含所需版本前缀，例如 `/v1`、`/api/v3` 或 `/ent/v2`，保存时移除末尾斜杠。回环地址限 `localhost`、`127.0.0.0/8`、`::1` 和映射到 `127.0.0.0/8` 的 IPv6 地址。私网、链路本地及云元数据地址始终禁止。图片调用使用卡片的 `authMode`，支持 `bearer`、`x-api-key`、`token`。文本调用的 OpenAI 兼容协议使用 `bearer`，Anthropic Messages 支持 `x-api-key` 和 `bearer`。

成功：201 返回脱敏卡片。

错误：总开关关闭时返回 403 `CUSTOM_PROVIDER_DISABLED`，提交回环地址且回环开关关闭时返回 403 `CUSTOM_PROVIDER_LOOPBACK_DISABLED`。非法地址返回 400 `PROVIDER_BASE_URL_INVALID`。单账号满 20 张时返回 409 `PROVIDER_LIMIT_REACHED`。

副作用：创建卡片并保存加密凭据。

## PATCH /api/v1/providers/custom/{id}

身份：持有该卡的登录用户。

输入：`expectedRevision` 和至少一个要更新的配置字段。可修改名称、同源地址、协议、认证方式、启停、顺位和水印。提交 `baseUrl` 或 `enabled: true` 时校验最终地址。回环权限关闭后，省略地址仍可停用回环卡、修改名称、协议、认证方式、顺位和水印。跨源迁移须在下方换密接口同时提交目标地址和新 Key。

成功：200 返回更新后的卡片。

错误：携带 `apiKey` 返回 400 `BODY_INVALID`。总开关关闭返回 403 `CUSTOM_PROVIDER_DISABLED`，修订冲突返回 409 `PROVIDER_REVISION_CONFLICT`。地址校验先拒绝非法地址（400 `PROVIDER_BASE_URL_INVALID`）和未获许可的回环地址（403 `CUSTOM_PROVIDER_LOOPBACK_DISABLED`），再比较规范化后的 `URL.origin`。协议、主机或有效端口改变返回 400 `PROVIDER_CREDENTIAL_REQUIRED`。

副作用：更新本卡并推进 `revision`，保留原凭据及 `credentialVersion`。地址、协议或认证方式改变时清空连接测试结果。当前地址或认证方式与受理时冻结的值不一致，原异步图片任务续查时返回 `IMAGE_CREDENTIAL_UNAVAILABLE`。

## PUT /api/v1/providers/custom/{id}/credential

身份：持有该卡的登录用户。

输入：必填 `expectedRevision` 和 `apiKey`。同层可选字段仅限 `displayName`、`baseUrl`、`defaultProtocol`、`authMode`，字段规则与创建卡片相同。省略的字段保留原值。支持仅换密，也可同时更改地址（含跨源）、名称、协议和认证方式。

成功：200 返回脱敏卡片。

错误：额外字段、缺少必填字段、空 Key 或掩码 `********` 返回 400 `BODY_INVALID`。总开关关闭返回 403 `CUSTOM_PROVIDER_DISABLED`，修订冲突返回 409 `PROVIDER_REVISION_CONFLICT`。校验最终地址时，非法地址返回 400 `PROVIDER_BASE_URL_INVALID`，未获许可的回环地址返回 403 `CUSTOM_PROVIDER_LOOPBACK_DISABLED`。

副作用：在同一事务中一次写入配置和加密凭据，`revision`、`credentialVersion` 各加一，清空连接测试结果。失败时两者均不写入。保存不触发上游请求。

## DELETE /api/v1/providers/custom/{id}

身份：持有该卡的登录用户。

输入：路径中的卡片 ID。

成功：204。策略关闭时仍可删除。

错误：见本域共同约定。

副作用：在同一事务中删除该卡、卡内模型以及指向该卡的活动默认记录。已有作品及对话历史保留。

## POST /api/v1/providers/custom/{id}/test

身份：持有该卡的登录用户。

输入：卡片 ID。

成功：200 `{provider,status,checkedAt,error,discoveryAvailable,ids,suggestedIds}`。OpenAI 兼容接口读取 `<baseUrl>/models`。Anthropic 中转返回 404 或 405 时，`status=connected` 表示地址可达，`discoveryAvailable=false`，用户可手动录入模型。凭据验证和模型执行需以上游对应请求的结果为准。

错误：总开关关闭时返回 403 `CUSTOM_PROVIDER_DISABLED`，回环卡在回环开关关闭时返回 403 `CUSTOM_PROVIDER_LOOPBACK_DISABLED`。测试期间卡片修订变化时返回 409 `PROVIDER_REVISION_CONFLICT`，旧结果不会覆盖新配置。上游检查失败时查看脱敏结果。

副作用：在策略允许后发起一次有界探测并记录本次状态。模型由用户显式选择后导入。

## GET /api/v1/providers/custom/image-templates

身份：当前登录用户。尚未创建卡片或总开关关闭时也可读取。

输入：无查询参数。

成功：200 `{templates}`。每个模板含 `name`、`driver`、`operation`、`vendor`、`submitPath`、`editPath`、`queryPathTemplate`、`requiresAsync`、`paramSpec`、`requestDefaults` 和 `outputSpec`。`vendor` 为 `custom`。将下表路径追加到卡片保存的 Base URL，其中空白路径在返回中为 null。

| `driver`                | `operation`      | 提交路径                 | 编辑路径        | 查询模板                           |
| ----------------------- | ---------------- | ------------------------ | --------------- | ---------------------------------- |
| `openai-images`         | `image.generate` | `/images/generations`    | `/images/edits` |                                    |
| `volcengine-ark-images` | `image.generate` | `/images/generations`    |                 |                                    |
| `vidu-images`           | `image.generate` | `/reference2image`       |                 | `/tasks/{task_id}/creations`       |
| `kling-images`          | `image.generate` | `/images/generations`    |                 | `/images/generations/{task_id}`    |
| `kling-images`          | `image.outpaint` | `/images/editing/expand` |                 | `/images/editing/expand/{task_id}` |

OpenAI Images 模板默认 `1K`，声明 `generate`、`edit` 和同步 `outpaint`，编辑请求以 multipart 传入像素 `geometry`。模板用于新建或重新保存模型声明，已保存模型沿用其落库规格。

错误：见本域共同约定。

副作用：只读本地模板。

## GET /api/v1/providers/custom/{id}/models

身份：持有该卡的登录用户。

输入：卡片 ID，可按用途筛选。

成功：200 `{models}`，包含卡内已保存的模型声明、启用状态和本卡个人默认。

错误：见本域共同约定。

副作用：只读。

## POST /api/v1/providers/custom/{id}/models

身份：持有该卡的登录用户。

输入：`rawModelId`、`usage` 及可选的 `displayName`、`enabled` 和 `isDefault`。图片和语音模型须提供 `driver` 和 `operation` 以选取预置模板。语音仅接受 `minimax-tts` / `audio.tts`，路径与能力由唯一 MiniMax Voice 模板保存。模板路径、能力规格及请求默认值由服务端保存。对话声明接受 `driver`、`operation`、`vision`、`contextWindow` 和 `maxOutputTokens`。

成功：201 `{model,revision}`，revision 为卡片版本。

错误：图片或语音模板缺失或组合不支持时返回 400 `MODEL_USAGE_UNSUPPORTED`，提交 `submitPath`、`paramSpec` 等服务端模板字段返回 400 `BODY_INVALID`。纯扩图模型设置普通图片默认时返回 409 `MODEL_USAGE_UNSUPPORTED`。总开关关闭时返回 403 `CUSTOM_PROVIDER_DISABLED`。回环权限关闭时，将回环卡的对话、图片、视频或语音模型设为默认返回 403 `CUSTOM_PROVIDER_LOOPBACK_DISABLED`。同卡同用途下重复的原始 ID 返回 409 `PROVIDER_MODEL_ALREADY_EXISTS`。

副作用：保存一个模型。原始 ID 区分大小写，未填写的对话上下文与输出上限分别为 128000 和 8192 tokens。

## PATCH /api/v1/providers/custom/{id}/models/{modelKey}

身份：持有该卡的登录用户。

输入：要修改的模型字段。可更改展示名称、模型声明、启停或 `isDefault`。修改图片或语音模板时使用 `driver`、`operation`，省略项取已保存值。语音普通属性编辑保留已绑定模板；已存的三种 pending 语音声明仍可改名和停用，但不可运行或设为默认。OpenAI 编辑使用 `image.generate` 模板内的编辑能力。

成功：200 `{model,revision}`。

错误：图片模板和策略错误同创建模型接口。模型不符合用途资格时，设默认返回 409 `MODEL_USAGE_UNSUPPORTED`。

副作用：设置个人默认时，在同一事务中保存卡内该用途的唯一默认和本账号该用途的活动指向。普通图片默认改为纯扩图模板或停用时，清除该默认和对应活动指向。

## DELETE /api/v1/providers/custom/{id}/models/{modelKey}

身份：持有该卡的登录用户。

输入：路径中的卡片 ID 和模型 UUID。

成功：204。

错误：见本域共同约定。

副作用：删除卡内指定的模型声明，后续请求重新解析默认项。

## GET /api/v1/providers/onelink

身份：当前登录用户。

输入：无查询参数。

成功：200 本人 ProviderView；未配置为 null，不返回明文/密文。

错误：见共同约定。

副作用：只读，不解密或联网。

## GET /api/v1/providers/onelink/credential

身份：当前登录用户。

输入：无查询参数。

成功：200 本人 ProviderView，未配置时返回 null。全局 API 配置中的 `masked` 显示前四位、八个星号和后四位。长度不超过八位或凭据无法解密时返回 `********`，保留更换密钥的入口。普通配置和模型目录的 `masked` 仍为 `********`。

错误：见共同约定。

副作用：只在服务端内存中解密本人当前凭据以生成提示，不修改版本或联系上游。

## PUT /api/v1/providers/onelink/credential

身份：当前登录用户。

输入：`{apiKey,expectedRevision}`。初建 revision=0，否则为当前非负整数且小于 2147483647。Key 非空、最多 4096 字节，无空白、控制字符、`*` 或 `•`，且能由 Node `Headers` 构造 `Authorization: Bearer <apiKey>`。

成功：200 ProviderView；初建 enabled=true、水印 false。轮换递增凭据版本，清空最近尝试，将认证状态重置为 unchecked。旧发现保留为历史，旧实测失效，偏好和默认目标保留。chat、image 和 video 按新 Key、平台上架、路由就绪和本人偏好取得资格。voice 须等待新 Key 的成功发现。

错误：400 PROVIDER_KEY_INVALID，409 PROVIDER_REVISION_CONFLICT。

副作用：事务替换当前 AEAD 密文，不联网，无历史 Key 查询或删除入口。响应中的 `masked` 按上方凭据读取规则从本次提交的 Key 生成。

## PATCH /api/v1/providers/onelink

身份：当前登录用户。

输入：expectedRevision 和至少一个布尔值 `enabled/defaultImageWatermark/defaultVideoWatermark`。

成功：200 ProviderView。禁用保留目录和偏好，阻止新调用；显式只读目录测试仍允许。

错误：404 PROVIDER_NOT_CONFIGURED，409 PROVIDER_REVISION_CONFLICT。

副作用：事务修改配置/revision，不联网。

## POST /api/v1/providers/onelink/test

身份：当前登录用户。

输入：`{}`。

成功：200 discovery；connected 表示当前用户 Key 的完整目录成功，空列表也是成功；`ids` 的数量就是本次最新目录数量。failed 携稳定脱敏 error：UPSTREAM_AUTH_REJECTED/RATE_LIMITED/UNAVAILABLE/TIMEOUT/CANCELLED/RESPONSE_INVALID/RESPONSE_TOO_LARGE/RESPONSE_OR_TRANSPORT_ERROR（各项均带 UPSTREAM_ 前缀）。模型 ID 和需持久化的元数据字符串含 NUL 或未配对 UTF-16 代理项时，整次尝试记为 UPSTREAM_RESPONSE_INVALID。失败不覆盖同凭据最近成功快照；认证失败额外阻止新调用。

错误：409 PROVIDER_CREDENTIAL_CHANGED 或 PROVIDER_REFRESH_SUPERSEDED 表示响应已失效、未发布；503 PROVIDER_CREDENTIAL_UNAVAILABLE 表示不能验证密文，最近尝试仍记录失败。

副作用：先分配持久刷新序号，解密本人当前 Key，固定 GET `/v1/models`；完整成功事务发布包含模型信息和数量的最新目录，其他结果只更新尝试/认证状态。不生成、不自动重试，晚到响应不能覆盖最新发起的尝试。

## GET /api/v1/providers/onelink/models

身份：当前登录用户。

输入：可选单个 `category=chat|image|video|voice|music`。

成功：200 `{provider,items,defaults,scenes}`。chat、image、video 条目来自可见的平台模型及该用途的启用路由。没有 Key 时 `provider=null`，仍返回平台模型，适用用途的 `runnable=false`，`unavailableReason='PROVIDER_NOT_CONFIGURED'`。保存并启用未被拒绝的 Key 后，有就绪路由且未被本人偏好禁用即具备本地资格。个人发现与此资格独立。普通目录的 `provider.discovery.ids` 原样保留当前账号 Key 的发现结果，平台可见性约束适用于 `items` 和默认引用。

平台条目使用各账号共享的 `modelRef=onelink:model:<catalog.model_key>` 与 `modelKey`，`modelId` 为精确 raw ID。条目含 `name`、`description`、二者的可空用户覆盖、分类、分类来源、供应商元数据、发现成员状态与版本、历史引用及调用备注。名称优先使用本人覆盖，再取平台展示名或 raw ID。描述优先使用本人覆盖，再取平台描述、供应商字符串描述或平台展示名。空字符串是实际覆盖。`discovered` 仅表示当前 Key 最近一次成功发现命中该型号，`curated` 固定为 `false`。没有个人行时 `membership='historical'`，个人发现版本与时间为空。

`adaptation` 包含当前路由的操作、厂商、驱动、实现状态、声明版本、来源、能力元数据和本人 `verification`（状态及 `at/evidence/testedTuple`）。路由就绪时使用部署声明的能力。本人偏好项包含 `usage/enabled/isDefault/effectiveDefault`。顶层 `runnable`、`enabled`、`protocol` 和 `isDefault` 表示 chat；图片和视频分别查看 `image` 和 `video`。条目和偏好的 `isDefault` 仅表示个人设置。

`defaults` 按 `chat`、`image`、`video`、`voice`、`music` 返回 `{usage,modelRef,source,effective,unavailableReason,platformModelRef,personalFallback}`。五类均支持个人默认和平台默认。供应商未配置、已禁用或凭据被拒绝时，原因分别为 `PROVIDER_NOT_CONFIGURED`、`PROVIDER_DISABLED` 或 `PROVIDER_AUTH_REJECTED`，即使该用途尚未配置默认也返回对应原因。这些状态下 `effective=false`、`personalFallback=null`。

账号就绪时优先使用可选的个人默认，`source='user'`。个人目标失效且平台目标满足当前账号的用途资格时，`source='platform'`、`modelRef=platformModelRef`，`personalFallback={modelRef,unavailableReason}` 记录失效个人目标的引用和原有原因。个人引用可能为 null。平台目标也失效或未配置时，保留个人来源、引用和原因，`effective=false`。只有平台目标时按其资格计算，使用 `source='platform'`。两者均未设置时 `source` 和两个引用均为 null，`effective=false`，原因是 `MODEL_DEFAULT_NOT_SET`。可直接执行的默认项为 `effective=true`、`unavailableReason=null`。只有实际采用平台目标替代失效个人目标时 `personalFallback` 才有值。读取和回退均不修改个人偏好或 revision。

平台对话默认额外要求路由声明有效的 `contextWindow` 和 `maxOutputTokens`。对话、图片、视频和可见音乐的 `platformModelRef` 使用平台模型的稳定引用。账号从未发现可见的语音平台目标时，使用平台引用，`effective=false`，原因是 `MODEL_CATALOG_NOT_DISCOVERED`。发现记录存在时，语音默认和 `platformModelRef` 使用本人发现条目的引用，与语音目录条目和对应 TTS 执行模型的 `modelRef` 一致。轮换 Key 或上游移除目标后，仍保留该发现引用，按当前资格返回失效原因。

`scenes` 按场景键返回完整注册表的可用状态，独立于 `category` 筛选。本人账号就绪、场景启用且至少一个绑定模型有已启用且合法的 `image.generate` 路由时，局部涂抹重绘 `image.inpaint` 和智能扩图 `image.outpaint` 返回 `{available:true}`。智能超清 `image.smart_upscale` 可用时固定返回 `{available:true,supportedSizes:["2K","3K","4K"]}`，不按路由的 `allowedSizes` 过滤。 局部重绘和消除笔在实际准入时还需通过视觉场景检查并匹配同步单图编辑路由。

视觉理解 `chat.vision_understand` 返回 `{available:true}` 或 `{available:false,reason}`，不暴露隐藏模型标识和降级顺序。按本人账号资格、场景启用状态和绑定优先级依次检查，跳过已停用或缺失的 `chat` 路由。没有候选时返回 `SCENE_MODEL_UNAVAILABLE`。首个已启用路由须支持 JPEG 图片输入且最大输出至少为 512 tokens，否则返回 `SCENE_MODEL_CAPABILITY_MISMATCH`。只保留满足同样能力要求的备选。[视觉理解与消除笔](../providers.md#视觉理解与消除笔)

视频智能超清 `video.smart_upscale_1080p`、`video.smart_upscale_4k` 和去字幕 `video.subtitle_remove` 分别返回 `{available:true}` 或 `{available:false,reason}`。场景视图省略模型标识和绑定顺序，隐藏模型仍可用于场景。模型目录与提交入口共用以下顺序。

1. 依次检查 `PROVIDER_NOT_CONFIGURED`、`PROVIDER_DISABLED`、`PROVIDER_AUTH_REJECTED`、`SCENE_NOT_ENABLED`。
2. 按绑定优先级升序选取已启用、可解析且运行时就绪的 `video.generate` 路由。没有就绪路由或视频执行器未装配时返回 `SCENE_MODEL_UNAVAILABLE`。
3. 首个就绪路由必须声明 `parameters`，其中 `maxVideos` 和 `maxInputs` 均至少为 1。超清场景还要求 `resolutions` 包含目标清晰度（忽略大小写）。`supportedModes` 须含 `video_edit` 或 `video_ref`，同时支持时优先编辑。`ratios` 非空时须有 `adaptive` 或由两个正数组成的 `w:h`。`durations` 非空时须有正整数秒档，若 `referenceDurations` 也非空，该档须同时出现在两个列表中。去字幕场景要求 HappyHorse 路由声明 `video_edit` 和 `audioSettings` 中的 `origin`，沿用原片画幅和时长。清晰度优先选声明中的 1080p，否则使用声明的首档。若无可选档位，仅在 `requiresResolution=false` 时省略清晰度。未满足对应场景要求时不可用，原因为 `SCENE_MODEL_CAPABILITY_MISMATCH`。即使有匹配的备选，提交也返回同码的 409 和对应场景的中文提示，不向供应商发起生成。
4. 首个就绪路由匹配后，按相同能力条件筛选后续备选。提交时从同一次读取冻结有序候选、账号凭据和默认视频水印。生成前仍须校验[输入、参数和降级条件](compute.md#post-apiv1computevideos)。去字幕仅从[创作轮次](creation.md)提交，优先处理框选区域，框外字幕也可能被清除。

[智能超清](../providers.md#智能超清) · [局部涂抹重绘](../providers.md#局部涂抹重绘)

未显式选模且尚未绑定的聊天先检查账号。供应商未配置返回 404 `PROVIDER_NOT_CONFIGURED`，已禁用返回 409 `PROVIDER_DISABLED`，凭据被拒返回 409 `PROVIDER_AUTH_REJECTED`。账号可用后使用同一默认解析，两类默认均未设置返回 409 `MODEL_DEFAULT_NOT_SET`，所选默认失效返回 409 `MODEL_DEFAULT_INVALID`。目录仍返回各用途的具体原因。

chat `adaptation.metadata.inputModalities` 是部署声明的输入类型，缺省为纯文本；只有明确包含 `text` 和 `image` 才允许对话图片。平台视觉模型通过 `adaptation.metadata.allowedInputImageTypes` 下发允许的原图 MIME，纯文本模型省略该字段。可选图片预算及缺省值见[供应商规范](../providers.md)。现有 chat `verification.status` 不区分文本和视觉，文本成功不能作为视觉调用证据。

分类为 `chat` 的条目返回 `reasoning`。平台未开放推理时值为 `{supported: false}`，已开放时为 `{supported: true, efforts?}`，`efforts` 由管理员路由声明从 `low`、`medium`、`high` 中选择。省略 `efforts` 表示可展示上游产生的实时思考，客户端没有可选档位。有效路由可能在 `adaptation.metadata` 同时提供显式能力和 `streamIdleTimeoutMs`。[供应商规范](../providers.md#受控适配声明与实际验证)

图片候选以 `image: {adaptation,parameters,enabled,runnable,unavailableReason}` 返回，生效驱动由 `image.adaptation.profile` 标识。原有顶层 `adaptation`、`protocol` 和 `runnable` 描述对话能力。已适配且就绪的图片路由在同一次只读查询内派生 `image.parameters`，其字段为 `allowedAspectRatios: string[]`、`allowedSizes: string[] | null`、`defaultSize: string | null`、`maxN: number` 和 `maxReferenceImages: number`。平台模型还返回 `image.parameters.allowedInputImageTypes`，仅文生图时为空数组。缺少就绪生图路由时，`image.parameters` 为 null。配置为 `allowExplicitN=false` 的路由，工作台目录的 `maxN` 为 1。`defaultSize` 取生效路由中的 `requestDefaults.defaultSize`，未配置时为 null。路由的像素矩阵用于服务端把档位和画幅组合转换为供应商尺寸。

`image.adaptation.metadata.image.modes` 来自生效路由的 `supportedOperations`。普通生图和普通图片默认要求 `generate`。可灵纯扩图路由的 `modes` 为 `["outpaint"]`，通过 `image.outpaint` 场景使用。已上架的纯扩图路由可展示在普通目录，`image.runnable` 为 false，账号和用途可用时的原因是 `MODEL_USAGE_UNSUPPORTED`。其他可选字段为 `mask:{format:"png"}`、`references:{maxImages}`、`geometry:{unit:"pixels",edges:["left","top","right","bottom"]}` 和 `async:{operations,maxQueries,maxAgeSeconds}`。异步路由须声明对应操作的查询规格与合法查询模板。对话生图工具独立派生其模型清单。字段反映本地声明和准入状态。[图片提交与实测](compute.md#post-apiv1computeimages)

视频模型在有完整参数的 `video.modes[].parameters.allowedInputMedia` 下发 `{image,video,audio}` 三组规范 MIME。没有对应输入名额时该组为空数组。详见[视频能力](compute.md#post-apiv1computevideos)。

语音的标准配音、复刻与目录模型由[音频 API](audio.md)按操作读取。普通模型目录中的 `category=voice` 可用于分类浏览。语音默认要求本人当前凭据实际发现、`audio.tts` 路由启用且声明有效，并且本人未禁用该用途。

普通目录中的可见 `category=music` 条目使用平台稳定引用。没有发现记录或路由时仍可列出。`music` 包含 `enabled`、`selectable`、`runnable` 和 `unavailableReason`。账号就绪且本人启用该用途时 `selectable=true`。当前音乐仅可保存预设，`runnable=false`。有效预设可作为回退目标，显示 `effective=false` 和 `ADAPTER_PENDING`，可选的个人预设继续优先。普通目录省略平台隐藏的音乐条目和平台默认引用。本人已保存的音乐引用可随失效的个人默认或回退原因回显，以便清除。

错误：400 QUERY_INVALID；其余见共同约定。

副作用：一条只读 SQL 一致读取平台目录、路由、平台默认、场景绑定及候选路由，以及当前用户的可选配置、偏好、实测、展示覆盖和发现状态。查询不解密或访问供应商。

## PATCH /api/v1/providers/onelink/models

身份：当前登录用户。

输入：`{modelRef,expectedRevision,name?,description?,usage?,enabled?,isDefault?,hidden?}`，至少一个展示字段或布尔偏好。展示字段接受字符串或 null，分别最多 100、500 个 Unicode 字符；null 清除覆盖，省略不变，空字符串保留为覆盖。JSON 解码后的字符串拒绝 NUL 和未配对的 UTF-16 代理项；原始正文沿共同 JSON 读取流程解码，不额外严格校验 UTF-8 字节。仅编辑展示字段无需 usage 或运行资格，可为可见的平台型号首次保存个人覆盖。修改偏好时新稳定引用须指定 usage；旧 `onelink:<category>:<rawId>` 可用其 category 表达旧用途，raw ID 无损解析。usage 接受五类业务用途。语音使用本人发现条目的引用，音乐使用平台稳定引用。没有偏好字段时不得单独提供 usage。

只提交 `{modelRef,expectedRevision,isDefault:false,usage?}` 时按用途清除个人默认。五类用途均接受 null 或空字符串作为 `modelRef`，此时必须显式提供 `usage`。使用旧引用可省略 `usage`，沿用引用中的用途。其它修改须提供目标的字符串引用。

成功：200 ProviderView。同用途至多一个个人默认。设默认须目标符合对应用途的可选资格，原子清除同用途旧个人默认。音乐可用可见平台条目设置默认、启停及编辑名称和描述。禁用保留个人默认目标，下次读取重新计算有效默认。纯清除在配置行锁和修订检查通过后执行，即使原目标已下架、停用或删除仍可清除并递增 revision。携带 `enabled`、`name`、`description` 或 `isDefault:true` 时继续核验相应模型资格。

个人隐藏提交 `{modelRef,usage,hidden:true,expectedRevision}`。`modelRef` 必须是非空字符串，`expectedRevision` 沿用整数修订规则；新引用必须提供合法 `usage`，旧用途引用可省略。`hidden` 仅接受布尔 true；false、非布尔值、与 `enabled/isDefault/name/description` 混传均返回 400 BODY_INVALID。已隐藏返回 409 MODEL_HIDDEN。新隐藏目标须先通过对应用途资格核验；资格通过后若无偏好行或并非 `enabled=false`，返回 409 MODEL_MUST_BE_DISABLED。隐藏在同一事务写入当前凭据版本、保持停用、清除该条目的个人默认并递增配置 revision，返回 200 ProviderView。同用途另有 OneLink 个人默认时不清其活动指向；否则同步清除 OneLink 活动默认。隐藏后该用途不进入个人目录或聚合 modelCount；五类用途的平台默认若被本人隐藏，默认条目的 `unavailableReason` 为 `MODEL_USER_HIDDEN`（普通停用仍为 `MODEL_DISABLED`，平台下架仍为 `MODEL_HIDDEN`）。多服务商未选出有效个人默认或其它卡的平台匹配默认时，返回 `modelRef:null, source:null, effective:false, unavailableReason:"MODEL_USER_HIDDEN"`；有其它有效默认接管时不返回该原因，其余无默认场景仍为 `MODEL_DEFAULT_NOT_SET`。运行准入仍按停用返回 `MODEL_DISABLED`，但不改变 `discovery.ids`，响应不暴露隐藏凭据版本。已隐藏用途不能修改启停或设为默认；模型所有可见用途均已隐藏时不能改名或改描述。纯清除默认仍幂等放行。

只有保存 Key 后凭据版本增加，且随后测试成功，才恢复早于当前凭据版本隐藏的偏好：清除隐藏标记并启用，不重设个人默认。相同 Key 版本重测（包括隐藏后首次测活）或换 Key 测试失败不恢复；未隐藏条目的个人停用、默认与所有展示覆盖保留。不提供 `hidden:false`、DELETE 模型路由或独立恢复接口。

错误：400 BODY_INVALID、MODEL_USAGE_REQUIRED，404 PROVIDER_NOT_CONFIGURED，409 MODEL_MUST_BE_DISABLED、PROVIDER_DISABLED、PROVIDER_AUTH_REJECTED、MODEL_NOT_FOUND、MODEL_HIDDEN、LEGACY_MODEL_REF_INVALID、ADAPTER_PENDING、MODEL_ROUTE_DISABLED、MODEL_USAGE_UNSUPPORTED、MODEL_DISABLED 或 PROVIDER_REVISION_CONFLICT。语音路径仍保留发现资格错误。

副作用：配置行锁内核对 owner 和 revision，在同一 OneLink 事务修改本人展示信息及用途偏好，组合请求失败不保存任何部分。设为个人默认成功后，桥接服务同步该用途的全站活动指向。纯偏好写入不建个人模型行；展示覆盖按配置和 raw ID 写入。平台模型、路由及验证由各自权威入口维护。部署适配入口见业务规范，无对应普通用户 HTTP 管理入口。

## GET /api/v1/providers/custom/video-templates

身份：登录用户。

输入：无查询参数。

成功：200 `{templates}`。

错误：401 `UNAUTHORIZED`、405 `METHOD_NOT_ALLOWED`、400 `QUERY_INVALID`。

副作用：只读服务器协议模板。

登录用户读取五个只读视频协议模板，响应 200 `{templates}`。不接受查询参数；鉴权、方法和 OPTIONS 与图片模板接口一致。每项包含 `name`、`driver`、`operation`、`vendor`、`submitPath`、`editPath:null`、`queryPathTemplate`、`paramSpec`、`requestDefaults` 和 `outputSpec`。模板属于协议声明，真实型号兼容性与生成结果仍需分别验证。

| 模板              | driver                  | submitPath                           |
| ----------------- | ----------------------- | ------------------------------------ |
| 火山方舟 Videos   | `volcengine-ark-videos` | `/contents/generations/tasks`        |
| Kling Videos      | `kling-videos`          | `/videos/text2video`                 |
| Kling Omni Videos | `kling-videos`          | `/videos/omni-video`                 |
| Vidu Videos       | `vidu-videos`           | `/text2video`                        |
| Veo Videos        | `veo-videos`            | `/models/{model}:predictLongRunning` |

新增自定义视频模型在原模型 POST 请求中传入 `rawModelId`、`usage:video`、`driver`、`operation:video.generate` 和所选模板 `submitPath`。三元组精确匹配，不接受任意路径、`paramSpec`、查询路径、默认参数或输出规格注入。未知模板返回 400 `MODEL_USAGE_UNSUPPORTED`，未知字段返回 400 `BODY_INVALID`。视频模型 ID 可含厂商前缀 `/`，但禁止空值、`..`、控制字符和首尾斜杠。

模型 PATCH 仅修改展示、启用或默认等普通属性时保留已有模板；选择键变化时，与既有或本次传入的其余值组合重新匹配。Kling 可仅修改 `submitPath` 在标准与 Omni 间切换。图片模型 POST/PATCH 仍拒绝 `submitPath`。有效视频模板可设个人视频默认，未绑定的旧占位模型不可运行或设为视频默认。

认证方式沿卡片既有 `authMode`，支持 `bearer`、`token` 和 `x-api-key`。视频新受理及实际 POST 前执行总开关、回环策略检查，保留 403 `CUSTOM_PROVIDER_DISABLED` 或 `CUSTOM_PROVIDER_LOOPBACK_DISABLED`。已派发的查询与过期结果刷新按冻结卡片 ID 读取当前凭据，并要求 Base URL/authMode 与冻结 endpoint 一致；总开关关闭不终止在途任务。自定义视频不接受 `materials` 认证素材；详细路径、结果下载与凭据边界见[服务商规范](../providers.md#自定义服务商)。

## GET /api/v1/providers/custom/voice-templates

身份：登录用户。

输入：无查询参数。

成功：200 `{templates}`，仅返回 `MiniMax Voice`。模板含 `name`、`driver:minimax-tts`、`operation:audio.tts`、`vendor:custom`、`submitPath:/t2a_v2`、`editPath:null`、`queryPathTemplate:null`、`voicesPath:/get_voice`、`paramSpec`、空 `requestDefaults` 和空 `outputSpec`。两条路径均追加到卡片保存的 Base URL。

通用能力：speed 为 0.5..2、默认 1；volume 为 0.01..10、默认 1；pitch 为 -12..12 的整数、默认 0；格式为 mp3、wav、flac，默认 mp3。文本上限 10000 码点及 81920 字节。统一参数结构的样本预算为 20971520 字节、10..300 秒，不开放自定义克隆。`voiceModify=null`、`emotions=[]`，`textMarkers` 的 pause=false、interjections=[]、segmentedEmotion=false。

错误：401 `UNAUTHORIZED`、405 `METHOD_NOT_ALLOWED`、400 `QUERY_INVALID`。

副作用：只读服务端模板，不解密凭据或联系供应商。新建/显式改选语音模板仅匹配 driver/operation，不接受调用方 submitPath、paramSpec 或其他模板字段。有效默认要求卡片与模型启用、存在 Key 且符合当前回环策略。

## POST /api/v1/providers/custom/voices

身份：持有所选模型所属卡片的登录用户及允许 Origin。

输入：仅 `{modelRef,upstreamId,name}`。modelRef 使用规范引用；所选模型必须绑定唯一自定义 TTS 模板并当前可用。upstreamId 为良构字符串，1..256 UTF-8 字节且无控制字符；名称为非空、无控制字符且最多 100 Unicode 码点的显示名称。

成功：201 统一音色对象，含 `source=system`、`manual=true` 和所选模型所属的本人卡片 UUID `providerId`。该字段只在响应中提供。`generationAvailable` 与[音色详情](audio.md#本域共同约定)一致，未装配配音任务时为 `false`。同卡同来源同 ID 更新名称并保留 voiceRef、收藏及创建时间。存储行保持 `present=true`。

错误：400 `BODY_INVALID`；本人无该模型为 409 `MODEL_NOT_FOUND`；不支持用途、模型停用、卡片停用分别为 409 `MODEL_USAGE_UNSUPPORTED`、`MODEL_DISABLED`、`PROVIDER_DISABLED`；策略封禁保留 403 `CUSTOM_PROVIDER_DISABLED` 或 `CUSTOM_PROVIDER_LOOPBACK_DISABLED`。

副作用：仅保存本人插件音色，不验证上游 ID、不调用供应商、不创建克隆、试听或 GC 记录。刷新不覆盖或下架手动音色。删除沿 `DELETE /api/v1/audio/voices/{voiceRef}`，仅本人 manual=true 的自定义行可删，其他自定义引用为 404 `VOICE_NOT_FOUND`；OneLink 删除规则保持原样。
