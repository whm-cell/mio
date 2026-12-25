# 官方音色目录资料与实际音色对齐

```mio-change
{"version":1,"type":"fix","section":"3.1 Unit 1：web-admin-console（后台管理 API、模型策略与独立 Web 控制台）"}
```

首页选声弹窗直接展示官方目录的名称、标签和描述。部分条目的展示资料与实际试听不一致，用户会按错误名称或性别选用音色。本变更只改正已核实条目的目录资料，并下架当前上游已不存在的错误 ID。

## 问题与目标

`English_Cute_Girl` 的官方名称是 Cute Girl，实际合成为青年女声，目录却写成男、儿童和男童声。同类问题还包括粤语旁白被标成「善良女声」、韩语奶奶音色被标成 Kind Grandfather，以及若干描述把男女声写反。另有 19 个 `English_*` 条目标成日语，当前上游返回 voice id not exist。

目标：展示名称、性别、年龄和描述与实际音色一致；无效 ID 不再出现在用户列表。

## 范围与方案

- 保留全部 `upstreamId`。只改已核实条目的 `name`、`gender`、`age`、`description` 和 `tags`。
- 通过既有 `PATCH /api/v1/admin/voice-library/{id}` 写回，保留审计。
- 对上游确认不存在的 19 个错误 ID 执行下架，不删除历史引用。
- 不改列表接口、搜索、筛选或前端映射，不重导全库。

## 验收

- 搜索 Cute Girl 时，英语条目仍名 Cute Girl，标签为女、青年，描述不再写男童声。
- 已核实的同类错名、错性别和错描述已改正。
- 19 个无效 `English_*` ID 已下架，用户列表不再展示。

## 规范与旧成果

现行契约：[后台音色库](../../../../apis/admin.md#patch-apiv1adminvoice-libraryid) · [用户音色列表](../../../../apis/audio.md#get-apiv1audiovoices)。旧成果见[官方音色库管理](../admin-voice-library/change.md)。本修复尚未形成已接受成果。
