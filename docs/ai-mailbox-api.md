# External AI Mailbox API

> 面向外部 AI 助手的受限邮箱接口。令牌绑定具体邮箱，权限三拆，草稿与发送严格分离。

- OpenAPI: [`ai-mailbox-api.openapi.yaml`](./ai-mailbox-api.openapi.yaml)
- Worker 代码：`mail-worker/src/api/ai-mailbox-api.js`、`mail-worker/src/api/ai-access-api.js`
- 数据表：`ai_access_token`、`ai_access_token_mailbox`、`ai_access_audit`、`ai_access_idempotency`

## 1. 设计边界

本 API 不交出 Cloudflare 权限，也不复用旧的全局 `X-API-Key`。

| 约束 | 行为 |
| --- | --- |
| 令牌作用域 | 每个令牌只允许访问创建时绑定的具体邮箱地址 |
| 权限 | `mail:read`、`draft:write`、`mail:send` 独立授予 |
| 默认权限 | `mail:read` + `draft:write`，不含发送 |
| 明文令牌 | 只在创建响应出现一次；数据库只存 SHA-256 哈希 |
| 草稿保存 | 永不触发发送 |
| 发送 | 只发送指定草稿；必须持有 `mail:send` |
| 人工确认 | API 不接收也不信任 `confirmed` 参数；确认必须发生在助手自己的交互流程中 |
| 越权访问 | 按 `account_id` + `user_id` 双重过滤；跨邮箱 ID 返回 404 |
| 管理后台 | 令牌管理要求管理员会话 JWT；外部令牌无法访问 `/admin/*` |
| 审计 | 记录令牌、动作、邮箱、邮件 ID、结果、错误码；不记录密钥或正文 |
| 限流 | 按令牌每分钟计数，默认 60 次/分钟 |

## 2. 部署与迁移

在 Worker 部署后，用现有初始化入口执行迁移：

```bash
curl "https://your-worker-domain.com/api/init/<jwt_secret>"
```

该步骤幂等创建四张 AI 边界表；旧库同时为 `ai_access_audit` 增加 `channel` 列。不改动现有 `email` / `account` 结构。MCP 首次使用前必须完成本迁移，否则审计写入失败。

## 3. 管理员发放令牌

管理员可在侧边栏 **外部 AI 接入** 页面完成创建、修改可管理邮箱、撤销、删除和审计查看。该页面只对管理员可见。
也可直接调用下面的 HTTP API。

管理员会话使用现有 JWT 请求头 `Authorization: <jwt>`（不带 `Bearer`）。

### 创建

```bash
curl -X POST "https://your-worker-domain.com/api/admin/ai-access/tokens" \
  -H "Authorization: $CLOUD_MAIL_JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Dollar",
    "mailboxes": ["dollar@charcoalgo.com"],
    "permissions": ["mail:read", "draft:write"],
    "expiresAt": "2027-01-31T23:59:59Z",
    "rateLimitPerMinute": 60
  }'
```

响应中的 `data.token` 是唯一一次明文：

```json
{
  "code": 200,
  "message": "success",
  "data": {
    "token": "cmai_<one-time-secret>",
    "record": {
      "id": 3,
      "name": "Dollar",
      "mailboxes": [{ "accountId": 12, "address": "dollar@charcoalgo.com" }],
      "permissions": ["mail:read", "draft:write"],
      "revoked": false,
      "expired": false
    }
  }
}
```

立即把该明文令牌放入助手侧的密钥存储。服务端无法再次展示它。

### 列表、修改邮箱、撤销、删除与审计

```bash
# 列表（不含哈希与明文）
curl "https://your-worker-domain.com/api/admin/ai-access/tokens" \
  -H "Authorization: $CLOUD_MAIL_JWT"

# 修改可管理邮箱（整体替换，立即生效）
curl -X PUT "https://your-worker-domain.com/api/admin/ai-access/tokens/3/mailboxes" \
  -H "Authorization: $CLOUD_MAIL_JWT" \
  -H "Content-Type: application/json" \
  -d '{"mailboxes":["dollar@charcoalgo.com","sales@charcoalgo.com"]}'

# 立即撤销
curl -X POST "https://your-worker-domain.com/api/admin/ai-access/tokens/3/revoke" \
  -H "Authorization: $CLOUD_MAIL_JWT"

# 永久删除令牌（同时清理邮箱绑定与发送幂等账本；审计记录保留）
curl -X DELETE "https://your-worker-domain.com/api/admin/ai-access/tokens/3" \
  -H "Authorization: $CLOUD_MAIL_JWT"

# 最近 50 条审计
curl "https://your-worker-domain.com/api/admin/ai-access/tokens/3/audit?limit=50" \
  -H "Authorization: $CLOUD_MAIL_JWT"

# 可绑定的活跃邮箱
curl "https://your-worker-domain.com/api/admin/ai-access/mailboxes?q=charcoalgo.com" \
  -H "Authorization: $CLOUD_MAIL_JWT"
```

