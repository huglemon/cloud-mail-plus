# CharcoalGo Stalwart Integration Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 在不改变 `charcoalgo.com` 现有 Cloudflare MX 和 Cloud Mail Web 入口的前提下，让每个 Cloud Mail 邮箱拥有独立的 Stalwart 邮箱账户与独立客户端密码，并可靠打通 Cloudflare 入站、Stalwart IMAP/SMTP、Cloud Mail 归档和 Cloudflare Email Sending。

**Architecture:** Cloud Mail 的 D1 `account` 是邮箱业务事实源，Stalwart principal 与其严格 1:1。入站原始 MIME 先落 R2，再通过专用 Queue 和 Mail Bridge 投递到 Stalwart；出站由 Stalwart 交给 Mail Bridge，再由 Cloud Mail 调用 Cloudflare Email Sending 并归档。Mail Bridge 运行在 VPS 的 Docker 私网中，通过 Cloudflare Tunnel 暴露最小 HTTP 接口，Stalwart 的 25 端口不对公网开放。所有跨系统操作采用 outbox/job、幂等键、重试和 DLQ，不尝试 D1 与 Stalwart 的伪分布式事务。

**Tech Stack:** Cloudflare Workers、Email Routing、Email Sending、Queues、R2、D1、Vue 3、Node.js 22、Fastify、Nodemailer、smtp-server、ImapFlow、Docker Compose、Cloudflare Tunnel、Stalwart v0.16.x、Vitest。

---

## 0. 已确认边界与默认决策

### 保持不变

- `mail.inwindoverseas.com` 继续作为 Cloud Mail Web 入口，不改作 IMAP/SMTP 主机名。
- `charcoalgo.com` 的 MX 继续指向 Cloudflare Email Routing。
- Cloudflare Worker 继续负责入站归档、Webmail 和 Cloudflare Email Sending。
- Stalwart 继续运行于 `83.229.120.99`，公网仅开放 `443/465/993`；端口 `25` 只允许 Docker 私网访问。
- 已有 `/external/send`、`skipSentSync`、Cloudflare Message-ID 替换和 `/api/sent-append` 思路保留，避免重复建设。

### 推荐默认值

- 协议主机名：`mailbox.inwindoverseas.com`，DNS-only A/AAAA 指向 VPS。这样未来其他业务域也可复用同一 Stalwart，不与 Worker 自定义域冲突。
- 邮箱关系：每一条有效 `account` 对应一个 Stalwart principal；附属邮箱也不是 alias。
- 第一阶段密码：创建邮箱时生成一个高强度、独立的 Stalwart 主密码，只展示一次，不写入 D1、KV、日志或分析系统；“重新生成”即轮换此密码并使旧密码失效。
- 第二阶段密码：需要“同一邮箱按设备独立撤销”时，让邮箱所有者登录 Stalwart Account Manager 自助生成命名 App Password。Stalwart 管理员不能代表用户直接生成 App Password，不能伪造该能力。
- 灰度账号：新增 `stalwart-canary@charcoalgo.com`，不先迁移现有业务账号。

### 完成标准

1. 新建 Cloud Mail 邮箱后，60 秒内自动变为 `ACTIVE`，并只展示一次客户端密码。
2. 用户可用该邮箱和密码通过 `mailbox.inwindoverseas.com:993`/`:465` 登录和收发。
3. 入站邮件同时出现在 Cloud Mail 和 Stalwart Inbox；重复投递不会生成重复邮件。
4. OKKI/IMAP 客户端出站经 Cloudflare Email Sending 发出，并在 Cloud Mail 中归档；客户端自身的 Sent 不重复。
5. Cloud Mail Web 发信后，Stalwart Sent 中有且只有一份。
6. 禁用、恢复、删除邮箱会同步改变对应 principal，失败可重试、可审计。
7. 能在 10 分钟内回滚到当前 Cloudflare Worker 版本和 Stalwart 直连 Cloudflare relay 路径，MX 无需变更。

---

## Task 1: 固化现网配置与安全发布基线

**Files:**

