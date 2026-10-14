# mail-bridge/src/
> L2 | 父级: ../CLAUDE.md

成员清单
server.js: HMAC API 入口；注入 SMTP 和 IMAP 核验回调。
config.js: 读取容器配置与只读凭据文件。
security/: 请求签名和持久化幂等账本。
smtp/: Stalwart 出站 SMTP 到 Worker 的转发。
stalwart/: 主体配置、入站投递和 IMAP 副本核验。

API 仅暴露白名单业务错误码。
未知内部异常统一脱敏。
[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
