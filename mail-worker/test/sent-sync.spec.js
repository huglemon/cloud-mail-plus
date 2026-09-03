import { createHash, createHmac } from 'node:crypto';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import { buildRawMime, syncToStalwartSent } from '../src/service/cf-email-service';
import { syncResendSentCopy } from '../src/api/external-api';
import { createD1Adapter } from './helpers/test-db';
import {
	consumeSentSyncBatch,
	enqueueSentSync,
	ensureSentSyncSchema,
	recoverSentSync,
} from '../src/service/sent-sync-outbox-service';

const SECRET = 'sent-sync-test-secret-with-at-least-32-bytes';
const RAW = new TextEncoder().encode([
	'From: Owner <owner@charcoalgo.com>',
	'To: recipient@example.net',
	'Subject: Exact bytes',
	'X-Custom-Header: preserve-me',
	'',
	'body\u0000with-binary',
].join('\r\n'));

function env(overrides = {}) {
	return {
		MAIL_BRIDGE_URL: 'https://bridge.example.test',
		MAIL_BRIDGE_HMAC_KEY: SECRET,
		MAIL_BRIDGE_TIMEOUT_MS: 1000,
		...overrides,
	};
}

function options(fetchImpl, overrides = {}) {
	let nonce = 0;
	return {
		fetchImpl,
		now: () => 1_788_400_000_123,
		randomUUID: () => `nonce-${++nonce}`,
		wait: vi.fn(async () => {}),
		...overrides,
	};
}

describe('Web send to Stalwart Sent synchronization', () => {
	it('posts exact MIME bytes with HMAC and no legacy API key', async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ duplicate: false }), { status: 200 }));
		const result = await syncToStalwartSent(
			env(), 'Owner@CharcoalGo.COM', RAW, options(fetchImpl),
		);

		expect(result).toMatchObject({ attempts: 1 });
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe('https://bridge.example.test/v1/sent-append');
		expect(init.redirect).toBe('manual');
		expect(Array.from(init.body)).toEqual(Array.from(RAW));
		expect(init.headers).not.toHaveProperty('x-api-key');
		expect(init.headers).toMatchObject({
			'content-type': 'message/rfc822',
			'x-bridge-timestamp': '1788400000',
			'x-bridge-nonce': 'nonce-1',
			'x-mail-account': 'owner@charcoalgo.com',
		});
		const bodyHash = createHash('sha256').update(RAW).digest('hex');
		const canonical = ['POST', '/v1/sent-append', '1788400000', 'nonce-1', bodyHash].join('\n');
		expect(init.headers['x-bridge-content-sha256']).toBe(bodyHash);
		expect(init.headers['x-bridge-signature']).toBe(
			createHmac('sha256', SECRET).update(canonical).digest('hex'),
		);
		expect(init.headers['x-idempotency-key']).toBe(result.idempotencyKey);
	});

	it('retries retryable statuses with one stable idempotency key and fresh nonces', async () => {
		const fetchImpl = vi.fn()
			.mockResolvedValueOnce(new Response('{}', { status: 503 }))
			.mockResolvedValueOnce(new Response('{}', { status: 429 }))
			.mockResolvedValueOnce(new Response('{}', { status: 200 }));
		const opts = options(fetchImpl);

		await expect(syncToStalwartSent(env(), 'owner@charcoalgo.com', RAW, opts))
			.resolves.toMatchObject({ attempts: 3 });
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		expect(fetchImpl.mock.calls.map(call => call[1].headers['x-bridge-nonce']))
			.toEqual(['nonce-1', 'nonce-2', 'nonce-3']);
		expect(new Set(fetchImpl.mock.calls.map(call => call[1].headers['x-idempotency-key'])).size).toBe(1);
		expect(opts.wait).toHaveBeenCalledTimes(2);
	});

	it('does not retry a permanent Bridge rejection', async () => {
		const fetchImpl = vi.fn(async () => new Response('do not expose this body', { status: 401 }));
		const error = await syncToStalwartSent(env(), 'owner@charcoalgo.com', RAW, options(fetchImpl))
			.catch(value => value);
		expect(error).toMatchObject({ code: 'BRIDGE_HTTP_401', retryable: false });
		expect(error.message).not.toContain('do not expose');
		expect(fetchImpl).toHaveBeenCalledOnce();
	});

	it('aborts timed-out attempts and keeps the error free of MIME and credentials', async () => {
		const fetchImpl = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
			signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
		}));
		const error = await syncToStalwartSent(
			env({ MAIL_BRIDGE_TIMEOUT_MS: 5, MAIL_BRIDGE_SENT_ATTEMPTS: 1 }),
			'owner@charcoalgo.com', RAW, options(fetchImpl),
		).catch(value => value);
		expect(error).toMatchObject({ code: 'BRIDGE_TIMEOUT', retryable: true });
		expect(error.message).not.toContain(SECRET);
		expect(error.message).not.toContain('preserve-me');
	});

	it('derives a stable idempotency key from account and exact MIME', async () => {
		const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
		const first = await syncToStalwartSent(env(), 'owner@charcoalgo.com', RAW, options(fetchImpl));
		const second = await syncToStalwartSent(env(), 'OWNER@CHARCOALGO.COM', RAW, options(fetchImpl));
		const changed = await syncToStalwartSent(
			env(), 'owner@charcoalgo.com', new TextEncoder().encode('From: owner@charcoalgo.com\r\n\r\nchanged'), options(fetchImpl),
		);
		expect(first.idempotencyKey).toBe(second.idempotencyKey);
		expect(changed.idempotencyKey).not.toBe(first.idempotencyKey);
	});

	it('builds a MIME archive containing attachments and caller headers', () => {
		const mime = buildRawMime({
			from: 'owner@charcoalgo.com',
			to: ['recipient@example.net'],
			subject: 'archive',
			text: 'body',
			headers: { 'X-Custom-Header': 'keep-me' },
			attachments: [{ filename: 'binary.dat', contentType: 'application/octet-stream', content: 'AP8Q' }],
		});
		expect(mime).toContain('X-Custom-Header: keep-me');
		expect(mime).toContain('filename="binary.dat"');
		expect(mime).toContain('AP8Q');
	});

	it('forces the Resend path through a real enqueue call instead of optional no-op', async () => {
		const enqueue = vi.fn(async () => ({ enqueued: true }));
		await expect(syncResendSentCopy({}, 'owner@charcoalgo.com', {
			from: 'owner@charcoalgo.com',
			to: ['recipient@example.net'],
			subject: 'resend archive',
			text: 'resend body',
		}, { enqueue, deliver: vi.fn() })).resolves.toEqual({ enqueued: true });
		expect(enqueue).toHaveBeenCalledOnce();
		const [, payload] = enqueue.mock.calls[0];
		expect(payload.account).toBe('owner@charcoalgo.com');
		expect(payload.rawMime).toContain('Subject: resend archive');
	});
});

