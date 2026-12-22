import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { createSyncAlertAdminHandlers } from '../src/api/sync-alert-admin-api';
import { replayInboundSync } from '../src/service/inbound-sync-service';
import { replaySentSync } from '../src/service/sent-sync-outbox-service';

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
						async first() {
							return statement.get(...args) ?? null;
						},
						async all() {
							return { results: statement.all(...args) };
						},
					};
				},
				async run() {
					const info = statement.run();
					return { meta: { changes: info.changes } };
				},
				async first() {
					return statement.get() ?? null;
				},
				async all() {
					return { results: statement.all() };
				},
			};
		},
	};
}

function makeContext({ user, env, params = {}, query = {}, body = {} }) {
	const headers = {};
	return {
		env,
		headers,
		header(key, value) {
			headers[key] = value;
		},
		get(key) {
			return key === 'user' ? user : undefined;
		},
		req: {
			param(name) {
				return params[name];
			},
			query(name) {
				return query[name];
			},
			async json() {
				return body;
			},
		},
		json(payload, status = 200) {
			return { status, body: payload, headers };
		},
	};
}

function createFixtureDb() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE user (user_id INTEGER PRIMARY KEY, status INTEGER, is_del INTEGER);
		CREATE TABLE account (account_id INTEGER PRIMARY KEY, user_id INTEGER, email TEXT, is_del INTEGER);
		CREATE TABLE mail_principal_link (
			account_id INTEGER PRIMARY KEY, desired_state TEXT, actual_state TEXT, stalwart_principal_id TEXT
		);
		CREATE TABLE email (
			email_id INTEGER PRIMARY KEY, account_id INTEGER, to_email TEXT, send_email TEXT,
			envelope_from TEXT, subject TEXT, message_id TEXT, raw_key TEXT, source_key TEXT,
			ingest_state TEXT, stalwart_sync_status TEXT, stalwart_sync_error TEXT,
			stalwart_sync_updated_at TEXT, is_del INTEGER
		);
		CREATE TABLE sent_sync_outbox (
			idempotency_key TEXT PRIMARY KEY, account_email TEXT NOT NULL, raw_key TEXT NOT NULL,
			source_key TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
			last_error TEXT NOT NULL DEFAULT '', lease_token TEXT, lease_until INTEGER,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		);
		INSERT INTO user VALUES (1, 0, 0);
		INSERT INTO account VALUES (14, 1, 'hi@charcoalgo.com', 0);
		INSERT INTO mail_principal_link VALUES (14, 'ACTIVE', 'ACTIVE', 'h');
		INSERT INTO email VALUES (
			1434, 14, 'hi@charcoalgo.com', 'no-reply@tilda.cc', 'no-reply@tilda.cc',
			'Subject 1434', '<m@tilda.cc>', 'raw-mail/1434.eml', 'source-1434',
			'COMPLETE', 'FAILED', 'INTERNAL_ERROR:DLQ', '2026-11-15 04:15:26', 0
		);
		INSERT INTO email VALUES (
			1435, 14, 'hi@charcoalgo.com', 'ok@example.com', 'ok@example.com',
			'Synced', '<ok@example.com>', 'raw-mail/1435.eml', 'source-1435',
			'COMPLETE', 'SYNCED', '', '2026-11-15 04:15:26', 0
		);
		INSERT INTO sent_sync_outbox VALUES (
			'sent:abc', 'hi@charcoalgo.com', 'raw-mail/sent.eml', 'source-sent',
			'FAILED', 5, 'BRIDGE_TIMEOUT:DLQ', NULL, NULL,
			'2026-11-15 04:15:26', '2026-11-15 04:15:26'
		);
	`);
	return sqlite;
}

describe('sync alert admin API', () => {
	it('rejects non-admin operators', async () => {
		const handlers = createSyncAlertAdminHandlers();
		const ctx = makeContext({
			user: { userId: 2, email: 'user@charcoalgo.com' },
			env: { admin: 'admin@inwindoverseas.com' },
		});
		await expect(handlers.list(ctx)).rejects.toMatchObject({ code: 403 });
	});

	it('lists inbound and sent anomalies with severity summary', async () => {
		const sqlite = createFixtureDb();
		const handlers = createSyncAlertAdminHandlers();
		const ctx = makeContext({
			user: { userId: 1, email: 'admin@inwindoverseas.com' },
			env: { admin: 'admin@inwindoverseas.com', db: createD1(sqlite) },
		});
		const res = await handlers.list(ctx);
		expect(res.body.code).toBe(200);
		expect(res.body.data.summary).toEqual({
			inboundFailed: 1,
			inboundRetrying: 0,
			sentFailed: 1,
			sentRetrying: 0,
			total: 2,
		});
		expect(res.body.data.inbound[0]).toMatchObject({
			emailId: 1434,
			status: 'FAILED',
			severity: 'terminal',
			canReplay: true,
		});
		expect(res.body.data.sent[0]).toMatchObject({
			idempotencyKey: 'sent:abc',
			status: 'FAILED',
			severity: 'terminal',
			canReplay: true,
		});
	});

	it('replays a FAILED inbound email through INBOUND_SYNC_QUEUE without faking SYNCED', async () => {
		const sqlite = createFixtureDb();
		const send = vi.fn().mockResolvedValue(undefined);
		const handlers = createSyncAlertAdminHandlers({ replayInbound: replayInboundSync });
		const env = {
			admin: 'admin@inwindoverseas.com',
			db: createD1(sqlite),
			INBOUND_SYNC_QUEUE: { send },
		};
		const ctx = makeContext({
			user: { userId: 1, email: 'admin@inwindoverseas.com' },
			env,
			params: { emailId: '1434' },
		});

		const res = await handlers.replayInbound(ctx);
		expect(res.body.data).toEqual({ replayed: true, emailId: 1434, status: 'QUEUED' });
		expect(send).toHaveBeenCalledWith({
			version: 1,
			accountId: 14,
			recipient: 'hi@charcoalgo.com',
			rawKey: 'raw-mail/1434.eml',
			sourceKey: 'source-1434',
			idempotencyKey: 'inbound:source-1434',
		});
		expect(sqlite.prepare('SELECT stalwart_sync_status, stalwart_sync_error FROM email WHERE email_id = 1434').get())
			.toEqual({ stalwart_sync_status: 'QUEUED', stalwart_sync_error: '' });

		const syncedCtx = makeContext({
			user: { userId: 1, email: 'admin@inwindoverseas.com' },
			env,
			params: { emailId: '1435' },
		});
		await expect(handlers.replayInbound(syncedCtx)).rejects.toMatchObject({ code: 409 });
	});

	it('replays a FAILED sent sync outbox item through SENT_SYNC_QUEUE', async () => {
		const sqlite = createFixtureDb();
		const send = vi.fn().mockResolvedValue(undefined);
		const handlers = createSyncAlertAdminHandlers({ replaySent: replaySentSync });
		const ctx = makeContext({
			user: { userId: 1, email: 'admin@inwindoverseas.com' },
			env: {
				admin: 'admin@inwindoverseas.com',
				db: createD1(sqlite),
				SENT_SYNC_QUEUE: { send },
			},
			body: { idempotencyKey: 'sent:abc' },
		});

		const res = await handlers.replaySent(ctx);
		expect(res.body.data).toEqual({ replayed: true, idempotencyKey: 'sent:abc', status: 'QUEUED' });
		expect(send).toHaveBeenCalledOnce();
		expect(sqlite.prepare('SELECT status, last_error FROM sent_sync_outbox WHERE idempotency_key = ?').get('sent:abc'))
			.toEqual({ status: 'QUEUED', last_error: '' });
	});
});
