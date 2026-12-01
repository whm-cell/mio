# 漫剧项目 HTTP 契约

[API 导航](index.md)。本切片交付 D1 的项目、分集、归档、总览与项目归属解析，D3 的手工主体、候选、定稿与参考图，以及 D4 的手工分镜、镜头、候选与定稿。智能分镜、主体提取、图片/视频生成、项目复制、剪辑与成片仍按[漫剧 PRD](../tasks/drama-workflow/prd.md)后续切片交付，本文件不宣称这些能力已实现。

需已启用认证和完整资产配置，先执行 `pnpm assets:migrate --apply`、`pnpm asset-library:migrate --apply` 和 `pnpm drama:migrate --apply`，再设置 `MIO_DRAMA_ENABLED=true`。漫剧表与资产表使用同一媒体数据库、独立表和独立连接池；启动只做只读 schema 检查，不自动迁移。迁移预览 `pnpm drama:migrate` 只输出 SQL。

通用规则：Cookie 标识可信本人；owner 只从会话取得。写入必须有允许的精确 Origin、`application/json` 和 JSON 对象；读取允许省略 Origin。所有响应 `no-store`，错误为 `{error:{code,message,requestId}}`。创建、删除、归档、排序和候选维护使用客户端稳定 UUID `requestId`；同一本人、同一操作、同一 requestId 的同输入返回冻结的原响应，异输入 409 `REQUEST_CONFLICT`。可编辑资源返回字符串 `revision`，写入带 `baseRevision`，过期返回 409 `REVISION_CONFLICT` 和 `currentRevision`。

名称与标题按 NFC 后 trim，拒绝空值和控制字符；项目名最多 300 UTF-8 字节，分集/主体名最多 300，描述最多 4000，分集正文最多 200 KiB。UUID 为 v4 并小写规范化。媒体仍以稳定 `assetId` 存储，但新选材必须提交服务端来源对象，不能仅凭 `assetId` 选材：`{kind:'generation_history',historyId}` 精确核对未删除的统一生成历史；`{kind:'personal_library',libraryItemId}` 精确核对我的资产条目及其全部祖先目录均未删除；`{kind:'direct_upload',assetId}` 精确核对通用直传来源，并排除个人库专用上传策略。来源、业务目标和资产在同事务锁定后提交。候选和定稿在资产库登记显式业务引用；删除业务位置释放对应引用，不删除来源历史、个人库副本或进入资产回收站。项目封面可用来源对象，或复用本项目已保存的业务位置；参考图同理。

