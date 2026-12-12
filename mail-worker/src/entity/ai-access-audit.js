/**
 * [INPUT]: 依赖 drizzle-orm sqlite-core 与 sql 模板。
 * [OUTPUT]: 导出 aiAccessAudit 审计表定义。
 * [POS]: 外部 AI 每次已认证操作的追加式账本。只记录令牌、动作、邮箱、邮件 ID、结果与错误码，不记录正文或密钥。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
/**
 * [INPUT]: 依赖 drizzle-orm 的 sqliteTable、index 与 sql。
 * [OUTPUT]: 导出 aiAccessAudit 表定义：令牌审计行，含动作、通道、邮箱、结果与错误码。
 * [POS]: 外部 AI 边界的审计表。aiAccessService 只写入，管理员审计端点只读取。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { sql } from 'drizzle-orm';

export const aiAccessAudit = sqliteTable('ai_access_audit', {
	auditId: integer('audit_id').primaryKey({ autoIncrement: true }),
	tokenId: integer('token_id').notNull(),
	tokenPrefix: text('token_prefix').notNull(),
	action: text('action').notNull(),
	channel: text('channel').notNull().default('rest'),
	accountId: integer('account_id'),
	mailbox: text('mailbox'),
	emailId: integer('email_id'),
	result: text('result').notNull(),
	errorCode: text('error_code').notNull().default(''),
	requestId: text('request_id').notNull().default(''),
	detail: text('detail').notNull().default(''),
	createTime: text('create_time').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (t) => ({
	tokenIdx: index('idx_ai_access_audit_token').on(t.tokenId, t.auditId),
	actionIdx: index('idx_ai_access_audit_action').on(t.action, t.auditId),
}));

export default aiAccessAudit;
