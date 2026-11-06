/**
 * [INPUT]: 无外部依赖。
 * [OUTPUT]: 导出 AI_ACCESS_SCHEMA_SQL（建表/索引 SQL 数组）与 migrateAiAccessSchema。
 * [POS]: 外部 AI 边界表的唯一 schema 事实源；init 迁移与线上 d1 execute 共用同一组语句。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
export const AI_ACCESS_SCHEMA_SQL = Object.freeze([
	`CREATE TABLE IF NOT EXISTS ai_access_token (
		token_id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT NOT NULL,
		token_hash TEXT NOT NULL UNIQUE,
		token_prefix TEXT NOT NULL,
		permissions TEXT NOT NULL DEFAULT '["mail:read","draft:write"]',
		rate_limit_per_minute INTEGER NOT NULL DEFAULT 60,
		expires_at TEXT,
		revoked_at TEXT,
		last_used_at TEXT,
		created_by INTEGER NOT NULL,
		create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE TABLE IF NOT EXISTS ai_access_token_mailbox (
		token_id INTEGER NOT NULL,
		account_id INTEGER NOT NULL,
		email TEXT NOT NULL,
		user_id INTEGER NOT NULL,
		create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		PRIMARY KEY (token_id, account_id)
	)`,
	`CREATE INDEX IF NOT EXISTS idx_ai_access_mailbox_email
		ON ai_access_token_mailbox(email)`,
	`CREATE TABLE IF NOT EXISTS ai_access_audit (
		audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
		token_id INTEGER NOT NULL,
		token_prefix TEXT NOT NULL,
		action TEXT NOT NULL,
		account_id INTEGER,
		mailbox TEXT,
		email_id INTEGER,
		result TEXT NOT NULL,
		error_code TEXT NOT NULL DEFAULT '',
		request_id TEXT NOT NULL DEFAULT '',
		detail TEXT NOT NULL DEFAULT '',
		create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS idx_ai_access_audit_token
		ON ai_access_audit(token_id, audit_id)`,
	`CREATE INDEX IF NOT EXISTS idx_ai_access_audit_action
		ON ai_access_audit(action, audit_id)`,
	`CREATE TABLE IF NOT EXISTS ai_access_idempotency (
		token_id INTEGER NOT NULL,
		idempotency_key TEXT NOT NULL,
		draft_id INTEGER NOT NULL,
		state TEXT NOT NULL,
		result TEXT NOT NULL DEFAULT '',
		create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		PRIMARY KEY (token_id, idempotency_key)
	)`,
	// 同一草稿只允许一次成功投递：PROCESSING 阻止并发，SUCCEEDED 阻止换幂等键重发。
	`DROP INDEX IF EXISTS idx_ai_access_idem_draft_processing`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_access_idem_draft_locked
		ON ai_access_idempotency(draft_id) WHERE state IN ('PROCESSING', 'SUCCEEDED')`,
]);

export async function migrateAiAccessSchema(db) {
	await db.batch(AI_ACCESS_SCHEMA_SQL.map(sql => db.prepare(sql)));
}

export default migrateAiAccessSchema;