- Modify: `.github/workflows/deploy.yml`（按仓库实际工作流文件名定位）
- Modify: `mail-worker/package.json`
- Modify: `mail-worker/vitest.config.js`
- Modify: `mail-worker/wrangler.toml`
- Create: `mail-worker/wrangler.production.example.toml`
- Create: `docs/runbooks/cloudflare-production-baseline.md`
- Create: `docs/runbooks/rollback.md`

**Step 1: 为错误测试脚本写失败断言**

在 CI 校验脚本中断言 `pnpm test` 只运行 Vitest，且任何测试命令都不得包含 `wrangler deploy`。当前断言应失败，因为 `mail-worker/package.json` 的 `test` 实际部署测试 Worker。

**Step 2: 导出现网只读清单**

记录但不提交 secret：Worker 当前版本、D1/KV/R2/Email bindings、环境变量名、Queue、custom domain、Email Routing rules、Email Sending domain、Stalwart 容器镜像 digest、Compose 文件校验值和防火墙规则。

```bash
cd mail-worker
pnpm exec wrangler versions list
pnpm exec wrangler deployments list
pnpm exec wrangler secret list
ssh root@83.229.120.99 'docker inspect stalwart --format={{.Image}} && sha256sum /opt/stalwart/docker-compose.yml'
```

不得把 token、API key、密码或 SSH 密码写入文档和 Git。

**Step 3: 修复测试命令和 Vitest 配置**

- `test`: `vitest run`
- `test:watch`: `vitest`
- 原部署行为改名为 `deploy:test`
- `vitest.config.js` 指向实际存在的测试配置，或增加专用 `wrangler.test.toml`

**Step 4: 增加生产发布闸门**

- PR 只执行 lint/unit/integration tests。
- 生产部署只允许 GitHub Environment 手工批准或手工 workflow dispatch。
- 部署前打印目标 Worker 名和 bindings 摘要，禁止模板配置覆盖生产 `cloud-mail`。
- 保存稳定 Worker version ID，写入回滚 runbook。

**Step 5: 运行验证**

```bash
cd mail-worker
pnpm test
pnpm exec wrangler deploy --dry-run --config wrangler.production.example.toml
```

Expected: 测试不触发部署；dry-run 显示所有必需 binding，缺 secret 时只报告名称，不泄漏值。

**Step 6: Commit**

```bash
git add .github mail-worker/package.json mail-worker/vitest.config.js mail-worker/wrangler.toml mail-worker/wrangler.production.example.toml docs/runbooks
git commit -m "chore(deploy): make Cloud Mail releases reproducible"
```

**Gate:** 在该任务完成前，不修改生产 Worker、D1 或 Email Routing。

---

## Task 2: 建立 Stalwart provisioning 数据模型和状态机

**Files:**

- Create: `mail-worker/src/entity/mail-domain.js`
- Create: `mail-worker/src/entity/mail-principal-link.js`
- Create: `mail-worker/src/entity/provisioning-job.js`
- Create: `mail-worker/src/service/account-provisioning-service.js`
- Create: `mail-worker/src/service/provisioning-job-service.js`
- Modify: `mail-worker/src/init/init.js`
- Modify: `mail-worker/src/entity/account.js`
- Create: `mail-worker/test/account-provisioning-service.spec.js`
- Create: `mail-worker/test/migrations/stalwart-provisioning.spec.js`
- Modify: `mail-worker/test/helpers/test-db.js`

**Step 1: 写失败的迁移测试**

覆盖：

- 新表 `mail_domain`、`mail_principal_link`、`provisioning_job` 存在。
- `account_id` 和 `stalwart_principal_id` 唯一。
- `idempotency_key` 唯一。
- 重复执行迁移幂等。
- 历史有效账号标记为 `UNMANAGED`，历史软删账号不自动 provision。
- 迁移遇到真实 SQL 错误必须失败，不能用通用 `catch` 吞掉。

**Step 2: 添加 schema**

最小字段：

```text
mail_domain(domain, stalwart_domain_id, desired_state, actual_state, last_error, timestamps)
mail_principal_link(account_id, stalwart_principal_id, desired_state, actual_state,
                    generation, credential_version, last_error, retry_at, timestamps)
provisioning_job(job_id, account_id, action, generation, idempotency_key,
                 status, attempts, next_attempt_at, last_error, timestamps)
```

