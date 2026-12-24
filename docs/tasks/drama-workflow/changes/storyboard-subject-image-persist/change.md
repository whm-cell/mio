# 分镜导入主体图落库与未定稿读回

```mio-change
{"version":1,"type":"fix","section":"D4 · 分镜与分镜图"}
```

## 问题与目标

分镜导入主体图后，若图片只停留在候选、尚未定稿，创作分镜或刷新总览时会看不到这张图。目标是：本地上传或从资产库选择写入主体候选后立即落库；未定稿时总览仍返回该主体当前图；镜头生图继续只自动带入定稿图。

## 方案与范围

- `POST /drama-subjects/{id}/candidates` 继续作为本地上传与资产库选择的落库入口，不自动定稿。
- `PATCH /drama-shots/{id}` 的 `creationForm.references` 继续在写入当下保存镜头草稿参考。
- `GET /drama-projects/{id}/overview` 的 `media.subjects` 改为当前主体图：有定稿用定稿，否则用该主体最新候选。`progress.subjects.*.finalized` 仍只统计定稿。
- 重新分镜仍创建新版本空 `creationForm`，不把旧镜头草稿槽静默拷到新镜头。

非目标：不改镜头生图只带定稿图；不实现独立前端；不部署。

## 验收

- 上传或选材写入 candidates 后 GET 仍返回该 `assetId`，项目持有同步。
- PATCH `creationForm.references` 后 GET 镜头仍返回该参考。
- 未定稿但已有候选时，overview `media.subjects` 返回最新候选，`finalized` 仍为 0。
- 导入未定稿主体图后生成分镜，overview 仍能读到该主体当前图。
- 镜头生图仍只自动带入定稿主体图。

本轮定向回归已覆盖候选落库、creationForm 回读、未定稿总览读回和创作分镜后主体图仍在。现行读取口径见[漫剧 API](../../../../apis/drama.md)。工作区另有无关的上传签名校验改动，导致依赖 `uploadOriginal` 的既有用例失败，与本次读模型无关。