## POST /api/v1/drama-projects

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId,name}` 与可选 `description,aspectRatio,visualStyle,creationMode,language,notes,coverSource`；`creationMode` 为 `dialogue|narration`，`coverSource` 为服务端来源对象（历史、我的资产或直传），不接受仅凭 `coverAssetId`。

成功：201 项目对象，含 `projectId,name,description,coverAssetId,aspectRatio,visualStyle,creationMode,language,notes,revision,archivedAt,createdAt,updatedAt`。

错误：400 `BODY_INVALID/NAME_INVALID/ASSET_NOT_READY/...`；409 `REQUEST_CONFLICT`；通用 401、403、408、413、415。

副作用：项目与回执同事务提交；有封面时登记 `drama-project-cover` 引用。

## GET /api/v1/drama-projects

身份：登录本人。

输入：可选 `q,cursor,limit,status`；limit 默认 50、1–100。status 严格为 `active`（缺省）或 `archived`。

成功：200 `{items,nextCursor}`，返回本人指定状态的项目，按创建序号倒序。游标签名绑定本人、状态、作用域和 q，不得跨状态复用。归档列表用于重新打开已有作品，归档项目保持只读，媒体可预览、下载和保存独立个人副本。

错误：400 `QUERY_INVALID/CURSOR_INVALID/NAME_INVALID`；通用认证错误。

副作用：只读。

## GET /api/v1/drama-projects/{id}

身份：登录本人。

输入：项目 UUID，无查询参数。

成功：200 项目对象，含归档时间。

错误：400 `ID_INVALID/QUERY_INVALID`；他人或不存在统一 404 `PROJECT_NOT_FOUND`。

副作用：只读；归档项目仍可按 ID 读取。

## PATCH /api/v1/drama-projects/{id}

身份：登录本人，精确 Origin、JSON。

输入：严格 `baseRevision` 与可选 `name,description,aspectRatio,visualStyle,creationMode,language,notes,coverSource,coverAssetId`；`coverSource` 为服务端来源对象；`coverAssetId` 仅可复用本项目已保存的业务位置，封面置空传 `null`。

成功：200 新项目对象，revision 加一。

错误：409 `REVISION_CONFLICT/PROJECT_ARCHIVED`；400 字段无效；404 本人范围外或不存在。

副作用：同事务更新字段并同步封面引用；旧封面引用精确释放，资产本身不删除。

## DELETE /api/v1/drama-projects/{id}

身份：登录本人，精确 Origin、JSON。

输入：严格 `requestId` 与可选 `baseRevision`。

成功：200 `{archived:true,project}`。

错误：409 `REVISION_CONFLICT`；404 本人范围外或不存在。

副作用：固定只做封存归档：退出活动列表、停止新写入，但保留项目内全部有效媒体引用和已存业务数据；不进入资产回收站，本期不提供彻底粉碎。

## GET /api/v1/drama-projects/{id}/overview

身份：登录本人。

输入：项目 UUID，无查询参数。

成功：200 `{project,progress,assets,readOnly:true}`。`progress` 含各分集状态计数、剧本进度和角色/场景/道具“定稿数/总数”。`assets.subjects` 分别返回当前定稿与全部候选；`assets.storyboards` 按当前分镜版本/镜头返回当前选用的 `image`、`video`，未选用为 `null`，不拿首个候选冒充；`assets.audio` 与 `assets.films` 在本切片固定为空数组。

错误：404 本人范围外或不存在；400 查询无效。

副作用：只读 REPEATABLE READ 快照，无修改、替换或删除接口副作用。

## POST /api/v1/drama-projects/{id}/assets/resolve

身份：登录本人，精确 Origin、JSON。

输入：严格 `{assetIds}`，最多 64 个 UUID。

成功：200 `{items}`，每项 `{assetId,available:true,filename,contentType,size,downloadUrl}` 或 `{assetId,available:false}`；签名失败、缺少签名能力或资产不由该项目当前真实业务位置持有时均返回 `available:false`，不返回 `true` 加空地址。

错误：400 `ASSET_IDS_INVALID`；404 本人范围外或不存在。

副作用：只读短期签名；从项目封面、主体候选/定稿/参考图、镜头候选/图片定稿/视频定稿的真实业务行生成位置，再与 `mio_library_references` 的 owner/asset/kind/resource/position 精确联合授权；陈旧引用、孤立持有或仅凭资产 ID 不能获得签名。不新建持有或历史，签名地址不得持久保存。

## GET /api/v1/drama-projects/{id}/episodes

身份：登录本人。

输入：可选 `cursor,limit`。

成功：200 `{items,nextCursor}`，分集按创建序号升序。

错误：404 项目不存在；400 查询或游标无效。

副作用：只读。

## POST /api/v1/drama-projects/{id}/episodes

身份：登录本人，精确 Origin、JSON。

输入：严格 `requestId` 与可选 `number,title,summary,body`；省略 number 取当前最大号加一。

成功：201 分集对象 `{episodeId,projectId,number,title,summary,body,status,revision,createdAt,updatedAt}`，初始 `draft`。

错误：409 `REQUEST_CONFLICT/EPISODE_NUMBER_CONFLICT/PROJECT_ARCHIVED`；400 字段无效。

副作用：活动项目内创建分集与回执；编号项目内唯一。

## PATCH /api/v1/drama-episodes/{id}

身份：登录本人，精确 Origin、JSON。

输入：严格 `baseRevision` 与可选 `title,summary,body,status`；status 只能前进，`editing` 不能经此接口进入。

成功：200 新分集对象。

错误：409 `REVISION_CONFLICT/EPISODE_STATUS_REGRESSION/EDITING_TRANSITION_DENIED`；404 本人范围外或不存在。

副作用：更新分集字段；状态不回退。

## DELETE /api/v1/drama-episodes/{id}

身份：登录本人，精确 Origin、JSON。

输入：严格 `requestId` 与可选 `baseRevision`。

成功：200 `{deleted:true,episodeId}`。

错误：409 `REVISION_CONFLICT`；404 本人范围外或不存在。

副作用：删除本集分镜、镜头、候选关系并释放对应显式引用；来源历史和我的资产副本保留，不进入资产回收站。

## GET /api/v1/drama-projects/{id}/subjects

身份：登录本人。

输入：可选 `q,type,episodeId,cursor,limit`；type 为 `character|scene|prop`。

成功：200 `{items,nextCursor}`，每项含 `subjectId,projectId,type,name,description,fields,primaryCandidateId,primaryAssetId,episodeIds,revision,createdAt,updatedAt`。

错误：404 项目不存在；400 查询无效。

副作用：只读。

## POST /api/v1/drama-projects/{id}/subjects

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId,type,name}` 与可选 `description,fields,episodeIds`。

