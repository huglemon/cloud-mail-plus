# mail-bridge/test/
> L2 | 父级: ../CLAUDE.md

成员清单
config.spec.js: 容器配置校验。
file-nonce-store.spec.js: 请求 nonce 持久化。
file-operation-ledger.spec.js: 操作状态落盘与恢复。
hmac.spec.js: 请求验签与重放拒绝。
inbound-content.spec.js: 同 Message-ID 的正文附件差异。
inbound-idempotency.spec.js: SMTP 接收后先核验再重试。
outbound-server.spec.js: 出站转发与幂等。
principal-client.spec.js: 主体配置接口。
sent-client.spec.js: IMAP 归档、放置与内容核验。
server.spec.js: HTTP 认证、接口与安全错误码。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
