/**
 * [INPUT]: 依赖 drizzle-orm sqlite-core 与 sql 模板。
 * [OUTPUT]: 导出 aiAccessIdempotency 幂等账本定义。
 * [POS]: 草稿发送的并发闸门。PROCESSING 行按 draft_id 唯一，保证同一草稿同时只有一次发送在途；SUCCEEDED 行保存可重放结果。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { sqliteTable, text, integer, primaryKey } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const aiAccessIdempotency = sqliteTable('ai_access_idempotency', {
	tokenId: integer('token_id').notNull(),
	idempotencyKey: text('idempotency_key').notNull(),
	draftId: integer('draft_id').notNull(),
	state: text('state').notNull(),
	result: text('result').notNull().default(''),
	createTime: text('create_time').default(sql`CURRENT_TIMESTAMP`).notNull(),
	updateTime: text('update_time').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (t) => ({
	pk: primaryKey({ columns: [t.tokenId, t.idempotencyKey] }),
}));

export default aiAccessIdempotency;