成功：201 主体对象。

错误：409 `SUBJECT_NAME_CONFLICT/REQUEST_CONFLICT`；400 字段或分集范围无效。

副作用：项目级创建主体并维护本集出现关系；不产生候选或媒体引用。

## PUT /api/v1/drama-episodes/{id}/subjects

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId,subjectIds}`，提交完整出现集合；主体必须属于同项目。

成功：200 `{episodeId,subjectIds}`。

错误：400 `SUBJECT_SCOPE_INVALID/SUBJECT_IDS_INVALID`；404 分集或主体不存在。

副作用：同事务替换该集出现关系。

## GET /api/v1/drama-subjects/{id}

身份：登录本人。

输入：主体 UUID，无查询参数。

成功：200 主体对象，附 `candidates[]` 与 `referenceAssetIds[]`；候选含 `final` 标记。

错误：404 本人范围外或不存在。

副作用：只读。

## PATCH /api/v1/drama-subjects/{id}

身份：登录本人，精确 Origin、JSON。

输入：严格 `baseRevision` 与可选 `name,description,fields`。

成功：200 新主体对象。

错误：409 `REVISION_CONFLICT/SUBJECT_NAME_CONFLICT`；404 本人范围外或不存在。

副作用：同项目内同类型同名唯一。

## DELETE /api/v1/drama-subjects/{id}

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId}`。

成功：200 `{deleted:true,subjectId}`。

错误：404 本人范围外或不存在。

副作用：释放候选、定稿、参考图显式引用并删除主体关系；来源历史与个人库副本保留，不进入资产回收站。

## GET /api/v1/drama-subjects/{id}/candidates

身份：登录本人。

输入：主体 UUID，无查询参数。

成功：200 `{items}`，每项 `{candidateId,assetId,source,final,createdAt}`。

错误：404 本人范围外或不存在。

副作用：只读。

## POST /api/v1/drama-subjects/{id}/candidates

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId,source}`；`source` 为 `{kind:'generation_history',historyId}`、`{kind:'personal_library',libraryItemId}` 或 `{kind:'direct_upload',assetId}`。

成功：201 `{candidateId,assetId,source,final:false,createdAt}`。

错误：400 资产非 ready；409 `HISTORY_NOT_ACTIVE/LIBRARY_ITEM_NOT_ACTIVE/REQUEST_CONFLICT`。

副作用：先锁项目、按 ID 排序的资产，再锁来源并复核，最后锁主体；核对媒体为图片后登记候选并写 `drama-subject-candidate` 引用。

## DELETE /api/v1/drama-subjects/{id}/candidates/{candidateId}

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId}`。

成功：200 `{deleted:true,candidateId,clearedFinal}`。

错误：404 候选不存在；409 请求冲突。

副作用：释放该候选引用；若为定稿则同时清空定稿位并释放定稿引用；来源保留，不入回收站。

## PUT /api/v1/drama-subjects/{id}/primary

身份：登录本人，精确 Origin、JSON。

输入：严格 `{candidateId,baseRevision}`。

成功：200 主体对象，更新 `primaryCandidateId`。

错误：409 `REVISION_CONFLICT`；404 候选不存在。

副作用：替换定稿并同步 `drama-subject-final` 引用。

## DELETE /api/v1/drama-subjects/{id}/primary

身份：登录本人，精确 Origin、JSON。

输入：严格 `{baseRevision}`。

成功：200 主体对象，`primaryCandidateId:null`。

错误：409 `REVISION_CONFLICT`。

副作用：只清空定稿位并释放定稿引用，不删除候选、历史或个人库副本。

## PUT /api/v1/drama-subjects/{id}/references

身份：登录本人，精确 Origin、JSON。

输入：严格 `{baseRevision}` 加 `items` 或 `assetIds` 二选一，可选 `primaryAssetId`；`items` 为服务端来源对象数组，`assetIds` 只能复用本项目已保存的业务位置；最多 16 个，primaryAssetId 必须在集合内。

成功：200 `{subjectId,referenceAssetIds,primaryAssetId}`。

错误：400 `PRIMARY_REFERENCE_INVALID/REFERENCES_REQUIRED/REFERENCES_INVALID`；409 `REVISION_CONFLICT/ASSET_NOT_HELD_BY_PROJECT`。