状态：`UNMANAGED → PENDING → PROVISIONING → ACTIVE`，失败进入 `RETRY_WAIT`，超限进入 `FAILED_MANUAL`；另含 `SUSPEND_PENDING/SUSPENDED/RESUME_PENDING/DELETE_PENDING/DELETING/DELETED`。

**Step 3: 写失败的状态机测试**

覆盖幂等创建、指数退避、最大重试、generation 防止陈旧删除任务误删新 principal、删除后恢复创建新 generation。

**Step 4: 实现本地事务和 outbox**

每个邮箱变更必须先在同一个 D1 transaction/batch 中提交业务数据、principal desired state 和 job，再由异步消费者调用 Bridge。不得在 HTTP 请求中先调 Stalwart 后写 D1。

**Step 5: 验证**

```bash
cd mail-worker
pnpm vitest run test/migrations/stalwart-provisioning.spec.js test/account-provisioning-service.spec.js
```

**Step 6: Commit**

```bash
git add mail-worker/src/entity mail-worker/src/service/account-provisioning-service.js mail-worker/src/service/provisioning-job-service.js mail-worker/src/init/init.js mail-worker/test
git commit -m "feat(provisioning): add Stalwart account lifecycle state"
```

---

## Task 3: 实现 VPS Mail Bridge 基础服务

**Files:**

- Create: `mail-bridge/package.json`
- Create: `mail-bridge/src/config.js`
- Create: `mail-bridge/src/server.js`
- Create: `mail-bridge/src/security/hmac.js`
- Create: `mail-bridge/src/security/idempotency-store.js`
- Create: `mail-bridge/src/stalwart/principal-client.js`
- Create: `mail-bridge/src/stalwart/inbound-client.js`
- Create: `mail-bridge/src/stalwart/sent-client.js`
- Create: `mail-bridge/test/hmac.spec.js`
- Create: `mail-bridge/test/principal-client.spec.js`
- Create: `mail-bridge/test/inbound-idempotency.spec.js`
- Create: `mail-bridge/Dockerfile`
- Create: `deploy/stalwart/docker-compose.yml`
- Create: `deploy/stalwart/cloudflared/config.example.yml`

**Step 1: 写 HMAC 与防重放失败测试**

签名内容固定为：

```text
METHOD + "\n" + PATH + "\n" + TIMESTAMP + "\n" + NONCE + "\n" + SHA256(BODY)
```

拒绝：超过 5 分钟时间窗、重复 nonce、body hash 不一致、常量时间签名比较失败。日志只记录 request ID，不记录密钥、认证头或 MIME 正文。

**Step 2: 实现健康检查和最小接口**

- `GET /health/live`
- `GET /health/ready`
- `POST /v1/principals/ensure`
- `POST /v1/principals/:id/rotate-password`
- `POST /v1/principals/:id/suspend`
- `POST /v1/principals/:id/resume`
- `DELETE /v1/principals/:id`
- `POST /v1/inbound`
- `POST /v1/sent-append`

principal 操作通过 Stalwart v0.16.x 的管理/JMAP API 适配器实现；`ensure` 必须可用邮箱规范化名称查询后再创建，支持调用响应丢失后的 reconcile。

**Step 3: 实现一次性初始密码**

- 使用 CSPRNG 生成至少 20 字符密码。
- 仅在成功创建/轮换响应中返回一次。
- 不落数据库、不进入日志、不进入 tracing。
- Bridge 幂等重试不能再次返回旧明文；若 Worker 未收到响应，状态标记 `CREDENTIAL_UNKNOWN`，必须显式轮换生成新密码。

**Step 4: 实现入站投递与 Sent APPEND**

- `/v1/inbound` 使用原始 MIME 和 envelope，通过 Docker 私网向 `stalwart:25` 投递。
- 幂等键在投递前进入 `PROCESSING`，成功后进入 `DONE`；超时后通过目标邮箱/自定义头或投递账本 reconcile。
- `/v1/sent-append` 使用 ImapFlow 追加到 Sent，复用现有 Worker 调用契约并增加幂等键。

**Step 5: Docker 私网化**

