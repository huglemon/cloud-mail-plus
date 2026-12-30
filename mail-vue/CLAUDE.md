# mail-vue/
> L2 | 父级: ../CLAUDE.md

成员清单
src/layout/account/index.vue: 中间邮箱栏，提供地址搜索、排序、置顶切换、分页和邮箱设置。
src/request/account.js: 邮箱列表游标、搜索、排序和邮箱设置的 HTTP 请求。
src/views/email/index.vue: 分类收件箱与当前邮箱星标，按邮箱和类别切换列表与增量轮询。
src/views/send/index.vue: 已发送邮件列表与星标操作。
src/utils/mail-recipient.js: 已发送与星标列表共用的收件人地址格式化函数。
src/components/email-scroll/index.vue: 虚拟邮件列表、当前页定位、勾选与批量操作。
src/components/email-scroll/ReadAction.vue: 确认已读目标并提交指定邮件。
src/components/email-scroll/read-scope.js: 计算勾选或当前页中的未读收件。
src/components/email-scroll/read-scope.test.js: 验证已读范围与确认快照。
src/store/email.js: 详情、星标和列表联动状态。
src/views/content/index.vue: 邮件详情，用户邮箱展示往来邮件入口。
src/views/content/EmailThread.vue: 会话目录、当前邮件标记与按需展开正文。
src/request/email.js: 分类收件、增量轮询、邮件读写和会话请求。
src/views/ai-access/index.vue: 管理员的外部 AI 令牌页。提供令牌发放、修改可管理邮箱、撤销、删除、审计与 MCP 安装引导。
src/request/ai-access.js: `/admin/ai-access` 的唯一 HTTP 入口；管理端点返回真实 4xx。
src/views/sync-alerts/index.vue: 管理员同步异常页；分级展示终态失败与重试中记录，支持核验后重放。
src/request/sync-alerts.js: `/admin/sync-alerts` 的唯一 HTTP 入口；仅管理员路由可达。
src/perm/perm.js: 权限到路由映射；`'*'` 键只对管理员生效。
src/layout/aside/index.vue: 侧边栏菜单；外部 AI 接入项使用 `v-perm="'*'"`。
src/layout/main/index.vue: keep-alive 白名单；新增页面必须加入 `ai-access`。
src/i18n/zh.js: 中文文案；`aiToken*` 与 `aiAction*` 前缀属于该页面。
src/i18n/en.js: 英文文案；键与中文保持一一对应。
src/request/: 其余业务请求模块，按功能拆分。
src/views/: 邮箱、设置、用户、角色、邀请码、分析等页面。

外部 AI 页面不变式
只有 `permKeys` 包含 `'*'` 的管理员获得路由与菜单。
明文令牌只在创建响应出现一次；离开页面或关闭对话框立即清空。
页面不缓存令牌；列表只展示前缀、邮箱、权限、到期与审计。
撤销后立即刷新列表；发送权限使用单独的警示色标签。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