function outboxFixture() {
	const sqlite = new Database(':memory:');
	const objects = new Map();
	const r2 = {
		head: vi.fn(async key => objects.get(key)?.metadata || null),
		put: vi.fn(async (key, body, options) => {
			const bytes = new Uint8Array(await new Response(body).arrayBuffer());
			objects.set(key, { bytes, metadata: { ...options, size: bytes.byteLength } });
		}),
		get: vi.fn(async key => {
			const object = objects.get(key);
			if (!object) return null;
			return {
				customMetadata: object.metadata.customMetadata,
				arrayBuffer: async () => object.bytes.buffer.slice(
					object.bytes.byteOffset,
					object.bytes.byteOffset + object.bytes.byteLength,
				),
			};
		}),
	};
	return {
		sqlite,
		env: {
			db: createD1Adapter(sqlite),
			r2,
			SENT_SYNC_QUEUE: { send: vi.fn(async () => {}) },
		},
	};
}

describe('persistent Sent synchronization outbox', () => {
	it('adds lease columns to an existing outbox table', async () => {
		const fixture = outboxFixture();
		try {
			fixture.sqlite.exec(`CREATE TABLE sent_sync_outbox (
				idempotency_key TEXT PRIMARY KEY,
				account_email TEXT NOT NULL,
				raw_key TEXT NOT NULL,
				source_key TEXT NOT NULL,
				status TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				last_error TEXT NOT NULL DEFAULT '',
				create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
				update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
			)`);
			await ensureSentSyncSchema(fixture.env.db);
			const columns = fixture.sqlite.prepare('PRAGMA table_info(sent_sync_outbox)').all().map(row => row.name);
			expect(columns).toContain('lease_token');
			expect(columns).toContain('lease_until');
		} finally {
			fixture.sqlite.close();
		}
	});

	it('stores MIME in R2 and enqueues metadata only', async () => {
		const fixture = outboxFixture();
		try {
			const queued = await enqueueSentSync(fixture.env, {
				account: 'owner@charcoalgo.com', rawMime: RAW,
			}, { deliver: vi.fn() });
			expect(queued.enqueued).toBe(true);
			const payload = fixture.env.SENT_SYNC_QUEUE.send.mock.calls[0][0];
			expect(Object.keys(payload).sort()).toEqual([
				'account', 'idempotencyKey', 'rawKey', 'sourceKey', 'version',
			].sort());
			expect(payload).not.toHaveProperty('rawMime');
			expect(JSON.stringify(payload)).not.toContain('preserve-me');
			expect(fixture.sqlite.prepare('SELECT status FROM sent_sync_outbox').get())
				.toEqual({ status: 'QUEUED' });
		} finally {
			fixture.sqlite.close();
		}
	});

	it('consumes the R2 object once and marks the outbox row synced', async () => {
		const fixture = outboxFixture();
		try {
			const queued = await enqueueSentSync(fixture.env, {
				account: 'owner@charcoalgo.com', rawMime: RAW,
			}, { deliver: vi.fn() });
			const deliver = vi.fn(async () => ({ attempts: 1 }));
			const message = { body: queued.message, ack: vi.fn(), retry: vi.fn() };
			await consumeSentSyncBatch({ messages: [message] }, fixture.env, { deliver });
			expect(deliver).toHaveBeenCalledOnce();
			expect(Array.from(new Uint8Array(deliver.mock.calls[0][2]))).toEqual(Array.from(RAW));
			expect(deliver.mock.calls[0][3]).toEqual({ idempotencyKey: queued.message.idempotencyKey });
			expect(message.ack).toHaveBeenCalledOnce();
			expect(message.retry).not.toHaveBeenCalled();
			expect(fixture.sqlite.prepare('SELECT status FROM sent_sync_outbox').get())
				.toEqual({ status: 'SYNCED' });
		} finally {
			fixture.sqlite.close();
		}
	});

	it('marks retryable failures and recovery re-enqueues the same metadata', async () => {
		const fixture = outboxFixture();
		try {
			const queued = await enqueueSentSync(fixture.env, {
				account: 'owner@charcoalgo.com', rawMime: RAW,
			}, { deliver: vi.fn() });
			const message = { body: queued.message, ack: vi.fn(), retry: vi.fn() };
			await consumeSentSyncBatch({ messages: [message] }, fixture.env, {
				deliver: vi.fn(async () => { throw Object.assign(new Error('private'), { code: 'BRIDGE_TIMEOUT', retryable: true }); }),
			});
			expect(message.retry).toHaveBeenCalledOnce();
			expect(fixture.sqlite.prepare('SELECT status, last_error FROM sent_sync_outbox').get())
				.toEqual({ status: 'RETRYING', last_error: 'BRIDGE_TIMEOUT' });
			fixture.env.SENT_SYNC_QUEUE.send.mockClear();
			await expect(recoverSentSync(fixture.env)).resolves.toEqual({ recovered: 1, failed: 0 });
			expect(fixture.env.SENT_SYNC_QUEUE.send).toHaveBeenCalledWith(queued.message);
		} finally {
			fixture.sqlite.close();
		}
	});

	it('atomically leases concurrent deliveries and preserves the synced terminal state', async () => {
		const fixture = outboxFixture();
		try {
			const queued = await enqueueSentSync(fixture.env, {
				account: 'owner@charcoalgo.com', rawMime: RAW,
			}, { deliver: vi.fn() });
			let releaseDelivery;
			const deliveryStarted = new Promise(resolve => {
				releaseDelivery = resolve;
			});
			let markStarted;
			const started = new Promise(resolve => {
				markStarted = resolve;
			});
			const deliver = vi.fn(async () => {
				markStarted();
				await deliveryStarted;
			});
			const first = { body: queued.message, ack: vi.fn(), retry: vi.fn() };
			const duplicate = { body: queued.message, ack: vi.fn(), retry: vi.fn() };

			const firstRun = consumeSentSyncBatch({ messages: [first] }, fixture.env, { deliver });
			await started;
			await consumeSentSyncBatch({ messages: [duplicate] }, fixture.env, { deliver });
			expect(deliver).toHaveBeenCalledOnce();
			expect(duplicate.retry).toHaveBeenCalledOnce();

			releaseDelivery();
			await firstRun;
			expect(first.ack).toHaveBeenCalledOnce();
			expect(fixture.sqlite.prepare(`SELECT status, attempts, lease_token, lease_until
				FROM sent_sync_outbox`).get()).toEqual({
				status: 'SYNCED', attempts: 1, lease_token: null, lease_until: null,
			});

			// 晚到的重复消息只能确认终态，不能再次投递或覆盖 SYNCED。
			await consumeSentSyncBatch({ messages: [duplicate] }, fixture.env, {
				deliver: vi.fn(async () => { throw new Error('late failure'); }),
			});
			expect(fixture.sqlite.prepare('SELECT status FROM sent_sync_outbox').get())
				.toEqual({ status: 'SYNCED' });
		} finally {
			fixture.sqlite.close();
		}
	});

	it('re-enqueues an expired processing lease for recovery', async () => {
		const fixture = outboxFixture();
		try {
			const queued = await enqueueSentSync(fixture.env, {
				account: 'owner@charcoalgo.com', rawMime: RAW,
			}, { deliver: vi.fn() });
			fixture.sqlite.prepare(`UPDATE sent_sync_outbox
				SET status = 'PROCESSING', lease_token = 'expired', lease_until = ?`)
				.run(Date.now() - 1);
			fixture.env.SENT_SYNC_QUEUE.send.mockClear();
			await expect(recoverSentSync(fixture.env)).resolves.toEqual({ recovered: 1, failed: 0 });
			expect(fixture.env.SENT_SYNC_QUEUE.send).toHaveBeenCalledWith(queued.message);
		} finally {
			fixture.sqlite.close();
		}
	});
});
