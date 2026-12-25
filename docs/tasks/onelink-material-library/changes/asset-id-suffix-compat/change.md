# 素材 ID 后缀兼容

```mio-change
{"version":1,"type":"fix","section":"10. 上游适配、同步、轮换与视频联动"}
```

上游 `CreateAsset`、`GetAsset` 与 `ListAssets` 现在会返回 9 位后缀的素材 ID，例如 `asset-20261225163041-075c4m9ff`。后端原先只接受 5 位后缀，合法成功回执被记成 `UPSTREAM_RESPONSE_INVALID`。

## 方案

`isOnelinkMaterialAssetId` 同时接受 `asset-<14digits>-<5alnum>` 与 `asset-<14digits>-<9alnum>`。组 ID 仍只接受 5 位后缀。其他长度、非法字符和旧 unknown 操作不自动重发。

## 验收

协议回归覆盖 5 位与 9 位成功路径，以及 8 位、10 位和非法字符拒绝。本轮尚待验证。已 unknown 的旧登记不会因为规则放宽而自动补映射。