- `mail-bridge` 与 `stalwart` 共享内部 network。
- `stalwart:25` 不映射宿主机端口。
- Bridge HTTP 只绑定 `127.0.0.1` 或 Docker network，由 `cloudflared` tunnel ingress 访问。
- 管理 token、HMAC key、IMAP 凭据只使用 Docker secrets/env 文件，文件权限 `0600`，不提交 Git。

**Step 6: 验证**

```bash
cd mail-bridge
pnpm install --frozen-lockfile
pnpm test
docker build -t cloud-mail-bridge:test .
docker compose -f ../deploy/stalwart/docker-compose.yml config
```

Expected: 重复调用同一 idempotency key 只投递一封；容器配置不暴露 25 和 Bridge HTTP 到公网。

**Step 7: Commit**

```bash
git add mail-bridge deploy/stalwart
git commit -m "feat(bridge): add secure Stalwart integration service"
```

---

## Task 4: 二进制安全保存入站原始 MIME

**Files:**

- Modify: `mail-worker/src/email/email.js`
- Modify: `mail-worker/src/entity/email.js`
- Modify: `mail-worker/src/init/init.js`
- Create: `mail-worker/src/service/raw-email-service.js`
- Create: `mail-worker/test/raw-email-service.spec.js`
- Create: `mail-worker/test/email/raw-mime.spec.js`

**Step 1: 写失败测试**

测试 MIME 包含：二进制附件、8bit 正文、非 UTF-8 charset、跨 stream chunk 的 UTF-8 字符、无 Message-ID、重复 Message-ID 但正文不同。断言 R2 中的 `.eml` 与输入逐字节一致。

**Step 2: 一次性读取原始字节**

将 `message.raw` 读入 `Uint8Array`；同一份 bytes 交给 PostalMime。删除逐 chunk 新建 `TextDecoder` 并字符串拼接的逻辑。

**Step 3: 在解析前生成稳定 source key**

```text
source_key = SHA-256(lowercase(canonicalAccountEmail) + NUL + rawMimeBytes)
raw_key = raw-mail/<yyyy>/<mm>/<source_key>.eml
```

不能只用 Message-ID 或 D1 自增 ID。`source_key` 建唯一索引。

**Step 4: 先写 R2，再完成 D1**

邮件记录增加 `raw_key`、`source_key`、`stalwart_sync_status`、`stalwart_sync_error`。R2 object metadata 记录 SHA-256 和 `content-type: message/rfc822`。`completeReceiveAll()` 不得把缺失 `raw_key` 的邮件自动标记为完整。

**Step 5: 验证**

```bash
cd mail-worker
pnpm vitest run test/raw-email-service.spec.js test/email/raw-mime.spec.js
```

**Step 6: Commit**

```bash
git add mail-worker/src/email/email.js mail-worker/src/entity/email.js mail-worker/src/init/init.js mail-worker/src/service/raw-email-service.js mail-worker/test
git commit -m "feat(email): preserve inbound raw MIME"
```

---

## Task 5: 用专用 Queue 将入站邮件可靠投递到 Stalwart

**Files:**

- Create: `mail-worker/src/service/inbound-sync-service.js`
- Create: `mail-worker/src/service/bridge-client.js`
- Modify: `mail-worker/src/email/email.js`
- Modify: `mail-worker/src/index.js`
- Modify: `mail-worker/wrangler.toml`
- Create: `mail-worker/test/inbound-sync-service.spec.js`
- Create: `mail-worker/test/queue-dispatch.spec.js`

**Step 1: 写失败测试**

覆盖：R2 完成后才 enqueue；Queue 消息只包含版本、accountId、recipient、rawKey、sourceKey、idempotencyKey；不包含 MIME；按 queue name 分派；单条 ack/retry；4xx 永久失败；429/5xx/timeout 重试；超限进入 DLQ。

**Step 2: 增加独立 Queue**

- Producer/consumer: `cloud-mail-stalwart-inbound`
- DLQ: `cloud-mail-stalwart-inbound-dlq`
- 不复用现有 Cloudflare Email Sending event queue。

**Step 3: 在正确时点 enqueue**

在 D1、附件、raw MIME 全部成功并完成 `completeReceive()` 之后，AI/TG/forward 等副作用之前 enqueue。无 account、软删账号、禁用用户、非 `ACTIVE` principal 不投递，并留下明确状态。

