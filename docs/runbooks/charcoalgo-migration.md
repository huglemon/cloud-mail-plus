# CharcoalGo 邮箱迁移 Runbook

本手册用于把 `charcoalgo.com` 的现有 Cloud Mail 账号逐个对账并加入
Stalwart。D1 `account` 始终是业务事实源；迁移不修改 MX、catch-all Email
Routing 或 `mail.inwindoverseas.com` 的生产路由。

## 安全边界

- 默认操作是只读 dry-run。
- `apply` 只为 `missing` 项创建幂等 provisioning job。
- `conflict`、`orphan`、`deleted` 只报告，必须人工核验，不能自动删除或覆盖。
- 软删除账号不迁移。
- 脚本、API 和日志都不得包含邮箱密码、Bridge 密钥或管理员 token。
- 每次 apply 默认只处理 1 个邮箱；前一个账号验证通过后再继续。

## 核心服务接口

`provisioning-reconcile-service.js` 暴露两个函数：

```js
planProvisioningReconcile(db, {
  domain,
  observedPrincipals, // 可选：[{ principalId, email }]
})

applyProvisioningReconcile(db, {
  domain,
  observedPrincipals,
  batchSize: 1,
})
```

Bridge 提供的 `observedPrincipals` 仅含 principal ID 和邮箱地址，不得包含
密码。没有快照时服务可基于 D1 link 状态做初步 dry-run；正式迁移前必须由
管理员 API 获取实时 Stalwart 快照，以识别 orphan 和跨账号冲突。

差异分类：

- `missing`：有效 D1 account 尚无可用 principal，可安全创建或 reconcile。
- `active`：D1 link、状态及 Stalwart 快照一致。
- `orphan`：Stalwart 中存在，但没有对应的有效 D1 account。
- `conflict`：principal ID、邮箱或生命周期状态不一致，需要人工处理。
- `deleted`：D1 account 已软删除，apply 明确跳过。

## 管理员路由

已注册以下管理员专用路由：

```text
GET  /api/admin/provisioning/reconcile?domain=charcoalgo.com
POST /api/admin/provisioning/reconcile
```

POST 请求体：

```json
{
  "domain": "charcoalgo.com",
  "apply": true,
  "batchSize": 1
}
```

路由必须：

1. 仅允许系统管理员访问，并在 `security.js` 使用独立权限键，例如
   `provisioning:reconcile`，不要复用普通 `account:query`。
2. 服务端从 Bridge 获取实时、无密码 principal 快照；客户端不能提交或伪造
   该快照。
3. GET 只调用 `planProvisioningReconcile`。
4. POST 必须同时检查布尔值 `apply === true`，再调用
   `applyProvisioningReconcile`。
5. 创建 job 后投递到 `PROVISIONING_QUEUE`；队列发送失败由既有 outbox 恢复，
   不回滚 D1 job。
6. 响应设置 `Cache-Control: no-store`，审计日志只记录操作者、domain、
   account ID、action 和 job ID。

## 本地与 canary 操作

### 先保存 Stalwart 路由快照

Stalwart 0.16 的配置对象通过 JMAP/`stalwart-cli` 管理。变更出站策略前，先把
当前路由和策略导出为可回放的 NDJSON，并放入本次变更记录（快照中的 secret
必须保持 Stalwart 默认的掩码值，不得提交真实凭据）：

```bash
stalwart-cli snapshot MtaRoute MtaOutboundStrategy \
  --output stalwart-outbound-before.ndjson
```

创建 `cloud-mail-bridge` 与 disabled fallback 后再导出一份
`stalwart-outbound-after.ndjson`。上线门禁必须确认：活动策略只选择 Bridge，
fallback 对象存在但没有被自动选择；回滚时只应用已审核的 before 快照。

先设置环境变量。不要把 token 写进命令行参数或 shell history：

```bash
export CLOUD_MAIL_BASE_URL='https://<canary-host>'
export CLOUD_MAIL_ADMIN_TOKEN='<administrator-session-token>'
```

默认 dry-run：

```bash
node scripts/reconcile-charcoalgo.mjs --domain charcoalgo.com
```

也可以显式写出 dry-run：

```bash
node scripts/reconcile-charcoalgo.mjs \
  --domain charcoalgo.com \
  --dry-run
```

仅在核对 dry-run 后显式 apply，每批一个：

```bash
node scripts/reconcile-charcoalgo.mjs \
  --domain charcoalgo.com \
  --apply \
  --batch-size 1
```

脚本输出经过字段白名单过滤，不显示密码、token、Bridge 原始响应或 HTTP 错误
正文。

## 执行顺序

1. 按 `cloudflare-production-baseline.md` 导出 D1、记录 R2 生命周期状态，并完成
   Stalwart data/config 的隔离恢复验证；记录 Worker、Bridge、Stalwart 稳定版本。
2. 运行 dry-run，保存分类数量和 account ID，不保存敏感响应。
3. 人工处理所有 `conflict`，确认 `orphan` 来源；不得直接删除 orphan。
4. 创建 `stalwart-canary@charcoalgo.com`，完成入站、重复入站、大附件、
   IMAP/SMTP 登录、两条出站、禁用/恢复和密码轮换测试。
5. canary 连续观察至少 24 小时，要求丢信 0、重复 0、DLQ 0、无法解释的
   4xx/5xx 0。
6. 对现有账号执行 `--apply --batch-size 1`，每个账号达到 ACTIVE 并完成收发
   验证后再处理下一个。
7. 重跑 dry-run；目标是 `missing=0`、`conflict=0`，且所有 orphan 均有人工
   处置记录。

迁移期间按 `observability.md` 记录入站、provisioning、出站、Queue/DLQ 和 VPS
健康状态。任一账号未达到 `ACTIVE` 或收发验收失败时，不得继续下一批。

迁移必须查询执行时 D1 数据，不能硬编码历史观察到的邮箱地址。

## 中止与回滚

出现丢信、重复 Sent、持续 DLQ、无法解释的权限错误或 Bridge 不健康时立即
停止下一批：

- 暂停新的 apply 和 provisioning consumer；保留 D1 job、Queue、DLQ 和 R2 raw。
- canary Email Routing 精确规则切回稳定 Worker/version。
- 出站按 `outbound-routing.md` 切回 Stalwart 直连 Cloudflare relay。
- 不删除新表、principal、邮件或 raw MIME；恢复后用相同幂等键继续 reconcile。

生产 apply、路由切换、VPS 配置和凭据轮换均属于生产变更，执行前需要单独、
明确授权。