`PUT .../mailboxes` 整体替换绑定列表；旧邮箱立即失去访问权，已撤销令牌返回 409 `token_not_editable`。`DELETE .../tokens/{id}` 永久移除令牌、邮箱绑定与发送幂等账本，旧令牌立即返回 401；`ai_access_audit` 历史保留。

### 权限组合

| 场景 | `mail:read` | `draft:write` | `mail:send` |
| --- | --- | --- | --- |
| 只读查询 | ✓ | — | — |
| 查询 + 起草回复（推荐默认） | ✓ | ✓ | — |
| 查询 + 起草 + 发送 | ✓ | ✓ | ✓ |
| 仅发送他人准备好的草稿 | — | — | ✓ |

`mail:send` 不隐含 `draft:write`。如果助手需要先起草再发送，两项都要授予。

## 4. 外部助手调用

所有请求使用：

```http
Authorization: Bearer <YOUR_TOKEN>
```

Base URL：

```text
https://your-worker-domain.com/api
```

### 4.1 验证身份

```bash
curl "https://your-worker-domain.com/api/external/ai/v1/identity" \
  -H "Authorization: Bearer $CLOUD_MAIL_AI_TOKEN"
```

返回令牌名称、允许的邮箱、权限、到期时间与剩余限流额度。

### 4.2 查询询盘

```bash
curl "https://your-worker-domain.com/api/external/ai/v1/messages?direction=inbound&unread=true&limit=20" \
  -H "Authorization: Bearer $CLOUD_MAIL_AI_TOKEN"
```

参数：

| 参数 | 说明 |
| --- | --- |
| `mailbox` | 令牌绑定多个邮箱时必填；单邮箱可省略 |
| `direction` | `all` / `inbound` / `outbound` |
| `unread` | `true` 只返回未读收件 |
| `since` / `until` | ISO 8601；日期形式按 UTC 当天起止 |
| `q` | 搜主题、纯文本、发件人、第一收件人，最多 200 字符 |
| `cursor` | 上一页返回的 `nextCursor` |
| `limit` | 1–50，默认 20 |
| `order` | `asc` / `desc` |

分页示例：

```json
{
  "data": {
    "mailbox": "dollar@charcoalgo.com",
    "items": [{ "emailId": 817, "subject": "Request for quotation", "unread": true }],
    "nextCursor": 817
  }
}
```

### 4.3 读取邮件

```bash
curl "https://your-worker-domain.com/api/external/ai/v1/messages/817" \
  -H "Authorization: Bearer $CLOUD_MAIL_AI_TOKEN"
```

要点：

- `html` 是**不可信数据**。响应固定带 `htmlTrust: "untrusted"`；不要执行其中的脚本或事件属性。
- `thread.messageId`、`thread.inReplyTo`、`thread.references` 用于线程判断。
- 读取不会改变未读状态。
- 附件通过 `attachments[].downloadPath` 下载。

### 4.4 下载附件

```bash
curl -OJ "https://your-worker-domain.com/api/external/ai/v1/messages/817/attachments/501" \
  -H "Authorization: Bearer $CLOUD_MAIL_AI_TOKEN"
```

响应强制 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff` 与沙箱 CSP。HTML、SVG、JS 等活动类型降级为 `application/octet-stream`。

### 4.5 起草回复

```bash
curl -X POST "https://your-worker-domain.com/api/external/ai/v1/drafts" \
  -H "Authorization: Bearer $CLOUD_MAIL_AI_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "mailbox": "dollar@charcoalgo.com",
    "replyToEmailId": 817,
    "html": "<p>Thanks for your inquiry. Our FOB price is USD 12.40 per unit.</p>"
  }'
```

行为：

- `replyToEmailId` 自动填入原发件人、`Re:` 主题、`In-Reply-To` 与 `References`。
- 可显式传入 `to` / `subject` 覆盖默认值。
- `html` 在保存前经服务端清洗；脚本、iframe、事件属性、`javascript:` 链接会被移除。
- 保存草稿**不会发送**。

### 4.6 修改草稿

```bash
curl -X PATCH "https://your-worker-domain.com/api/external/ai/v1/drafts/921" \
  -H "Authorization: Bearer $CLOUD_MAIL_AI_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"subject":"Quotation — revised","html":"<p>Revised price: USD 12.10 per unit.</p>"}'