**Step 4: 实现 Bridge client**

- 从 R2 读取原始 MIME。
- 以 binary body 调用 `/v1/inbound`。
- 发送 envelope sender、规范化 account recipient、source key、时间戳、nonce 和 HMAC。
- 使用 AbortSignal timeout。
- 绝不在日志打印 MIME、认证头或完整个人邮件地址。

**Step 5: 验证**

```bash
cd mail-worker
pnpm vitest run test/inbound-sync-service.spec.js test/queue-dispatch.spec.js
```

手工集成验证一封 20+ MiB 附件邮件和一次故意重复的 Queue 消息。

**Step 6: Commit**

```bash
git add mail-worker/src/service/inbound-sync-service.js mail-worker/src/service/bridge-client.js mail-worker/src/email/email.js mail-worker/src/index.js mail-worker/wrangler.toml mail-worker/test
git commit -m "feat(email): sync inbound mail to Stalwart reliably"
```

---

## Task 6: 收口所有邮箱创建、禁用、恢复和删除入口

**Files:**

- Modify: `mail-worker/src/service/account-service.js`
- Modify: `mail-worker/src/service/user-service.js`
- Modify: `mail-worker/src/service/login-service.js`
- Modify: `mail-worker/src/service/public-service.js`
- Modify: `mail-worker/src/api/account-api.js`
- Modify: `mail-worker/src/api/user-api.js`
- Modify: `mail-worker/src/security/security.js`
- Modify: `mail-worker/src/index.js`
- Create: `mail-worker/test/account-lifecycle.spec.js`
- Create: `mail-worker/test/security/account-permissions.spec.js`

**Step 1: 写失败的生命周期测试**

管理员新增用户、用户新增附属邮箱、自助注册、公共批量导入都必须创建 provisioning job。普通删除、管理员删除单邮箱、删除用户、禁用、恢复必须产生对应 job。D1 成功但 Bridge 失败可重试，Bridge 成功但响应丢失可 reconcile。

**Step 2: 修复前置权限和数据问题**

- `roleService.selectById()` 增加缺失的 `await`。
- 密码长度判断改为 `password.length < 6`。
- `/user/restore` 纳入明确 permission。
- `/user/deleteAccount` 验证 account 所属用户和主邮箱约束。
- `publicService.addUser` 改为参数绑定并调用统一业务服务。
- 禁用/永久删除用户后清除对应 KV 会话。

**Step 3: 所有入口调用统一 provisioning service**

禁止直接散落 `INSERT account`。创建响应返回 `account + provisioning`；异步时返回 `202 PENDING`。删除先进入 `DELETE_PENDING`，principal 完成销毁后才做不可逆本地清理。

**Step 4: 增加 provisioning Queue consumer**

独立 Queue `cloud-mail-stalwart-provisioning` 和 DLQ。任务执行时检查 generation 和 desired state，调用 Bridge 后更新 actual state。

**Step 5: 验证**

```bash
cd mail-worker
pnpm vitest run test/account-lifecycle.spec.js test/security/account-permissions.spec.js
```

**Step 6: Commit**

```bash
git add mail-worker/src/service mail-worker/src/api mail-worker/src/security mail-worker/src/index.js mail-worker/test
git commit -m "feat(accounts): provision one Stalwart principal per mailbox"
```

---

## Task 7: 增加一次性密码与邮件客户端设置 UX

**Files:**

- Modify: `mail-vue/src/layout/account/index.vue`
- Modify: `mail-vue/src/views/user/index.vue`
- Modify: `mail-vue/src/request/account.js`
- Modify: `mail-vue/src/i18n/zh.js`
- Modify: `mail-vue/src/i18n/en.js`
- Modify: `mail-worker/src/api/account-api.js`
- Modify: `mail-worker/src/service/account-provisioning-service.js`
- Modify: `mail-worker/src/security/security.js`
- Create: `mail-vue/src/components/MailClientSetupDialog.vue`
- Create: `mail-worker/test/mail-access-api.spec.js`

**Step 1: 写 API 失败测试**

