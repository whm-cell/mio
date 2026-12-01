# 资产快照迁移工具（M1 / M3）

**状态**：C1 实现候选。已交付规范 JSONL v1、只读清点、默认干跑、显式隔离目标加载、稳定源 ID 映射、冲突拒绝、墓碑保护与数量报告；已补旧仓库只读导出器及真实本地快照/私有 COS 隔离演练；完整业务迁移、正式账号映射及切换验收仍未完成。

本工具按[旧后端数据迁移 PRD](prd.md#m1--迁移框架)的 M1/M3 和[统一资产库 PRD](../unified-asset-library/prd.md#9-存量归位边界)处理存量媒体、生成历史与墓碑。旧库导出器属于旧后端仓库，本仓库只消费版本化的规范 JSONL；旧库打开方式、旧 ORM 查询和旧服务器 `uploads/` 的生成过程须由固定旧提交上的导出程序负责。

## 安全边界

- 命令没有 `--apply` 时只读取规范 JSONL 与 `uploads/` 目录，不连接 PostgreSQL、不访问 COS、不调用供应商。
- `--apply` 必须显式提供 `--database-url`。真实连接只接受专用 `mio_*migration`／`mio_*rehearsal` 库（须选中非 `public` schema），或 `*_test` 库中由 `authDatabase` 创建、带精确 `mio-auth-fixture:<64 hex>` comment 的随机 `mio_auth_<32 hex>` schema；`*_test.public` 一律拒绝。不允许从 `.env` 隐式推断写入目标。
- COS 只使用迁移环境实际注入的私有桶配置；CLI 把显式目标库传给传输层，不要求也不回退到 `MIO_ASSETS_DATABASE_URL`。对象直接写到 `mio/raw/<assetId>/<attemptId>`，使用私有 ACL、`x-cos-forbid-overwrite`、Content-MD5、SHA-256 元数据，并在写入后 HEAD 核对大小、ETag 与可读摘要。
- 上传源文件以 `O_NOFOLLOW` 打开，哈希与 PUT 复用同一文件描述符；父目录必须 realpath 落在 `--uploads` 根内，symlink 或替换文件会拒绝。
- 源快照和 `uploads/` 只读。工具不猜测 URL、文件名或提示词代表的业务身份，不把未知来源数据伪装成生成结果。
- 工具不创建个人库条目；存量用户的「我的资产」初始仍为空。漫剧、画布、创作等尚未实现的目标领域只记录 `deferred`，由对应单元继续转换。

## 规范 JSONL v1

每条非空行是一条独立记录，必须带 `formatVersion: 1`。未知字段、重复的同类 `sourceId`、绝对路径或 `..` 路径、非法时间、无效 UUID、敏感字段名（手机号、openid、密码、密钥等）都会使整次清点失败。`completedAt` 只能是带时区的 ISO8601 时间或 `null`；日期必须通过日历 roundtrip 校验（例如 `2026-02-30` 必须拒绝），`null` 是未知完成时间，不能用创建时间或执行时间补齐。

支持的记录类型如下。

### `media-reference`

用于业务对象对文件的显式引用。多个记录可以指向同一个 `objectId`；此时只上传一次文件，再建立多个引用。

```json
{
  "formatVersion": 1,
  "kind": "media-reference",
  "sourceId": "canvas-node-1-local",
  "ownerId": "user-1",
  "objectId": "uploads:canvas/1/local.png",
  "path": "canvas/1/local.png",
  "filename": "local.png",
  "contentType": "image/png",
  "sourceState": "active",
  "consumerKind": "canvas",
  "resourceId": "canvas-1",
  "positionKey": "node-1",
  "expectedSha256": "64-lowercase-hex"
}
```

- `objectId` 是旧存储对象的稳定身份；不得使用公开 URL、下载地址或猜测得到的哈希代替。
- `path` 是 `--uploads` 根目录下的规范相对路径。
- `sourceState` 取 `active`、`soft-deleted`、`recycled` 或 `retired`。只有同一对象仍存在至少一个 `active` 引用时才会上传；仅被删除、回收或退役状态引用的文件进入抑制清单，不迁入 `mio_assets`。
- `consumerKind`、`resourceId`、`positionKey` 共同定位下游显式引用。相同位置若已绑定别的资产，工具报告冲突而不覆盖。

### `generated-output`

用于可确认来源且仍有效的生成、编辑、转码或成片结果。它既引用原件，也登记统一生成历史。

```json
{
  "formatVersion": 1,
  "kind": "generated-output",
  "sourceId": "legacy-image-result-1",
  "ownerId": "user-1",
  "objectId": "uploads:image/result-1.png",
  "path": "image/result-1.png",
  "filename": "result-1.png",
  "contentType": "image/png",
  "sourceState": "active",
  "sourceDomain": "legacy-image",
  "dedupeKey": "legacy-image-result-1",
  "businessTaskId": "a5e2dca4-16c4-4a8a-a798-e88f9808511e",
  "outputIndex": 0,
  "completedAt": null,
  "displayName": "result-1.png",
  "mediaType": "image",
  "sourceSnapshot": { "surface": "legacy-image" },
  "expectedSha256": "64-lowercase-hex"
}
```

`businessTaskId + outputIndex` 在相同 `sourceDomain` 下构成历史输出位置；工具复用资产库现有登记函数，保留 `completedAt = null`、稳定输出顺序和来源快照。`sourceSnapshot` 写入前会递归检查敏感字段名，且不会出现在对账报告中。

### `generated-tombstone`

用于旧库中已删除的生成结果，只保存最小去重删除事实，不保存手机号、密钥、openid 或可复活的活动历史。

```json
{
  "formatVersion": 1,
  "kind": "generated-tombstone",
  "sourceId": "legacy-image-result-2",
  "dedupeKey": "legacy-image-result-2",
  "ownerId": "user-1",
  "deletedAt": "2026-11-01T00:00:00.000Z"
}
```

若同一 `ownerId + dedupeKey` 同时出现有效 `generated-output`，墓碑优先：该对象不会上传，也不会创建活动历史。该删除事实写入目标库 `mio_migration_generated_tombstones`，属于 PRD 允许的等价删除标识；未来领域加载也必须先查该表。

### `deferred`

尚未实现目标存储的业务域必须明确单列，不能硬塞进资产引用或按 URL 猜测身份。

```json
{
  "formatVersion": 1,
  "kind": "deferred",
  "sourceId": "drama-project-9",
  "domain": "drama",
  "reason": "drama target storage is not part of this unit"
}
```

`deferred` 只进入报告和目标库 `mio_migration_deferred_records`，不生成资产、历史或引用。

## 清点与数量闭合

`inventorySnapshot` 按 `objectId` 合并引用，并逐文件核对路径、归属、文件名、MIME 和可选 SHA-256。报告固定区分：

- `referencedExisting`：至少一个有效引用且物理文件存在，将会或已经上传的唯一对象数。
- `referencedMissing`：有效引用存在但物理文件缺失的唯一对象数；缺失引用逐条进入 `missing`。
- `suppressedExisting`：物理文件存在，但只有删除、回收或退役引用的对象。
- `unreferenced`：没有任何规范记录引用的物理文件及其精确字节数；这些是待产品评审的孤儿清单，不会被自动迁移。

总引用数必须满足：

```text
references.total = activeExisting + activeMissing + suppressed
```

物理对象数必须满足：

```text
physicalObjects.total = referencedExisting + suppressedExisting + unreferenced
```

另外，`record counts` 独立统计规范记录，`deferred` 单列，不参与媒体身份推断。报告不含手机号、openid、密钥或 `sourceSnapshot` 正文。

## 目标库状态与幂等

目标库使用独立 当前媒体 schema 内的 `mio_migration_` 前缀表：

| 表                     | 用途                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| `object_mappings`      | 旧 `objectId` 到目标 `assetId` 的永久映射，以及源 SHA-256、大小、对象键、上传 attempt 与状态 |
| `record_mappings`      | `kind + sourceId` 的输入摘要与目标引用/输出/历史 ID                                          |
| `generated_tombstones` | 不可复活的旧删除去重事实；主键为 `(owner_id, dedupe_key)`，不同 owner 可复用同一 dedupe key  |
| `missing_references`   | 有效引用但文件缺失的明细，供后续目标业务标记“文件不可用”                                     |
| `deferred_records`     | 未实现业务域及原因                                                                           |

资产登记复用现行 `mio_assets`、`mio_library_asset_integrity`、`mio_library_outputs`、`mio_library_history` 和 `mio_library_references` 约束。资产先预留稳定目标 ID 与对象键，再在事务外上传，上传成功后在一个 PG 事务中登记资产与完整性记录；历史、显式引用、墓碑、缺失和 deferred 在另一个 PG 事务中写入。

同一快照连续运行：

- 已登记对象不再上传，验收测试中上传次数保持不变。
- 已加载记录按 `kind + sourceId` 比较输入摘要；一致则跳过。
- `completedAt = null` 保持为 `null`。
- 墓碑优先，相关活动输出不写历史。
- 报告只统计本快照涉及的 ID；同一迁移 schema 中其他批次不会污染本轮数量。
- 相同记录内容发生变化时抛出 `MIGRATION_CONFLICT`，不覆盖已登记资产、历史或引用。

加载器在上传对象前预检已存在的记录、待处理和缺失引用摘要；发现已有输入冲突时拒绝本轮上传。预检不锁定后续全部操作，事务内仍再次核对，因此并发写入或其他晚发现的冲突仍可能发生在上传之后，已上传对象按既有映射恢复流程处理。

如果新生成输出的 `sourceId` 在目标中仍有待处理记录，默认在上传前拒绝；同一输入同时声明两者也拒绝。可在显式 `--apply` 时提供 `--prior-snapshot`：仅允许 `legacy-generated-assets` 的旧待处理记录，且旧记录摘要须与目标一致。输出登记、旧记录移除与 `mio_migration_deferred_resolutions` 中的旧原因、旧/新摘要和目标输出 ID 在同一事务提交；事务串行化，重放核验审计，不允许旧快照复活待处理状态。源文件缺失或墓碑抑制不会自动解决待处理记录。此能力只适用于隔离迁移目标，不改变已登记输出的输入摘要或完成时间。

隔离目标只读核对发现本次 36 条新输出均有旧待处理记录。转换流程已通过隔离数据库测试，尚未对这 36 条执行实际转换；旧 11 条的输入摘要冲突也仍需单独核对及处理。

新增一个有效文件并增加对应规范记录后，只上传和登记新增对象；已登记对象保持不变。

## 命令

干跑是默认行为：

```bash
node scripts/migrations/asset-migration/cli.ts \
  --snapshot /path/to/snapshot.jsonl \
  --uploads /path/to/uploads \
  --report /path/to/plan-report.json
```

显式写入隔离目标：

```bash
node scripts/migrations/asset-migration/cli.ts \
  --snapshot /path/to/snapshot.jsonl \
  --uploads /path/to/uploads \
  --apply \
  --database-url 'postgresql://.../mio_migration?options=-csearch_path%3Dmio_migration' \
  --report /path/to/apply-report.json
```

`--apply` 还需要迁移环境提供既有 `MIO_COS_*` 私有桶配置。专用 `mio_*migration`／`mio_*rehearsal` 库也必须选中非 `public` schema；`mio_auth_test`／`mio_regression_test` 只能使用 `authDatabase` 创建并带精确 `mio-auth-fixture:<64 hex>` comment 的随机 `mio_auth_<32 hex>` schema，`public` 拒绝。命令只用显式目标数据库；COS 传输层复用该显式目标构造配置，不读取 `MIO_ASSETS_DATABASE_URL` 作为写入回退。

报告中 `mode` 区分 `dry-run` 与 `apply`；应用后的报告由目标库实际状态生成，因此同一快照、同一目标状态下重复运行会得到相同报告。每次运行的新增写入数只在命令 stderr 中报告，不进入持久对账报告。若输入或目标状态发生冲突，命令以非零状态退出，并把 `status: conflict`、快照指纹和结构化错误写入 `--report` 指定的文件，不覆盖目标事实。

## 已执行验证

```bash
pnpm test tests/migrations
pnpm exec eslint scripts/migrations/asset-migration tests/migrations
pnpm exec tsc -p .work/asset-migration-tsconfig.json --noEmit
```

隔离 PG 测试覆盖：规范格式拒绝（含非法日历日期）、未知完成时间保持 `null`、墓碑优先及 owner 级墓碑键、共享对象只上传一次、缺失/抑制/孤儿分类闭合、连续加载零新增、相同报告、修改记录冲突不覆盖，以及新增文件只补传新增对象；另有显式目标/COS 配置与上传 symlink/realpath 边界的无网络回归。

## 未完成与后续接入

- 旧仓库导出器与本地真实快照演练已接通，见本页末尾；所选来源与早期a73df40不同，不混用旧接受，生产快照仍需单独核对。
- 已执行真实本地旧库的只读快照及私有COS隔离演练，未执行生产切换或源数据修改。
- 漫剧、画布、创作、真人素材等业务对象转换仍为 `deferred`；本工具当前只建立显式媒体引用和生成历史，不创建这些业务记录。
- 真实旧数据演练、抽样 SHA-256 下载核对、增量补传和切换验收仍待 M3/M8/U5。

## 共享配置接入需求

本任务按独占边界只修改 `scripts/migrations/**`、`tests/migrations/**` 和本文档。父代理集成时需要在共享护栏中登记：

- `harness.config.json`：将 `scripts/migrations` 声明为 `development` source root，并允许它依赖 `scripts/migrations`、`src/assets/config.ts`、`src/assets/schema.ts`、`src/asset-library/schema.ts`、`src/asset-library/store.ts`、`src/integrations/cos.ts`。
- `package.json`：按需增加只读 `legacy-assets:plan` 与显式写入 `legacy-assets:apply` 脚本入口；脚本入口不改变默认干跑语义。
- 不登记公共 result、不提交、不推送，也不修改运行时公共 HTTP 接口。

## 2026-11-30：真实旧库隔离演练

旧仓库新增 backend/scripts/export_asset_migration_snapshot.py，来源基线为97e2ac2088a97ed58ffd809b1cea823c104325af，本地导出器提交f0364cc8。显式源URL环境变量、0600 owner映射、只读一致性快照、行数/输出预算、同fd媒体魔数/SHA-256/大小和file_url/storage_key核对，原子输出且不覆盖；重复owner JSON键拒绝。17项隔离回归通过。

真实旧本地库224资产、216存储对象、229任务已备份并隔离恢复，uploads独立复制。规范224行中11个可信生成输出、213个deferred（199缺生成身份、9生成位置重复、4本地原件缺失、1owner冲突）。11个输出共36,540,446字节已进入真实私有COS和专用rehearsal库的非public schema，历史11条；重复加载零上传/零写入、报告一致，3个原件下载SHA-256和大小一致。2565个未归属文件全部保留。

演练owner为显式合成隔离身份，不是正式账号映射。terminal_at使用UTC的依据是旧task_event_outbox.utcnow()及canvas_history_backfill的明确转换；另一次无时区快照保留null，其覆盖已加载UTC输入被正确拒绝。消费者引用未导出，正式账号映射、213条问题归因、业务转换与生产切换仍待完成。旧数据未改，不授予删除/GC资格。

2026-12-01 本地导出器进一步拒绝成功与失败结果重复序号，按任务、序号及记录 ID 分页以免漏掉跨页重复项，并核对无任务 ID 但已有结果序号的冲突。隔离 SQLite 定向测试 25 项通过。对上述同一旧库恢复副本和 uploads 副本只读重跑：224 条源身份一致，其中 47 条可信生成输出、177 条 deferred（162 身份不可用、7 文件不可用、5 位置冲突、2 生成位置重复、1 owner 冲突）。相对先前 11 条输出，36 条由 deferred 转为输出；先前 11 条的来源快照均有变化，其中 5 条完成时间也变化，不能直接覆盖已加载的演练目标。新干跑显示 47 条有效引用、45 个唯一文件、2531 个当前导出未引用文件，引用和物理文件数量闭合；因为业务消费者引用尚未导出，未引用不是孤儿或可清理的证明。未执行新一轮上传、目标写入或源库修改；正式账号映射与消费方对账仍待完成。

对比补充：旧 11 条中 6 条的完成时间两次均为 null，另 5 条新值均比旧值晚 8 小时；11 条来源快照差异均含恢复身份标记。新导出显式指定 UTC，旧源码将无时区 terminal_at 解释为 UTC，但旧输出与已加载目标的时间差仍须逐条核实源值、导出版本和目标实际值；不能仅凭固定时差自动修正或覆盖。

对恢复源库与演练目标只读逐条核对：11 条均存在，目标时间全部等于旧快照；按旧源码将源库无时区 `terminal_at` 解释为 UTC 后，11 条全部等于新快照（其中 6 条源值为空），只有 6 条同时等于旧快照。5 条目标记录因而与该来源解释不一致。旧导出采用何种转换仍待追溯；目标修正必须保留原值、输入身份和审计，并在独立环境验证，当前未更改目标。

本地加载器对新的生成输出先原子认领 `(sourceKind, businessTaskId, outputIndex)`；不同来源即使指向同一原件也不能静默复用已占用的位置。隔离迁移回归覆盖该冲突及待处理转换遇到后续冲突时的事务回滚。相关改动仍在本地，未形成正式候选；最新验证范围及剩余事项见[资产库进度快照](../unified-asset-library/prd.md#当前进度快照)。
