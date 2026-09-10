import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

export function createTestDb() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE email (
			email_id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
			send_email TEXT,
			name TEXT,
			account_id INTEGER NOT NULL,
			user_id INTEGER NOT NULL,
			subject TEXT,
			text TEXT,
			content TEXT,
			cc TEXT DEFAULT '[]',
			bcc TEXT DEFAULT '[]',
			recipient TEXT,
			to_email TEXT NOT NULL DEFAULT '',
			to_name TEXT NOT NULL DEFAULT '',
			in_reply_to TEXT DEFAULT '',
			relation TEXT DEFAULT '',
			message_id TEXT DEFAULT '',
			envelope_from TEXT NOT NULL DEFAULT '',
			type INTEGER NOT NULL DEFAULT 0,
			status INTEGER NOT NULL DEFAULT 0,
			resend_email_id TEXT,
			message TEXT,
			unread INTEGER NOT NULL DEFAULT 0,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			ai_metadata TEXT NOT NULL DEFAULT '',
			raw_key TEXT,
			source_key TEXT,
			stalwart_sync_status TEXT NOT NULL DEFAULT 'NOT_QUEUED',
			stalwart_sync_error TEXT NOT NULL DEFAULT '',
			stalwart_sync_updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			ingest_state TEXT NOT NULL DEFAULT 'LEGACY',
			post_receive_state TEXT NOT NULL DEFAULT 'LEGACY',
			post_receive_updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			is_del INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE email_translation (
			email_id INTEGER NOT NULL,
			target_lang TEXT NOT NULL,
			user_id INTEGER NOT NULL,
			translated_subject TEXT NOT NULL,
			translated_content TEXT NOT NULL,
			source_lang TEXT,
			model TEXT NOT NULL,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			PRIMARY KEY (email_id, target_lang)
		);
	`);
	const db = drizzle(sqlite);
	return { sqlite, db };
}

/**
 * 为 provisioning 迁移和状态机测试提供最小 account 基线。
 * 这里刻意不预建 Stalwart 表，确保测试验证的是生产迁移本身。
 */
export function createProvisioningTestDb() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE account (
			account_id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
			user_id INTEGER NOT NULL,
			email TEXT NOT NULL COLLATE NOCASE,
			status INTEGER NOT NULL DEFAULT 0,
			is_del INTEGER NOT NULL DEFAULT 0,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		);
		CREATE UNIQUE INDEX account_email_unique ON account(email);
	`);

	return {
		sqlite,
		db: drizzle(sqlite),
		d1: createD1Adapter(sqlite),
	};
}

/**
 * 将 better-sqlite3 包装成迁移代码所需的最小 D1 接口。
 * 仅用于本地测试，不模拟网络、复制延迟或 D1 的完整行为。
 */
export function createD1Adapter(sqlite) {
	const wrap = (sql) => {
		let values = [];
		return {
			bind(...nextValues) {
				values = nextValues;
				return this;
			},
			run() {
				return sqlite.prepare(sql).run(...values);
			},
			first() {
				return sqlite.prepare(sql).get(...values) ?? null;
			},
			all() {
				return { results: sqlite.prepare(sql).all(...values) };
			},
			raw(options = {}) {
				const statement = sqlite.prepare(sql);
				const rows = statement.raw(true).all(...values);
				if (!options.columnNames) return rows;
				return [statement.columns().map(({ name }) => name), ...rows];
			},
		};
	};

	return {
		prepare: wrap,
		async exec(sql) {
			sqlite.exec(sql);
			return { count: 0, duration: 0 };
		},
		async batch(statements) {
			const execute = sqlite.transaction(() =>
				statements.map((statement) => statement.run())
			);
			return execute();
		},
	};
}
