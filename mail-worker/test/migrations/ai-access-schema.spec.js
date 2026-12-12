/**
 * [INPUT]: 依赖 better-sqlite3、test-db 的 D1 适配器与 ai-access-schema 的迁移。
 * [OUTPUT]: 验证旧审计表升级时新增 channel 列、保留既有行且可重复执行。
 * [POS]: AI 审计通道迁移的回归测试；防止线上 init 因列已存在而失败或丢失历史行。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { createD1Adapter } from '../helpers/test-db';
import { migrateAiAccessSchema } from '../../src/init/ai-access-schema.js';

describe('ai access schema migration', () => {
	it('adds the audit channel to an existing table and stays idempotent', async () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE ai_access_audit (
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
			);
			INSERT INTO ai_access_audit
				(token_id, token_prefix, action, result)
			VALUES (1, 'cmai_legacy', 'messages.list', 'OK');
		`);
		const db = createD1Adapter(sqlite);

		await migrateAiAccessSchema(db);
		await migrateAiAccessSchema(db);

		const columns = sqlite.prepare('PRAGMA table_info(ai_access_audit)').all();
		expect(columns.map(column => column.name)).toContain('channel');
		expect(sqlite.prepare(
			'SELECT channel, action FROM ai_access_audit WHERE token_id = 1',
		).get()).toEqual({ channel: 'rest', action: 'messages.list' });

		sqlite.close();
	});
});