副作用：先锁项目、全部资产，再锁主体并复核 revision；增量维护 `drama-subject-reference` 引用；被移除参考图不删除来源。

## GET /api/v1/drama-episodes/{id}/storyboard

身份：登录本人。

输入：可选 `cursor,limit`。

成功：200 `{episode,set,items,nextCursor}`；尚无分镜时 `set:null,items:[]`。item 为镜头对象，含内容、候选、主体引用、图片/视频定稿候选 ID 和 revision。

错误：404 分集不存在；400 查询无效。

副作用：只读当前版本；本切片手工创建首个版本。

## POST /api/v1/drama-episodes/{id}/shots

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId,content}` 与可选 `ordinal,subjectIds,afterShotId`；content 仅允许 `heading,description,dialogue,camera,shotSize,duration,prompt,mentions,notes`。

成功：201 镜头对象；首次创建建立分镜版本 1，并将分集状态推进到 `storyboarded`。

错误：400 `SHOT_CONTENT_INVALID/SUBJECT_SCOPE_INVALID/SHOT_SCOPE_INVALID`；404 分集不存在。

副作用：插入镜头并维护镜头主体引用。

## PATCH /api/v1/drama-shots/{id}

身份：登录本人，精确 Origin、JSON。

输入：严格 `baseRevision` 与可选 `content`，content 同上白名单，按字段合并。

成功：200 新镜头对象。

错误：409 `REVISION_CONFLICT`；404 本人范围外或不存在。

副作用：更新镜头内容，不改候选媒体。

## DELETE /api/v1/drama-shots/{id}

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId}`。

成功：200 `{deleted:true,shotId}`。

错误：404 本人范围外或不存在。

副作用：释放镜头候选与定稿引用，删除镜头并重排序号；历史与个人库副本保留。

## POST /api/v1/drama-shots/{id}/copies

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId}`。

成功：201 复制后的镜头对象，插在原镜头之后。

错误：404 本人范围外或不存在；409 请求冲突。

副作用：复制镜头字段和主体关系，不复制候选媒体。

## PUT /api/v1/drama-episodes/{id}/storyboard/order

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId,baseRevision,shotIds}`；shotIds 必须是当前版本全部镜头的完整排列。

成功：200 `{set,items}`，set revision 加一。

错误：409 `REVISION_CONFLICT`；400 `SHOT_ORDER_INCOMPLETE`；404 当前分镜不存在。

副作用：按完整顺序重排镜头序号。

## GET /api/v1/drama-shots/{id}/candidates

身份：登录本人。

输入：镜头 UUID，无查询参数。

成功：200 `{shotId,items}`，每项含 `candidateId,mediaType,assetId,source,final,createdAt`。

错误：404 本人范围外或不存在。

副作用：只读。

## POST /api/v1/drama-shots/{id}/candidates

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId,source}` 与可选 `mediaType`；`source` 使用同一服务端来源对象，mediaType 为 `image|video`，省略时按真实资产 MIME 推断。

成功：201 候选对象。

错误：400 `MEDIA_TYPE_MISMATCH/ASSET_NOT_READY`；409 来源条目不在活动区。

副作用：先锁项目、按 ID 排序的资产，再锁来源并复核，最后锁镜头；核对 MIME 与 mediaType 后登记候选并写 `drama-shot-candidate` 引用。

## DELETE /api/v1/drama-shots/{id}/candidates/{candidateId}

身份：登录本人，精确 Origin、JSON。

输入：严格 `{requestId}`。

成功：200 `{deleted:true,candidateId,clearedFinal}`。

错误：404 候选不存在。

副作用：释放候选引用；若为当前图片/视频定稿则清空该位置并释放定稿引用；不入回收站。

## PUT /api/v1/drama-shots/{id}/final

身份：登录本人，精确 Origin、JSON。

输入：严格 `{candidateId,baseRevision}`。

成功：200 镜头对象，对应 `primaryImageCandidateId` 或 `primaryVideoCandidateId` 更新。

错误：409 `REVISION_CONFLICT`；404 候选不存在。

副作用：替换对应媒体的定稿引用。

## DELETE /api/v1/drama-shots/{id}/final

身份：登录本人，精确 Origin、JSON。

输入：严格 `{baseRevision,mediaType}`，mediaType 为 `image|video`。

成功：200 镜头对象，对应定稿位为 null。

错误：409 `REVISION_CONFLICT`；400 `MEDIA_TYPE_INVALID`。

副作用：只清空该定稿位并释放引用，不删除候选或来源。