- `GET /account/:id/mail-access` 只返回状态和连接参数，不返回历史密码。
- `POST /account/:id/rotate-mail-password` 仅邮箱所有者可用；管理员只可查看状态，不能获取或轮换用户密码。
- 响应中的新密码只出现一次，后续 GET 不可恢复。
- 非所有者 403；错误和日志脱敏。

**Step 2: 实现 UI**

邮箱卡片显示：`配置中/可用/重试中/失败/已禁用`。创建或轮换成功后弹出一次性对话框：

```text
用户名: user@charcoalgo.com
IMAP: mailbox.inwindoverseas.com / 993 / SSL-TLS
SMTP: mailbox.inwindoverseas.com / 465 / SSL-TLS
密码: 仅本次可见
```

关闭前要求用户勾选“已保存”；不提供再次查看，只提供重新生成。管理员创建用户后只交付 Cloud Mail 登录信息；最终用户登录后自行生成一次性客户端密码。管理员不生成、不查看用户的邮箱协议密码，避免引入可被管理员截获的 bearer setup link。

**Step 3: 预留 App Password 入口**

显示“高级：按设备管理应用密码”链接到 Stalwart Account Manager。该阶段不在 Cloud Mail 中代用户创建 App Password。

**Step 4: 验证**

```bash
cd mail-worker && pnpm vitest run test/mail-access-api.spec.js
cd ../mail-vue && pnpm build
```

手工验证浏览器刷新、返回、持久化存储和前端日志均无法找回已关闭的明文密码。开发者工具在请求发生时可能捕获该次明文响应，这是浏览器传输链路的固有限制。

**Step 5: Commit**

```bash
git add mail-vue mail-worker/src/api/account-api.js mail-worker/src/service/account-provisioning-service.js mail-worker/src/security/security.js mail-worker/test/mail-access-api.spec.js
git commit -m "feat(ui): add one-time mailbox client credentials"
```

---

## Task 8: 打通完整出站与 Sent 归档

**Files:**

- Create: `mail-worker/src/api/raw-send-api.js`
- Create: `mail-worker/src/service/raw-send-service.js`
- Modify: `mail-worker/src/api/external-api.js`
- Modify: `mail-worker/src/service/cf-email-service.js`
- Modify: `mail-worker/src/index.js`
- Create: `mail-worker/test/raw-send-api.spec.js`
- Create: `mail-worker/test/sent-sync.spec.js`
- Create: `mail-bridge/src/smtp/outbound-server.js`
- Create: `mail-bridge/test/outbound-server.spec.js`
- Modify: `deploy/stalwart/docker-compose.yml`
- Create: `docs/runbooks/outbound-routing.md`

**Step 1: 写端到端失败测试**

覆盖两条路径：

```text
OKKI → Stalwart → Bridge SMTP → Cloud Mail raw-send → CF Email Sending + Cloud Mail archive
Cloud Mail Web → CF Email Sending + Cloud Mail archive → Bridge sent-append → Stalwart Sent
```

断言每条路径只生成一份 Sent；`skipSentSync` 阻止回环；附件和自定义头不丢失；重试不重复发送。

**Step 2: 增加最小权限 raw-send 接口**

新增独立于通用 `/external/send` 的 `/external/send-raw`：接收原始 MIME、认证后的 envelope 和 idempotency key。只允许 Bridge HMAC 身份调用，不复用拥有查询/删除权限的通用 API key。

**Step 3: Bridge 增加内部 SMTP listener**

Stalwart 只把 `charcoalgo.com` 已认证用户的出站路由到 Bridge 内部 SMTP。Bridge 保留 raw MIME，调用 `send-raw`；Worker 使用 Cloudflare Email Sending 发出并归档，传 `skipSentSync: true`。

**Step 4: 强化已有 Sent 同步**

为 `_syncToStalwartSent` 增加 timeout、HMAC、idempotency、重试/DLQ。补齐 Resend provider 路径和多收件人 Cloudflare Message-ID 处理。

**Step 5: 配置快速回滚**

保留 Stalwart 直接 Cloudflare SMTP relay 配置作为 disabled fallback。Bridge 故障时可切回直连发送；此时邮件仍能发出，但 Cloud Mail 暂时不归档 OKKI 出站，需在事件恢复后 reconcile。

**Step 6: 验证**

