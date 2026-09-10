import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { alertDlqBatch, monitorInboundSync } from '../../src/service/alert-service';

function createD1(sqlite) {
	return {
		prepare(sql) {
			const statement = sqlite.prepare(sql);
			return {
				async all() {
					return { results: statement.all() };
				},
			};
		},
	};
}

describe('mail alerts', () => {
	it('reports a DLQ batch and acknowledges messages after delivery', async () => {
		const ack = vi.fn();
		const fetchImpl = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ errcode: 0 }),
		});
		vi.stubGlobal('fetch', fetchImpl);
		const env = { WECOM_ALERT_WEBHOOK: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test', kv: { get: vi.fn().mockResolvedValue(null), put: vi.fn() } };

		await alertDlqBatch(env, { queue: 'cloud-mail-stalwart-inbound-dlq', messages: [{ body: { sourceKey: 'source-1' }, ack }] });

		expect(fetchImpl).toHaveBeenCalledOnce();
		expect(JSON.parse(fetchImpl.mock.calls[0][1].body).markdown.content).toContain('cloud-mail-stalwart-inbound-dlq');
		expect(ack).toHaveBeenCalledOnce();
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
		const fetchImpl = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ errcode: 0 }) });
		vi.stubGlobal('fetch', fetchImpl);
		const env = {
			db: createD1(sqlite),
			WECOM_ALERT_WEBHOOK: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
			kv: { get: vi.fn().mockResolvedValue(null), put: vi.fn() },
		};

		await expect(monitorInboundSync(env)).resolves.toMatchObject({ alerted: true, count: 1 });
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