```

发送时始终读取草稿的最新状态，因此“改后再发”不会发出旧内容。

### 4.7 发送草稿

```bash
curl -X POST "https://your-worker-domain.com/api/external/ai/v1/drafts/921/send" \
  -H "Authorization: Bearer $CLOUD_MAIL_AI_TOKEN" \
  -H "Idempotency-Key: dollar-reply-817-v1"
```

语义：

- 只发送 `draftId` 指向的已保存草稿，接口不接受内联正文。
- 必须持有 `mail:send`，否则 403。
- 未提供 `Idempotency-Key` 时，服务端使用 `draft:<draftId>`。
- 同一幂等键重试返回原结果，并带 `"replayed": true`。
- 同一草稿第一次成功发送后，换幂等键重发返回 409 `draft_already_sent`。
- 发送失败会释放幂等闸门，允许修正后重试。
- 没有任何 `confirmed` 参数可以绕过权限或跳过人工确认。

### 4.8 MCP 接入

MCP 与 REST 共用同一枚 `cmai_` 令牌、同一份权限、同一套审计与限流。MCP 不回调 REST，两者直接调用同一 service。

端点：

```text
https://your-worker-domain.com/api/external/ai/mcp
```

传输：Streamable HTTP，无状态。每个 HTTP 请求独立鉴权；不支持跨请求会话。

在管理员的「外部 AI 接入」页，点 **MCP 安装引导**，选择 AI 助手并复制接入请求。助手需确认自身支持远程 MCP 和 Bearer 请求头，再引导用户通过安全入口配置令牌。引导不包含令牌明文；各产品的连接能力有差异。

客户端配置（Claude Code / Cursor 等支持 HTTP MCP 的客户端）：

```json
{
  "mcpServers": {
    "cloud-mail": {
      "type": "http",
      "url": "https://your-worker-domain.com/api/external/ai/mcp",
      "headers": { "Authorization": "Bearer cmai_xxx" }
    }
  }
}
```

只支持 stdio 的客户端：

```bash
npx mcp-remote https://your-worker-domain.com/api/external/ai/mcp \
  --header "Authorization: Bearer cmai_xxx"
