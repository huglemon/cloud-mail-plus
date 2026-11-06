/**
 * [INPUT]: 依赖 drizzle-orm sqlite-core 与 sql 模板。
 * [OUTPUT]: 导出 aiAccessToken 与 aiAccessTokenMailbox 两张表的 Drizzle 定义。
 * [POS]: 外部 AI 访问令牌的持久化模型。令牌只存 SHA-256 哈希；邮箱绑定记录创建时的 account_id、邮箱与 owner user_id。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { sqliteTable, text, integer, primaryKey, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const aiAccessToken = sqliteTable('ai_access_token', {
	tokenId: integer('token_id').primaryKey({ autoIncrement: true }),
	name: text('name').notNull(),
	tokenHash: text('token_hash').notNull().unique(),
	tokenPrefix: text('token_prefix').notNull(),
	permissions: text('permissions').notNull().default('["mail:read","draft:write"]'),
	rateLimitPerMinute: integer('rate_limit_per_minute').notNull().default(60),
	expiresAt: text('expires_at'),
	revokedAt: text('revoked_at'),
	lastUsedAt: text('last_used_at'),
	createdBy: integer('created_by').notNull(),
	createTime: text('create_time').default(sql`CURRENT_TIMESTAMP`).notNull(),
});

export const aiAccessTokenMailbox = sqliteTable('ai_access_token_mailbox', {
	tokenId: integer('token_id').notNull(),
	accountId: integer('account_id').notNull(),
	email: text('email').notNull(),
	userId: integer('user_id').notNull(),
	createTime: text('create_time').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (t) => ({
	pk: primaryKey({ columns: [t.tokenId, t.accountId] }),
	emailIdx: index('idx_ai_access_mailbox_email').on(t.email),
}));

export default aiAccessToken;