```bash
cd mail-worker
pnpm vitest run test/raw-send-api.spec.js test/sent-sync.spec.js
cd ../mail-bridge
pnpm test
```

用 canary 账号分别从 OKKI 和 Cloud Mail Web 发送至 Gmail/Outlook 测试地址，核验 SPF/DKIM/DMARC、Cloudflare delivery event、Cloud Mail Sent 和 Stalwart Sent。

**Step 7: Commit**

```bash
git add mail-worker mail-bridge deploy/stalwart docs/runbooks/outbound-routing.md
git commit -m "feat(mail): unify outbound delivery and Sent archives"
```

---

## Task 9: 迁移 `charcoalgo.com` 现有邮箱

**Files:**

- Create: `mail-worker/src/api/provisioning-admin-api.js`
- Create: `mail-worker/src/service/provisioning-reconcile-service.js`
- Modify: `mail-worker/src/security/security.js`
- Modify: `mail-worker/src/index.js`
- Create: `mail-worker/test/provisioning-reconcile.spec.js`
- Create: `scripts/reconcile-charcoalgo.mjs`
- Create: `docs/runbooks/charcoalgo-migration.md`

**Step 1: 写失败测试**

扫描 domain 的所有有效 account，生成 dry-run 差异：`missing/active/orphan/conflict/deleted`。重复执行不重复创建；大小写邮箱归一；软删邮箱跳过；同一 Cloud Mail 用户的多个 account 各自创建 principal。

**Step 2: 实现只读 dry-run 和显式 apply**

```bash
node scripts/reconcile-charcoalgo.mjs --domain charcoalgo.com --dry-run
node scripts/reconcile-charcoalgo.mjs --domain charcoalgo.com --apply --batch-size 1
```

脚本不得输出密码。现网已观察到至少 `ellie@charcoalgo.com`、`xm@charcoalgo.com`、`kent@charcoalgo.com`、`hi@charcoalgo.com`，但迁移必须以执行时 D1 查询结果为准，不能硬编码这四个地址。

**Step 3: 单邮箱 canary**

先创建 `stalwart-canary@charcoalgo.com`：

- Cloudflare Email Routing 使用精确地址规则指向 canary Worker/version。
- 验证入站、重复入站、大附件、OKKI 登录、OKKI 发信、Web 发信、禁用/恢复、密码轮换。
- 连续观察至少 24 小时，要求丢信 0、重复 0、DLQ 0、无法解释的 4xx/5xx 0。

**Step 4: 分批迁移现有账号**

每批 1 个账号。每个账号成功后再开始下一个；生成的一次性密码通过 setup link 交给邮箱所有者。迁移 principal 不改变 Cloudflare MX 或已有 Webmail 收件。

**Step 5: Commit**

```bash
git add mail-worker/src/api/provisioning-admin-api.js mail-worker/src/service/provisioning-reconcile-service.js mail-worker/src/security/security.js mail-worker/src/index.js mail-worker/test/provisioning-reconcile.spec.js scripts/reconcile-charcoalgo.mjs docs/runbooks/charcoalgo-migration.md
git commit -m "feat(migration): reconcile CharcoalGo mailboxes with Stalwart"
```

---

## Task 10: 生产发布、观测和安全收尾

**Files:**

- Create: `docs/runbooks/observability.md`
- Modify: `docs/runbooks/rollback.md`
- Modify: `docs/runbooks/charcoalgo-migration.md`

**Step 1: 备份与恢复演练**

- 导出 D1。
- 记录 R2 bucket versioning/lifecycle 状态。
- 备份 Stalwart data/config，执行一次隔离恢复验证。
- 记录 Cloudflare stable Worker version ID 和 Stalwart stable Compose/image digest。

**Step 2: 部署 Bridge 和 Tunnel**

创建 `bridge-mail.inwindoverseas.com` Tunnel hostname，仅代理 Bridge HTTPS API。配置独立 HMAC key；健康检查通过后才配置 Worker secret。不要新开放公网端口。

**Step 3: 部署 canary Worker/version**

只增加 canary 精确地址路由；不要改 catch-all、MX 或 `mail.inwindoverseas.com` production route。

**Step 4: 监控指标**

