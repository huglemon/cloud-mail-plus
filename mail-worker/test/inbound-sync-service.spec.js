import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/service/bridge-client', () => {
	class PermanentBridgeError extends Error {
		constructor(code, message) {
			super(message);
			this.name = 'PermanentBridgeError';
			this.code = code;
			this.permanent = true;
		}
	}
	return {
		deliverInboundToBridge: vi.fn(),
		PermanentBridgeError,
	};
});

const {
	consumeInboundBatch,
	enqueueInboundSync,
	recoverInboundSync,
} = await import('../src/service/inbound-sync-service');
const { PermanentBridgeError } = await import('../src/service/bridge-client');

function createD1(sqlite) {
	return {
		prepare(sql) {
			const statement = sqlite.prepare(sql);
			let values = [];
			const prepared = {
				bind(...next) {
					values = next;
					return prepared;
				},
				async first() {
					return statement.get(...values) ?? null;
				},
				async run() {
					const result = statement.run(...values);
					return { success: true, meta: { changes: result.changes } };
				},
				async all() {
					return { results: statement.all(...values) };
				},
			};
			return prepared;
		},
	};
}

function createDatabase() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE user (
			user_id INTEGER PRIMARY KEY,
			status INTEGER NOT NULL DEFAULT 0,
			is_del INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE account (
			account_id INTEGER PRIMARY KEY,
			user_id INTEGER NOT NULL,
			email TEXT NOT NULL,
			is_del INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE mail_principal_link (
			account_id INTEGER PRIMARY KEY,
			stalwart_principal_id TEXT,
			desired_state TEXT NOT NULL,
			actual_state TEXT NOT NULL
		);
		CREATE TABLE email (
			email_id INTEGER PRIMARY KEY,
			account_id INTEGER NOT NULL,
			raw_key TEXT,
			source_key TEXT UNIQUE,
			envelope_from TEXT NOT NULL DEFAULT '',
			ingest_state TEXT NOT NULL,
			stalwart_sync_status TEXT NOT NULL,
			stalwart_sync_error TEXT NOT NULL DEFAULT '',
			stalwart_sync_updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			is_del INTEGER NOT NULL DEFAULT 0
		);
	`);
	return sqlite;
}

function seedEligible(sqlite, {
	emailId = 1,
	accountId = 10,
	userId = 20,
	recipient = 'Owner@CharcoalGo.com',
	rawKey = 'raw-mail/2026/09/source-1.eml',
	sourceKey = 'source-1',
	syncStatus = 'PENDING',
} = {}) {
	sqlite.prepare('INSERT OR IGNORE INTO user (user_id, status, is_del) VALUES (?, 0, 0)').run(userId);
	sqlite.prepare('INSERT OR IGNORE INTO account (account_id, user_id, email, is_del) VALUES (?, ?, ?, 0)')
		.run(accountId, userId, recipient);
	sqlite.prepare(`
		INSERT OR IGNORE INTO mail_principal_link (
			account_id, stalwart_principal_id, desired_state, actual_state
		) VALUES (?, ?, 'ACTIVE', 'ACTIVE')
	`).run(accountId, `principal-${accountId}`);
	sqlite.prepare(`
		INSERT INTO email (
			email_id, account_id, raw_key, source_key, envelope_from,
			ingest_state, stalwart_sync_status
		) VALUES (?, ?, ?, ?, 'sender@example.com', 'COMPLETE', ?)
	`).run(emailId, accountId, rawKey, sourceKey, syncStatus);
	return { emailId, accountId, recipient: recipient.toLowerCase(), rawKey, sourceKey };
}

function bodyFor(row) {
	return {
		version: 1,
		accountId: row.accountId,
		recipient: row.recipient,
		rawKey: row.rawKey,
		sourceKey: row.sourceKey,
		idempotencyKey: `inbound:${row.sourceKey}`,
	};
}

function queueMessage(body, attempts = 1) {
	return {
		body,
		attempts,
		ack: vi.fn(),
		retry: vi.fn(),
	};
}

function storedRaw(sourceKey, value = 'raw mime') {
	return {
		customMetadata: { sourceKey },
		arrayBuffer: vi.fn(async () => new TextEncoder().encode(value).buffer),
	};
}

describe('Stalwart inbound sync', () => {
	let sqlite;
	let env;

	beforeEach(() => {
		sqlite = createDatabase();
		env = {
			db: createD1(sqlite),
			INBOUND_SYNC_QUEUE: { send: vi.fn().mockResolvedValue(undefined) },
			r2: { get: vi.fn() },
		};
	});

	it('enqueues exactly the six allowed fields and never embeds raw MIME', async () => {
		const row = seedEligible(sqlite);

		await expect(enqueueInboundSync(env, { emailId: row.emailId })).resolves.toMatchObject({ enqueued: true });

		expect(env.INBOUND_SYNC_QUEUE.send).toHaveBeenCalledOnce();
		const payload = env.INBOUND_SYNC_QUEUE.send.mock.calls[0][0];
		expect(Object.keys(payload).sort()).toEqual([
			'accountId', 'idempotencyKey', 'rawKey', 'recipient', 'sourceKey', 'version',
		].sort());
		expect(payload).toEqual(bodyFor(row));
		expect(payload).not.toHaveProperty('rawMime');
		expect(JSON.stringify(payload)).not.toContain('raw mime');
		expect(sqlite.prepare('SELECT stalwart_sync_status FROM email WHERE email_id = 1').get())
			.toEqual({ stalwart_sync_status: 'QUEUED' });
	});

	it('does not downgrade SYNCED when the consumer wins the producer race', async () => {
		const row = seedEligible(sqlite);
		env.INBOUND_SYNC_QUEUE.send.mockImplementation(async () => {
			sqlite.prepare("UPDATE email SET stalwart_sync_status = 'SYNCED' WHERE email_id = 1").run();
		});

		await enqueueInboundSync(env, { emailId: row.emailId });

		expect(sqlite.prepare('SELECT stalwart_sync_status FROM email WHERE email_id = 1').get())
			.toEqual({ stalwart_sync_status: 'SYNCED' });
	});

	it.each([
		['non-ACTIVE principal', "UPDATE mail_principal_link SET actual_state = 'SUSPENDED'", 'BLOCKED_PRINCIPAL'],
		['deleted account', 'UPDATE account SET is_del = 1', 'SKIPPED'],
		['banned user', 'UPDATE user SET status = 1', 'SKIPPED'],
		['deleted user', 'UPDATE user SET is_del = 1', 'SKIPPED'],
	])('does not enqueue for a %s', async (_label, mutation, expectedStatus) => {
		const row = seedEligible(sqlite);
		sqlite.exec(mutation);

		await expect(enqueueInboundSync(env, { emailId: row.emailId })).resolves.toMatchObject({ enqueued: false });

		expect(env.INBOUND_SYNC_QUEUE.send).not.toHaveBeenCalled();
		expect(sqlite.prepare('SELECT stalwart_sync_status FROM email WHERE email_id = 1').get())
			.toEqual({ stalwart_sync_status: expectedStatus });
	});

	it('does not downgrade a concurrent SYNCED result to RETRYING', async () => {
		const row = seedEligible(sqlite, { syncStatus: 'QUEUED' });
		env.r2.get.mockResolvedValue(storedRaw(row.sourceKey));
		const message = queueMessage(bodyFor(row));
		const deliver = vi.fn(async () => {
			sqlite.prepare("UPDATE email SET stalwart_sync_status = 'SYNCED' WHERE email_id = 1").run();
			throw Object.assign(new Error('late timeout'), { code: 'BRIDGE_TIMEOUT' });
		});

		await consumeInboundBatch({ messages: [message] }, env, { deliver });

		expect(message.retry).toHaveBeenCalledOnce();
		expect(sqlite.prepare('SELECT stalwart_sync_status FROM email WHERE email_id = 1').get())
			.toEqual({ stalwart_sync_status: 'SYNCED' });
	});

	it('acks a successful delivery and records SYNCED', async () => {
		const row = seedEligible(sqlite, { syncStatus: 'QUEUED' });
		env.r2.get.mockResolvedValue(storedRaw(row.sourceKey));
		const deliver = vi.fn().mockResolvedValue({ duplicate: false });
		const message = queueMessage(bodyFor(row));

		await consumeInboundBatch({ messages: [message] }, env, { deliver });

		expect(deliver).toHaveBeenCalledOnce();
		expect(deliver).toHaveBeenCalledWith(env, expect.objectContaining({
			envelopeFrom: 'sender@example.com',
		}));
		expect(message.ack).toHaveBeenCalledOnce();
		expect(message.retry).not.toHaveBeenCalled();
		expect(sqlite.prepare('SELECT stalwart_sync_status FROM email WHERE email_id = 1').get())
			.toEqual({ stalwart_sync_status: 'SYNCED' });
	});

	it.each(['PENDING', 'BLOCKED_PRINCIPAL'])('recovers an eligible %s row', async (syncStatus) => {
		const row = seedEligible(sqlite, { syncStatus });

		await expect(recoverInboundSync(env)).resolves.toEqual({ recovered: 1, failed: 0 });

		expect(env.INBOUND_SYNC_QUEUE.send).toHaveBeenCalledWith(bodyFor(row));
		expect(sqlite.prepare('SELECT stalwart_sync_status FROM email WHERE email_id = 1').get())
			.toEqual({ stalwart_sync_status: 'QUEUED' });
	});

	it('re-enqueues an active-principal row falsely skipped as unmanaged domain', async () => {
		const row = seedEligible(sqlite, { syncStatus: 'SKIPPED' });
		sqlite.prepare("UPDATE email SET stalwart_sync_error = 'UNMANAGED_DOMAIN' WHERE email_id = ?")
			.run(row.emailId);

		await expect(recoverInboundSync(env)).resolves.toEqual({ recovered: 1, failed: 0 });

		expect(env.INBOUND_SYNC_QUEUE.send).toHaveBeenCalledWith(bodyFor(row));
		expect(sqlite.prepare('SELECT stalwart_sync_status FROM email WHERE email_id = ?').get(row.emailId))
			.toEqual({ stalwart_sync_status: 'QUEUED' });
	});

	it('does not recover an unmanaged skip without an active principal', async () => {
		const row = seedEligible(sqlite, { syncStatus: 'SKIPPED' });
		sqlite.prepare("UPDATE email SET stalwart_sync_error = 'UNMANAGED_DOMAIN' WHERE email_id = ?")
			.run(row.emailId);
		sqlite.prepare("UPDATE mail_principal_link SET actual_state = 'SUSPENDED' WHERE account_id = ?")
			.run(row.accountId);

		await expect(recoverInboundSync(env)).resolves.toEqual({ recovered: 0, failed: 0 });
		expect(env.INBOUND_SYNC_QUEUE.send).not.toHaveBeenCalled();
	});

	it('re-enqueues stale QUEUED rows without bypassing RETRYING/DLQ limits', async () => {
		const stale = seedEligible(sqlite, { syncStatus: 'QUEUED' });
		sqlite.prepare(`
			UPDATE email SET stalwart_sync_updated_at = datetime('now', '-16 minutes')
			WHERE email_id = ?
		`).run(stale.emailId);
		seedEligible(sqlite, {
			emailId: 2,
			rawKey: 'raw-mail/2026/09/source-2.eml',
			sourceKey: 'source-2',
			syncStatus: 'RETRYING',
		});
		sqlite.prepare(`
			UPDATE email SET stalwart_sync_updated_at = datetime('now', '-1 day')
			WHERE email_id = 2
		`).run();

		await expect(recoverInboundSync(env)).resolves.toEqual({ recovered: 1, failed: 0 });
		expect(env.INBOUND_SYNC_QUEUE.send).toHaveBeenCalledOnce();
		expect(env.INBOUND_SYNC_QUEUE.send).toHaveBeenCalledWith(bodyFor(stale));
	});

	it('acks an ordinary 4xx-style permanent failure and records FAILED', async () => {
		const row = seedEligible(sqlite, { syncStatus: 'QUEUED' });
		env.r2.get.mockResolvedValue(storedRaw(row.sourceKey));
		const deliver = vi.fn().mockRejectedValue(new PermanentBridgeError('BRIDGE_HTTP_400', 'bad request'));
		const message = queueMessage(bodyFor(row));

		await consumeInboundBatch({ messages: [message] }, env, { deliver });

		expect(message.ack).toHaveBeenCalledOnce();
		expect(message.retry).not.toHaveBeenCalled();
		expect(sqlite.prepare('SELECT stalwart_sync_status, stalwart_sync_error FROM email WHERE email_id = 1').get())
			.toEqual({ stalwart_sync_status: 'FAILED', stalwart_sync_error: 'BRIDGE_HTTP_400' });
	});

	it.each([
		['429', Object.assign(new Error('rate limited'), { code: 'BRIDGE_HTTP_429' })],
		['5xx', Object.assign(new Error('unavailable'), { code: 'BRIDGE_HTTP_503' })],
		['timeout', Object.assign(new Error('timed out'), { name: 'TimeoutError', code: 'BRIDGE_TIMEOUT' })],
	])('retries a transient %s failure and records RETRYING', async (_label, failure) => {
		const row = seedEligible(sqlite, { syncStatus: 'QUEUED' });
		env.r2.get.mockResolvedValue(storedRaw(row.sourceKey));
		const message = queueMessage(bodyFor(row));

		await consumeInboundBatch({ messages: [message] }, env, {
			deliver: vi.fn().mockRejectedValue(failure),
		});

		expect(message.retry).toHaveBeenCalledOnce();
		expect(message.ack).not.toHaveBeenCalled();
		expect(sqlite.prepare('SELECT stalwart_sync_status, stalwart_sync_error FROM email WHERE email_id = 1').get())
			.toEqual({ stalwart_sync_status: 'RETRYING', stalwart_sync_error: failure.code });
	});

	it('retries when the referenced R2 object is missing', async () => {
		const row = seedEligible(sqlite, { syncStatus: 'QUEUED' });
		env.r2.get.mockResolvedValue(null);
		const message = queueMessage(bodyFor(row));

		await consumeInboundBatch({ messages: [message] }, env, { deliver: vi.fn() });

		expect(message.retry).toHaveBeenCalledOnce();
		expect(message.ack).not.toHaveBeenCalled();
		expect(sqlite.prepare('SELECT stalwart_sync_status FROM email WHERE email_id = 1').get())
			.toEqual({ stalwart_sync_status: 'RETRYING' });
	});

	it('permanently fails and acks an R2 metadata mismatch', async () => {
		const row = seedEligible(sqlite, { syncStatus: 'QUEUED' });
		env.r2.get.mockResolvedValue(storedRaw('different-source'));
		const message = queueMessage(bodyFor(row));

		await consumeInboundBatch({ messages: [message] }, env, { deliver: vi.fn() });

		expect(message.ack).toHaveBeenCalledOnce();
		expect(message.retry).not.toHaveBeenCalled();
		expect(sqlite.prepare('SELECT stalwart_sync_status, stalwart_sync_error FROM email WHERE email_id = 1').get())
			.toEqual({
				stalwart_sync_status: 'FAILED',
				stalwart_sync_error: 'RAW_MIME_METADATA_MISMATCH',
			});
	});

	it('acks an already SYNCED message without reading R2 or calling Bridge', async () => {
		const row = seedEligible(sqlite, { syncStatus: 'SYNCED' });
		const deliver = vi.fn();
		const message = queueMessage(bodyFor(row));

		await consumeInboundBatch({ messages: [message] }, env, { deliver });

		expect(message.ack).toHaveBeenCalledOnce();
		expect(message.retry).not.toHaveBeenCalled();
		expect(env.r2.get).not.toHaveBeenCalled();
		expect(deliver).not.toHaveBeenCalled();
	});

	it.each(['FAILED', 'SKIPPED'])('acks terminal %s duplicates without delivering later', async (syncStatus) => {
		const row = seedEligible(sqlite, { syncStatus });
		const deliver = vi.fn();
		const message = queueMessage(bodyFor(row));

		await consumeInboundBatch({ messages: [message] }, env, { deliver });

		expect(message.ack).toHaveBeenCalledOnce();
		expect(message.retry).not.toHaveBeenCalled();
		expect(env.r2.get).not.toHaveBeenCalled();
		expect(deliver).not.toHaveBeenCalled();
		expect(sqlite.prepare('SELECT stalwart_sync_status FROM email WHERE email_id = 1').get())
			.toEqual({ stalwart_sync_status: syncStatus });
	});

	it('handles success and failure independently within the same batch', async () => {
		const first = seedEligible(sqlite, { syncStatus: 'QUEUED' });
		const second = seedEligible(sqlite, {
			emailId: 2,
			rawKey: 'raw-mail/2026/09/source-2.eml',
			sourceKey: 'source-2',
			syncStatus: 'QUEUED',
		});
		env.r2.get.mockImplementation(async key => (
			key === first.rawKey ? storedRaw(first.sourceKey) : null
		));
		const firstMessage = queueMessage(bodyFor(first));
		const secondMessage = queueMessage(bodyFor(second));

		await consumeInboundBatch({ messages: [firstMessage, secondMessage] }, env, {
			deliver: vi.fn().mockResolvedValue({}),
		});

		expect(firstMessage.ack).toHaveBeenCalledOnce();
		expect(firstMessage.retry).not.toHaveBeenCalled();
		expect(secondMessage.retry).toHaveBeenCalledOnce();
		expect(secondMessage.ack).not.toHaveBeenCalled();
		expect(sqlite.prepare('SELECT stalwart_sync_status FROM email WHERE email_id = 1').get())
			.toEqual({ stalwart_sync_status: 'SYNCED' });
		expect(sqlite.prepare('SELECT stalwart_sync_status FROM email WHERE email_id = 2').get())
			.toEqual({ stalwart_sync_status: 'RETRYING' });
	});
});
