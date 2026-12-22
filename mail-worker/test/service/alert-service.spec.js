import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import {
	ALERT_TTL_SECONDS,
	TERMINAL_ALERT_TTL_SECONDS,
	alertDlqBatch,
	monitorInboundSync,
} from '../../src/service/alert-service';

function createD1(sqlite) {
	return {
		prepare(sql) {
			const statement = sqlite.prepare(sql);
			return {
				bind(...args) {
					return {
						async run() {
							const info = statement.run(...args);
							return { meta: { changes: info.changes } };
						},
						async all() {
							return { results: statement.all(...args) };
						},
					};
				},
				async all() {
					return { results: statement.all() };
				},
			};
		},
	};
}

describe('mail alerts', () => {
	it('reports a DLQ batch, marks inbound RETRYING rows as terminal FAILED, and acknowledges', async () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE email (
				email_id INTEGER PRIMARY KEY, source_key TEXT, stalwart_sync_status TEXT,
				stalwart_sync_error TEXT, stalwart_sync_updated_at TEXT
			);
			INSERT INTO email VALUES (1434, 'source-1', 'RETRYING', 'INTERNAL_ERROR', '2026-11-15 04:15:26');
			INSERT INTO email VALUES (1435, 'source-synced', 'SYNCED', '', '2026-11-15 04:15:26');
		`);
		const ack = vi.fn();
		const fetchImpl = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ errcode: 0 }),
		});
		vi.stubGlobal('fetch', fetchImpl);
		const env = {
			db: createD1(sqlite),
			WECOM_ALERT_WEBHOOK: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
			kv: { get: vi.fn().mockResolvedValue(null), put: vi.fn() },
		};

		await alertDlqBatch(env, {
			queue: 'cloud-mail-stalwart-inbound-dlq',
			messages: [
				{ body: { sourceKey: 'source-1' }, ack },
				{ body: { sourceKey: 'source-synced' }, ack },
			],
		});

		expect(fetchImpl).toHaveBeenCalledOnce();
		expect(JSON.parse(fetchImpl.mock.calls[0][1].body).markdown.content).toContain('cloud-mail-stalwart-inbound-dlq');
		expect(ack).toHaveBeenCalledTimes(2);
		expect(sqlite.prepare('SELECT stalwart_sync_status, stalwart_sync_error FROM email WHERE email_id = 1434').get())
			.toEqual({ stalwart_sync_status: 'FAILED', stalwart_sync_error: 'INTERNAL_ERROR:DLQ' });
		expect(sqlite.prepare('SELECT stalwart_sync_status FROM email WHERE email_id = 1435').get())
			.toEqual({ stalwart_sync_status: 'SYNCED' });
	});

	it('uses longer dedup TTL when only terminal FAILED incidents remain', async () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE email (
				email_id INTEGER PRIMARY KEY, account_id INTEGER, stalwart_sync_status TEXT,
				stalwart_sync_error TEXT, stalwart_sync_updated_at TEXT
			);
			CREATE TABLE mail_principal_link (
				account_id INTEGER PRIMARY KEY, desired_state TEXT, actual_state TEXT,
				stalwart_principal_id TEXT
			);
			INSERT INTO email VALUES (1434, 14, 'FAILED', 'INTERNAL_ERROR:DLQ', '2026-11-15 04:15:26');
			INSERT INTO mail_principal_link VALUES (14, 'ACTIVE', 'ACTIVE', 'h');
		`);
		const kvPut = vi.fn();
		const fetchImpl = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ errcode: 0 }) });
		vi.stubGlobal('fetch', fetchImpl);

		const res = await monitorInboundSync({
			db: createD1(sqlite),
			WECOM_ALERT_WEBHOOK: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
			kv: { get: vi.fn().mockResolvedValue(null), put: kvPut },
		});

		expect(res).toEqual({ alerted: true, count: 1, onlyTerminal: true });
		expect(kvPut).toHaveBeenCalledWith(
			expect.stringContaining('mail-alert:sync:inbound:1434:FAILED'),
			'1',
			{ expirationTtl: TERMINAL_ALERT_TTL_SECONDS },
		);
		expect(JSON.parse(fetchImpl.mock.calls[0][1].body).markdown.content).toContain('终态失败（已停重试）：收件 1 / 发件 0');
	});

	it('alerts when an active Stalwart mailbox is skipped as an unmanaged domain', async () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE email (
				email_id INTEGER PRIMARY KEY, account_id INTEGER, stalwart_sync_status TEXT,
				stalwart_sync_error TEXT, stalwart_sync_updated_at TEXT
			);
			CREATE TABLE mail_principal_link (
				account_id INTEGER PRIMARY KEY, desired_state TEXT, actual_state TEXT,
				stalwart_principal_id TEXT
			);
			INSERT INTO email VALUES (211, 14, 'SKIPPED', 'UNMANAGED_DOMAIN', '2026-09-10 04:16:44');
			INSERT INTO mail_principal_link VALUES (14, 'ACTIVE', 'ACTIVE', 'h');
		`);
		const kvPut = vi.fn();
		const fetchImpl = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ errcode: 0 }) });
		vi.stubGlobal('fetch', fetchImpl);
		const env = {
			db: createD1(sqlite),
			WECOM_ALERT_WEBHOOK: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
			kv: { get: vi.fn().mockResolvedValue(null), put: kvPut },
		};

		await expect(monitorInboundSync(env)).resolves.toMatchObject({ alerted: true, count: 1, onlyTerminal: false });
		expect(kvPut).toHaveBeenCalledWith(expect.any(String), '1', { expirationTtl: ALERT_TTL_SECONDS });
		expect(JSON.parse(fetchImpl.mock.calls[0][1].body).markdown.content)
			.toContain('收件邮件 211：SKIPPED，UNMANAGED_DOMAIN');
	});

	it('does not alert for an ordinary unmanaged-domain skip without an active principal', async () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE email (
				email_id INTEGER PRIMARY KEY, account_id INTEGER, stalwart_sync_status TEXT,
				stalwart_sync_error TEXT, stalwart_sync_updated_at TEXT
			);
			CREATE TABLE mail_principal_link (
				account_id INTEGER PRIMARY KEY, desired_state TEXT, actual_state TEXT,
				stalwart_principal_id TEXT
			);
			INSERT INTO email VALUES (212, 15, 'SKIPPED', 'UNMANAGED_DOMAIN', '2026-09-10 04:16:44');
		`);
		const fetchImpl = vi.fn();
		vi.stubGlobal('fetch', fetchImpl);

		await expect(monitorInboundSync({
			db: createD1(sqlite),
			WECOM_ALERT_WEBHOOK: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
			kv: { get: vi.fn(), put: vi.fn() },
		})).resolves.toEqual({ alerted: false, count: 0 });
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});