- 入站：received、raw stored、queued、bridge delivered、duplicate suppressed、DLQ。
- provisioning：pending age、retry count、failed manual、orphan principal。
- 出站：accepted、CF delivered/deferred/bounced、Cloud Mail archived、Sent appended。
- VPS：磁盘、内存、容器重启、TLS 到期、IMAP/SMTP auth failure。
- 告警不得包含正文、附件、明文密码或完整认证信息。

**Step 5: 分阶段放量**

顺序：canary → 1 个内部账号 → 全部 `charcoalgo.com` → 新账号自动 provision。每阶段达到完成标准后才进入下一阶段。

**Step 6: 回滚演练**

- Email Routing 精确规则切回 stable Worker/version。
- Stalwart 出站切回 Cloudflare direct relay。
- 暂停 provisioning/inbound queue consumer，但保留 Queue 和 R2 raw MIME 供恢复后重放。
- 不删除 D1 新表、不删除 R2 raw 对象、不销毁已创建 principal。

**Step 7: 凭据安全收尾**

- 撤销此前在配置过程中暴露或临时使用的 Cloudflare token。
- 创建最小权限、按用途拆分的新 token/secret。
- 将 VPS root 密码登录改为 SSH key；验证新会话成功后禁用 root 密码登录。
- 轮换 Stalwart 管理密码、Bridge HMAC key 和临时测试邮箱密码。

这些是生产网络请求、系统配置和凭据变更；执行时必须逐项再次取得明确确认。

**Step 8: 最终验收**

```text
[ ] Cloudflare MX 未变化
[ ] mail.inwindoverseas.com Webmail 正常
[ ] mailbox.inwindoverseas.com 993/465 正常
[ ] 每个 active account 恰好一个 active principal
[ ] 入站 Cloud Mail + Inbox 各一份
[ ] 两条出站路径均成功且 Sent 不重复
[ ] 密码只显示一次且可轮换
[ ] 禁用/恢复/删除同步正确
[ ] Queue/DLQ/reconcile/rollback 已演练
[ ] 临时 token 和密码已轮换
```

**Step 9: Commit**

```bash
git add docs/runbooks
git commit -m "docs(ops): add CharcoalGo rollout and rollback runbooks"
```

---

## 实施顺序与停止点

```text
发布基线
  → 数据模型/状态机
  → Mail Bridge
  → 原始 MIME + 入站 Queue
  → 账户生命周期 + 密码 UX
  → 完整出站
  → canary 24h
  → 现有账号逐个迁移
  → 安全收尾
```

前三个强制停止点：

1. Task 1 未完成：不触碰生产。
2. Bridge 与 Worker 集成测试未通过：不创建 Cloudflare canary 路由。
3. canary 未连续稳定 24 小时：不迁移现有 `charcoalgo.com` 账号。

## 非目标

- 本期不把 `mail.inwindoverseas.com` 从 Worker 迁移到 VPS。
- 本期不把 MX 从 Cloudflare 改到 Stalwart。
- 本期不做 Cloud Mail 与 Stalwart 邮件状态的双向实时同步；Cloud Mail 是归档，IMAP 客户端状态以 Stalwart 为准。
- 本期不在 Cloud Mail 中复刻 Stalwart 完整 App Password 管理界面。
- 本期不自动迁移软删除账号、不自动给管理员暴露用户最终密码。

## 关键参考

- Cloudflare Email Workers 的 `message.raw` 是原始 MIME `ReadableStream`，单封最大 25 MiB：<https://developers.cloudflare.com/email-routing/email-workers/runtime-api/>
- Cloudflare Queues 单消息限制要求 Queue 只传 R2 key，而不是整封 MIME：<https://developers.cloudflare.com/queues/platform/limits/>
- Stalwart App Password 由用户自助创建，管理员只能查看/撤销：<https://stalw.art/docs/auth/authentication/app-password/>
- Stalwart JMAP HTTP endpoint：<https://stalw.art/docs/http/jmap/>

Plan complete and saved to `docs/plans/2026-09-03-charcoalgo-stalwart-integration.md`. Two execution options:

1. **Subagent-Driven (this session)** - dispatch a fresh subagent per task, review between tasks, fast iteration
2. **Parallel Session (separate)** - open a new session with executing-plans, batch execution with checkpoints

Which approach?
