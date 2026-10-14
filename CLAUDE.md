# Cloud Mail Plus - Webmail 与 Stalwart 协同邮箱

Vue + Cloudflare Workers + D1 + R2 + Queues + Node.js + Stalwart

<directory>
mail-worker/ - Webmail API、邮件存储和同步队列。
mail-vue/ - 邮箱界面与客户端密码入口。
mail-bridge/ - SMTP 投递、IMAP 核验与账号配置。
deploy/ - 容器示例与部署基线。
docs/ - 实施计划与生产运行手册。
</directory>

<config>
mail-worker/wrangler.production.toml - cloud-mail 生产绑定。
mail-bridge/Dockerfile - Bridge 镜像构建。
</config>

同步标记由原始 MIME 和目标邮箱派生。
重复确认必须核验同邮箱内的内容摘要。
正文或附件不一致时，保留异常状态。
生产修复保留旧镜像；不得清空邮件队列。
