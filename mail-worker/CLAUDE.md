# mail-worker/
> L2 | 父级: ../CLAUDE.md

成员清单
src/service/account-service.js: 用户邮箱查询、按地址和域名搜索、排序游标、置顶切换与邮箱配置。
src/service/inbox-category.js: 根据回复标识、主题和发件人生成收件分类条件。
test/account-list.spec.js: 验证置顶切换、排序、搜索、跨页游标和用户隔离。
test/email-service-list.spec.js: 验证批量已读、邮箱星标、分类、计数、分页、轮询和草稿隔离。
test/inbox-category.spec.js: 验证平台通知、询盘、回复与推广的分类优先级。
src/api/email-api.js: 用户邮件路由，按登录用户读取会话目录和正文。
src/service/email-thread-service.js: 按邮箱和邮件引用查询往来邮件，按需返回纯文本。
src/service/email-service.js: 分类与星标查询、批量已读、发送、站内共享标识与回复目标校验。
src/service/raw-send-service.js: SMTP 原始邮件投递与回复头归档。
test/email-thread.spec.js: 会话匹配、隔离和正文回归测试。
test/raw-send-api.spec.js: SMTP 投递与归档回归测试。
src/index.js: Worker 入口，分发 API、附件、静态资源、邮件、队列与定时任务。
src/hono/webs.js: 全部 HTTP 路由的注册清单；新增 API 模块必须在此导入。
src/hono/hono.js: Hono 单例、CORS 与全局错误信封。
src/security/security.js: JWT 会话中间件；`/external` 前缀豁免，外部 AI API 自行验证 Bearer。
src/api/: HTTP 路由层；`ai-access-api.js` 管理令牌，`ai-mailbox-api.js` 提供外部 AI 邮箱端点，`ai-mailbox-mcp-api.js` 提供无状态 MCP 端点，`sync-alert-admin-api.js` 提供管理员同步异常查询与队列重放。
src/service/: 业务服务层；`ai-access-service.js` 令牌邮箱更新/删除与鉴权/审计，`ai-mailbox-service.js` 邮件与草稿，`ai-send-service.js` 幂等发送，`alert-service.js` 负责 DLQ 终态收敛与分级告警。
src/mcp/: MCP 协议层；`ai-mailbox-mcp-server.js` 按请求构建 server，`ai-mailbox-tools.js` 声明工具、权限与 service 编排。
src/entity/: Drizzle 表定义；`ai-access-token.js`、`ai-access-audit.js`、`ai-access-idempotency.js` 属于外部 AI 边界。
src/init/: 幂等数据库迁移；`ai-access-schema.js` 由 `init.js` 的 v3_6DB 调用。
src/agent/: 内置 Workers AI Agent；与外部 AI API 不共享令牌。
src/utils/: 共享工具；`ai-html-sanitizer.js` 只清洗外部 AI 草稿，`ai-content-type.js` 统一附件活动类型降级。
test/: Vitest 服务与 HTTP 边界测试；`ai-access-api.spec.js` 覆盖 REST 令牌、越权、发送与审计，`ai-access-admin-api.spec.js` 覆盖管理员邮箱更新与删除，`ai-mailbox-mcp.spec.js` 覆盖 MCP 工具、隔离与幂等发送。

外部 AI 不变式
令牌绑定具体邮箱与创建时的 owner；邮箱删除、改名或转移后自动失效。
邮件与附件查询按 account_id + user_id 双重过滤，跨邮箱 ID 返回 404。
草稿复用 email 表的 SEND+SAVING 行；保存与修改不触发发送。
发送先校验作用域，再写幂等账本；同一草稿只允许一次成功投递。
MCP 与 REST 共用令牌、权限、审计与限流；每个 MCP 请求新建 server，不保留会话。
审计只记录令牌、动作、邮箱、邮件 ID、结果与错误码，不记录密钥或正文。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
