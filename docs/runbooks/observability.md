# Cloud Mail × Stalwart 生产观测手册

本手册用于 `charcoalgo.com` 灰度、迁移和稳定运行。指标只允许记录技术状态、
计数、耗时、匿名化 request ID、account ID、job ID 和 provider message ID；禁止
记录邮件正文、附件、一次性密码、认证头、HMAC、token 或完整 SMTP 凭据。

## 发布阶段与放量门禁

```text
canary 地址 → 1 个内部账号 → 全部现有账号 → 新账号自动 provision
```

每个阶段必须先达到本页完成标准。canary 必须连续稳定 24 小时，期间丢信、
重复、DLQ 和无法解释的 4xx/5xx 均为 0，才允许迁移现有账号。任何门禁失败都
停止扩量，保留 Queue、DLQ、D1 job 和 R2 raw MIME，并按 `rollback.md` 回滚。

## 观测面板

### 入站链路

按 5 分钟和 1 小时窗口统计：

- `received`：Email Worker 接收数；
- `raw_stored`：R2 原始 MIME 写入成功数；
- `queued`：入站 Queue 投递成功数；
- `bridge_delivered`：Bridge 向 Stalwart 投递完成数；
- `duplicate_suppressed`：重复事件被幂等层拦截数；
- `retry`、`dlq`、最老消息年龄和处理耗时 p95。

必须满足 `received = raw_stored = 最终 delivered + 明确 duplicate`。短时在途差异
可以存在，但最老消息年龄超过 5 分钟、DLQ 非零或 R2 key 缺失立即停止扩量。

### Provisioning

统计 `PENDING`、`PROVISIONING`、`RETRY_WAIT`、`FAILED_MANUAL`、
`CREDENTIAL_UNKNOWN` 的数量和最老年龄，以及 reconcile 的 `missing`、`conflict`、
`orphan`、`deleted` 数量。

- canary 创建后 60 秒内应达到 `ACTIVE`；
- `FAILED_MANUAL`、`CREDENTIAL_UNKNOWN`、未知 `conflict` 必须为 0；
- orphan 只告警和登记，不自动删除；
- 密码轮换只记录动作结果和 credential version，不记录明文。

### 出站与归档

按 message-scope 和 recipient-scope 分开统计：

- Bridge SMTP accepted/temporary rejected/permanent rejected；
- Worker raw-send accepted/duplicate/uncertain/conflict；
- Cloudflare delivered/deferred/bounced；
- Cloud Mail Sent archived；
- Stalwart Sent appended；
- Sent outbox pending/retry/DLQ 和最老年龄。

单收件人 canary 应出现一个 provider delivery 和一个 Cloud Mail Sent。多收件人邮件
允许多个 provider delivery，但 message-scope 只能归档一份 Sent。任何未知结果都
保持 `451`/重试语义，不允许改走另一条 relay 盲发。

### VPS 与协议服务

至少每 5 分钟检查：

- Stalwart、Mail Bridge、cloudflared 容器健康和重启次数；
- 根磁盘使用率、可用内存、负载和 inode；
- `mailbox.inwindoverseas.com:993` 与 `:465` TLS 握手和证书到期时间；
- Bridge `/health/live`、`/health/ready`；
- IMAP/SMTP 认证失败计数（不记录用户名和凭据）；
- 公网端口基线：只允许 22、443、465、993，25、8080、2525 必须不可达。

告警阈值：磁盘 70% warning、85% critical；证书 21 天 warning、7 天 critical；
任一容器连续重启或 ready 失败 2 次即停止扩量。

## 发布时检查频率

1. 部署后 0–30 分钟：持续观察，每 5 分钟记录一次摘要。
2. 30 分钟–4 小时：每 15 分钟检查一次。
3. 4–24 小时：至少每小时检查一次，并保留 24 小时门禁结论。
4. 稳态：每日检查 DLQ/最老消息，持续保留容量、TLS 和容器告警。

记录只保存计数、状态、时间和资源引用。需要排查具体邮件时，使用最小范围的
匿名 request ID/provider message ID，且必须经过单独授权后才能接触正文。

## Canary 验收

- [ ] Webmail 可登录，现有内容可读。
- [ ] IMAPS 993 和 SMTPS 465 使用 canary 独立密码成功登录。
- [ ] 一封入站在 Cloud Mail 和 Stalwart Inbox 各出现一次。
- [ ] 重放同一入站事件不产生重复邮件。
- [ ] Cloud Mail Web 发信后 Stalwart Sent 恰好一份。
- [ ] IMAP/SMTP 客户端发信经 Cloudflare 送达，Cloud Mail Sent 恰好一份。
- [ ] 禁用、恢复和密码轮换符合状态机，旧密码立即失效。
- [ ] MX、catch-all 和 `mail.inwindoverseas.com` 生产路由未变化。
- [ ] 所有 Queue/DLQ、R2 raw、D1 job 均可对账。

## 立即中止条件

出现丢信、重复投递、邮件循环、凭据泄露、错误账号被创建/删除、DLQ 非零、
最老消息持续增长、Bridge 暴露公网端口或 MX 变化时，立即停止新任务和放量。
先记录版本/队列/容器状态，再执行 `rollback.md`；不得删除队列、raw MIME、新表
或 principal 来“清理”故障。