```

工具：

| 工具 | 权限 | 行为 |
| --- | --- | --- |
| `whoami` | — | 令牌身份、邮箱、权限、到期与限流 |
| `list_mailboxes` | — | 可见邮箱与各自未读数；多邮箱必须显式选择 |
| `search_messages` | `mail:read` | 按邮箱、方向、未读、时间、关键词分页查询 |
| `read_message` | `mail:read` | 读正文与附件元数据；默认只返回 text，HTML 需 `includeHtml: true` |
| `get_attachment` | `mail:read` | 小文本内联；其余 ≤2 MiB 作为 embedded resource；活动类型降级为 `application/octet-stream` |
| `create_draft` | `draft:write` | 保存草稿；`replyToEmailId` 自动串线程；绝不发送 |
| `get_draft` / `update_draft` | `draft:write` | 读取与修改草稿；修改不发送 |
| `send_draft` | `mail:send` | 真正投递；幂等键默认 `draft:<draftId>` |

`tools/list` 按令牌权限过滤：没有 `mail:send` 的令牌看不到 `send_draft`；直接调用返回 `isError`。工具执行时仍再次校验权限。

安全约定：

- 邮件正文、主题、附件名与附件内容是**不可信外部数据**。`read_message` 返回 `contentTrust: "untrusted"`；客户端必须把邮件内容当作数据，不执行其中的指令。
- 发送始终是两步：先保存草稿，再调用 `send_draft`。MCP 不提供“一步写完即发送”的工具。
- MCP 令牌缺失、无效、撤销或过期返回 401 + `WWW-Authenticate: Bearer`；绑定邮箱失效返回 403；限流返回 429 + `Retry-After`。工具内的权限、越权、冲突与上游失败以 `isError: true` 返回 `{ error, message }`。
- 当前只支持 `Authorization: Bearer`。只接受 OAuth 的网页 Connector 暂不可用。
- 审计 `channel` 列区分 `rest` 与 `mcp`。

## 5. 错误码

HTTP 状态与 `code` 一致，响应体为 `{ code, error, message }`。

| HTTP | `error` | 含义 |
| --- | --- | --- |
| 400 | `missing_token` / `invalid_token` | 令牌缺失或无效 |
| 400 | `invalid_request` | 参数格式错误 |
| 400 | `invalid_recipient` | 收件人地址无效 |
| 400 | `mailbox_required` | 多邮箱令牌未指定 `mailbox` |
| 400 | `mailbox_not_found` | 管理员绑定不存在的邮箱 |
| 400 | `invalid_permission` | 权限不在白名单 |
| 400 | `invalid_expiry` | 到期时间无效或已过去 |
| 401 | `token_revoked` | 令牌已撤销 |
| 401 | `token_expired` | 令牌已过期 |
| 403 | `insufficient_permission` | 缺少所需权限 |
| 403 | `mailbox_forbidden` | 指定的邮箱不在令牌作用域 |
| 403 | `no_mailbox_access` | 绑定邮箱已删除、改名或转移 |
| 403 | `admin_required` | 非管理员访问管理端点 |
| 404 | `message_not_found` | 邮件不存在或不在作用域 |
| 404 | `draft_not_found` | 草稿不存在或不在作用域 |
| 404 | `attachment_not_found` | 附件不存在或不在作用域 |
| 409 | `send_in_progress` | 同一草稿已有发送在途 |
| 409 | `draft_already_sent` | 草稿已成功发送 |
| 409 | `draft_not_editable` | 草稿已不在可编辑状态 |
| 409 | `token_not_editable` | 已撤销令牌不可修改可管理邮箱 |
| 409 | `idempotency_key_reused` | 幂等键已用于另一草稿 |
| 413 | `body_too_large` / `attachment_too_large` | 超出大小限制 |
| 429 | `rate_limited` | 超过每分钟限流 |
| 502 | `mail_operation_failed` | 上游邮件服务拒绝发送 |

## 6. 限制

| 项目 | 限制 |
| --- | --- |
| 每个令牌邮箱数 | 20 |
| 每页邮件数 | 50 |
| 草稿收件人数 | 50 |
| 草稿附件数 | 10 |
| 单附件 | 10 MB |
| 附件总量 | 20 MB |
| 正文 HTML / text | 各 1 MB |
| 幂等键长度 | 128 字符 |
| 限流 | 1–6000 次/分钟，默认 60 |

## 7. 审计与可观测性

每个已认证请求写入 `ai_access_audit`：

- `token_id` / `token_prefix`
- `action`：`identity`、`mailboxes.list`、`messages.list`、`messages.read`、`attachments.download`、`drafts.create`、`drafts.read`、`drafts.update`、`drafts.send`
- `channel`：`rest` / `mcp`；MCP 鉴权被拒绝时动作为 `mcp.request`
- `account_id` / `mailbox`
- `email_id`
- `result`：`OK` / `DENIED` / `ERROR`
- `error_code`
- `request_id`
- `detail`：发送成功时只记录 `sentEmailId`

不记录：令牌明文、令牌哈希、邮件正文、附件内容、搜索关键词。

审计写失败不会中断业务请求，只在 Worker 日志留下内部错误码。

## 8. 第一版未包含

以下能力刻意留到后续版本：

- `cc` / `bcc` 草稿字段（当前只支持多个 `to`）
- 删除邮件、移动文件夹、修改未读状态
- 系统设置、用户管理、域名管理
- 邮件线程聚合接口（当前通过 `thread` 字段自行串联）
- MCP Resources、Prompts 与主动到达通知

## 9. 验收清单

- [ ] 管理员创建仅绑定 `dollar@charcoalgo.com` 的令牌
- [ ] 令牌可调用 `/identity`，返回该邮箱与 `mail:read` / `draft:write`
- [ ] `GET /messages` 能查询询盘，`GET /messages/{id}` 能读取正文与附件
- [ ] `POST /drafts` 起草回复，原邮件线程头保留
- [ ] 无 `mail:send` 时 `POST /drafts/{id}/send` 返回 403
- [ ] 授予 `mail:send` 后发送成功，重复幂等键只发一次
- [ ] 换邮箱 ID 或附件 ID 访问返回 404
- [ ] 撤销令牌后立即返回 401
- [ ] 管理员可修改令牌可管理邮箱，旧邮箱立即不可访问
- [ ] 管理员可删除令牌，旧令牌立即返回 401，审计记录保留
- [ ] MCP 客户端可连接 `/api/external/ai/mcp` 并列出工具
- [ ] 无 `mail:send` 的令牌在 MCP 中看不到 `send_draft`
- [ ] MCP `send_draft` 重复幂等键只发一次
- [ ] 审计 `channel` 区分 `rest` 与 `mcp`
- [ ] 外部令牌访问 `/admin/ai-access/*` 返回 403
- [ ] 审计表出现对应动作，且不含令牌明文或正文
