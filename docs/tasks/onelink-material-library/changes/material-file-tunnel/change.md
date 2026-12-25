# 本地素材文件隧道

```mio-change
{"version":1,"type":"feature","section":"7. 认证回调与本地开发环境"}
```

内网开发机上的私有 COS 不能直接给公网隧道外的调用方拉取。本地需要一条只读文件入口，把指定对象经短时 HMAC 地址暴露出去，同时不改素材登记的 COS 签名契约。

## 方案

新增 `scripts/service/material-file-proxy.ts`，仅监听 `127.0.0.1`，只接受 `GET /f?key&exp&sig`。对象键限制为 `mio/raw|derived|thumbnails/` 下的安全路径，签名有效期最多 600 秒。HMAC 密钥来自 `MIO_MATERIAL_FILE_HMAC_SECRET`，缺省时写入忽略目录 `.runtime/dev/material-file-hmac.secret`。操作者自行把 HTTPS 隧道指向该回环端口。

`CreateAsset` 仍签发 600 秒无 attachment 的 COS GET。本代理不随 `pnpm start:dev` 自动启动，也不转发登录、管理端或完整 API。

## 验收

回归覆盖合法签名读取、错误签名、过期、路径穿越、多余查询参数和非 GET 拒绝。密钥、隧道日志和探针对象不入库。
