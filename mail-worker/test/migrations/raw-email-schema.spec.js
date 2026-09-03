import { beforeEach, describe, expect, it } from 'vitest';
import { migrateRawEmailSchema } from '../../src/init/raw-email-schema.js';
import { createProvisioningTestDb } from '../helpers/test-db.js';

let testDb;
beforeEach(() => {
	testDb = createProvisioningTestDb();
	testDb.sqlite.exec(`
		CREATE TABLE email (
			email_id INTEGER PRIMARY KEY AUTOINCREMENT,
			account_id INTEGER NOT NULL,
			status INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE attachments (
			att_id INTEGER PRIMARY KEY AUTOINCREMENT,
			email_id INTEGER NOT NULL,
			key TEXT NOT NULL,
			content_id TEXT
		);
	`);
});

describe('raw email schema migration', () => {
	it('adds raw MIME and Stalwart sync columns idempotently', async () => {
		await migrateRawEmailSchema(testDb.d1);
		await expect(migrateRawEmailSchema(testDb.d1)).resolves.toBeUndefined();
		const columns = testDb.sqlite.prepare('PRAGMA table_info(email)').all().map(({ name }) => name);
		expect(columns).toEqual(expect.arrayContaining([
			'raw_key', 'source_key', 'envelope_from', 'stalwart_sync_status', 'stalwart_sync_error',
			'stalwart_sync_updated_at', 'ingest_state', 'post_receive_state', 'post_receive_updated_at',
		]));
	});

	it('preserves existing email rows and applies migration-safe defaults', async () => {
		testDb.sqlite.prepare('INSERT INTO email (email_id, account_id, status) VALUES (7, 1, 0)').run();

		await migrateRawEmailSchema(testDb.d1);

		expect(testDb.sqlite.prepare(`
			SELECT email_id, envelope_from, stalwart_sync_updated_at,
				ingest_state, post_receive_state, post_receive_updated_at
			FROM email WHERE email_id = 7
		`).get()).toEqual({
			email_id: 7,
			envelope_from: '',
			stalwart_sync_updated_at: '1970-01-01 00:00:00',
			ingest_state: 'LEGACY',
			post_receive_state: 'LEGACY',
			post_receive_updated_at: '1970-01-01 00:00:00',
		});
		expect(testDb.sqlite.prepare('PRAGMA index_info(idx_email_stalwart_sync)').all().map(({ name }) => name))
			.toEqual(['stalwart_sync_status', 'stalwart_sync_updated_at', 'email_id']);
	});

	it('preserves legitimate duplicate attachments and deduplicates only the same MIME part', async () => {
		testDb.sqlite.exec(`
			INSERT INTO attachments (email_id, key, content_id) VALUES (1, 'attachment/a', NULL);
			INSERT INTO attachments (email_id, key, content_id) VALUES (1, 'attachment/a', NULL);
		`);
		await migrateRawEmailSchema(testDb.d1);
		expect(testDb.sqlite.prepare('SELECT COUNT(*) AS count FROM attachments').get().count).toBe(2);
		testDb.sqlite.prepare(`
			INSERT INTO attachments (email_id, key, content_id, mime_part_index)
			VALUES (1, 'attachment/a', NULL, 0)
		`).run();
		expect(() => testDb.sqlite.prepare(`
			INSERT INTO attachments (email_id, key, content_id, mime_part_index)
			VALUES (1, 'attachment/a', NULL, 1)
		`).run()).not.toThrow();
		expect(() => testDb.sqlite.prepare(`
			INSERT INTO attachments (email_id, key, content_id, mime_part_index)
			VALUES (1, 'attachment/b', NULL, 0)
		`).run()).toThrow(/unique/i);
	});

	it('enforces unique non-null source keys', async () => {
		await migrateRawEmailSchema(testDb.d1);
		const insert = testDb.sqlite.prepare(`
			INSERT INTO email (account_id, status, source_key) VALUES (1, 0, ?)
		`);
		insert.run('source-1');
		expect(() => insert.run('source-1')).toThrow(/unique/i);
		expect(() => insert.run(null)).not.toThrow();
		expect(() => insert.run(null)).not.toThrow();
	});

	it('does not swallow real SQL failures', async () => {
		const failingDb = {
			prepare(sql) {
				if (sql.startsWith('PRAGMA')) return { all: async () => ({ results: [] }) };
				throw new Error('synthetic migration failure');
			},
		};
		await expect(migrateRawEmailSchema(failingDb)).rejects.toThrow('synthetic migration failure');
	});
});
