# Cloud Mail Plus - Webmail 与 Stalwart 协同邮箱

Vue + Cloudflare Workers + D1 + R2 + Queues + Node.js + Stalwart

<directory>
mail-worker/ - Webmail API、邮件存储和同步队列；外部 AI 令牌与受限邮箱 REST/MCP API。
mail-vue/ - 邮箱界面、客户端密码入口与管理员的外部 AI 令牌页面。
mail-bridge/ - SMTP 投递、IMAP 核验与账号配置。
deploy/ - 容器示例与部署基线。
docs/ - 实施计划、生产运行手册与外部 AI 邮箱接入契约。
</directory>

<config>
mail-worker/wrangler.production.toml - cloud-mail 生产绑定。
mail-bridge/Dockerfile - Bridge 镜像构建。
</config>

同步标记由原始 MIME 和目标邮箱派生。
重复确认必须核验同邮箱内的内容摘要。
正文或附件不一致时，保留异常状态。
生产修复保留旧镜像；不得清空邮件队列。
外部 AI 令牌只访问绑定的具体邮箱；保存草稿不发送，发送必须持有 mail:send。
