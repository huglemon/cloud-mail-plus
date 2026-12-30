/**
 * [INPUT]: 依赖 better-sqlite3、test-db 的 D1 适配器、raw-send-api 路由、raw-send-service 与 emailEventService。
 * [OUTPUT]: 验证 Bridge raw-send 的 HMAC、幂等、单 Sent 归档、多收件人拆分与投递事件。
 * [POS]: 原始 MIME 发送边界的集成测试；与 MCP/REST 令牌边界相互独立。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createD1Adapter } from './helpers/test-db';
import app, { readRawMimeBody } from '../src/api/raw-send-api';
import {
	RAW_SEND_PATH,
	RawSendError,
	sendRawMime,
	verifyRawSendHmac,
} from '../src/service/raw-send-service';
import emailEventService from '../src/service/email-event-service';

const SECRET = 'raw-send-test-secret-with-at-least-32-bytes';
const FROM = 'owner@charcoalgo.com';
const TO = 'recipient@example.net';

function rawMime({ from = FROM, extraFrom = '', body = 'hello', messageId = '<local-1@charcoalgo.com>' } = {}) {
	return new TextEncoder().encode([
		`From: Owner <${from}>`,
		extraFrom,
		`To: ${TO}`,
		'Subject: Raw attachment test',
		`Message-ID: ${messageId}`,
		'MIME-Version: 1.0',
		'X-Custom-Trace: keep-me',
		'Content-Type: multipart/mixed; boundary="x"',
		'',
		'--x',
		'Content-Type: text/plain; charset=utf-8',
		'',
		body,
		'--x',
		'Content-Type: application/octet-stream',
		'Content-Disposition: attachment; filename="test.bin"',
		'Content-Transfer-Encoding: base64',
		'',
		'AP8Q',
		'--x--',
	].filter(Boolean).join('\r\n'));
}

function createBucket() {
	const objects = new Map();
	return {
		objects,
		head: vi.fn(async key => objects.get(key)?.metadata || null),
		put: vi.fn(async (key, body, options) => {
			const bytes = new Uint8Array(await new Response(body).arrayBuffer());
			objects.set(key, {
				bytes,
				metadata: { ...options, size: bytes.byteLength },
			});
		}),
	};
}

function createFixture() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE user (user_id INTEGER PRIMARY KEY, status INTEGER NOT NULL, is_del INTEGER NOT NULL);
		CREATE TABLE account (
			account_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, email TEXT NOT NULL,
			status INTEGER NOT NULL DEFAULT 0, is_del INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE mail_principal_link (
			account_id INTEGER PRIMARY KEY, desired_state TEXT NOT NULL, actual_state TEXT NOT NULL
		);
		CREATE TABLE attachments (
			att_id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_id INTEGER NOT NULL, email_id INTEGER NOT NULL, account_id INTEGER NOT NULL,
			key TEXT NOT NULL, filename TEXT, mime_type TEXT, size INTEGER,
			status INTEGER NOT NULL DEFAULT 0, type INTEGER NOT NULL DEFAULT 0,
			disposition TEXT, related TEXT, content_id TEXT, mime_part_index INTEGER,
			encoding TEXT, create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		);
		CREATE TABLE email (
			email_id INTEGER PRIMARY KEY AUTOINCREMENT, send_email TEXT, name TEXT,
			account_id INTEGER NOT NULL, user_id INTEGER NOT NULL, subject TEXT, text TEXT,
			content TEXT, cc TEXT DEFAULT '[]', bcc TEXT DEFAULT '[]', recipient TEXT,
			to_email TEXT NOT NULL DEFAULT '', message_id TEXT DEFAULT '',
			to_name TEXT NOT NULL DEFAULT '', in_reply_to TEXT DEFAULT '', relation TEXT DEFAULT '',
			envelope_from TEXT NOT NULL DEFAULT '', type INTEGER NOT NULL DEFAULT 0,
			status INTEGER NOT NULL DEFAULT 0, raw_key TEXT, source_key TEXT UNIQUE,
			resend_email_id TEXT, message TEXT, unread INTEGER NOT NULL DEFAULT 0,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			ai_metadata TEXT NOT NULL DEFAULT '',
			ingest_state TEXT NOT NULL DEFAULT 'LEGACY',
			stalwart_sync_status TEXT NOT NULL DEFAULT 'NOT_QUEUED',
			stalwart_sync_error TEXT NOT NULL DEFAULT '',
			stalwart_sync_updated_at TEXT NOT NULL DEFAULT '1970-01-01 00:00:00',
			post_receive_state TEXT NOT NULL DEFAULT 'LEGACY',
			post_receive_updated_at TEXT NOT NULL DEFAULT '1970-01-01 00:00:00',
			is_del INTEGER NOT NULL DEFAULT 0
		);
		INSERT INTO user (user_id, status, is_del) VALUES (7, 0, 0);
		INSERT INTO account (account_id, user_id, email) VALUES (12, 7, '${FROM}');
		INSERT INTO mail_principal_link (account_id, desired_state, actual_state)
			VALUES (12, 'ACTIVE', 'ACTIVE');
	`);
	const bucket = createBucket();
	const EMAIL = { send: vi.fn(async () => ({ messageId: 'cf-message-1' })) };
	return {
		sqlite,
		env: {
			db: createD1Adapter(sqlite),
			r2: bucket,
			kv: {
				get: vi.fn(async () => ({ emailPrefixFilter: '' })),
				put: vi.fn(),
			},
			domain: ['charcoalgo.com'],
			EMAIL,
			MAIL_BRIDGE_HMAC_KEY: SECRET,
		},
		bucket,
		EMAIL,
	};
}

function signedHeaders(raw, {
	timestamp = Math.floor(Date.now() / 1000),
	nonce = randomUUID(),
	envelopeFrom = FROM,
	recipient = TO,
	idempotencyKey = 'smtp:message-1:rcpt-1',
} = {}) {
	const bodyHash = createHash('sha256').update(raw).digest('hex');
	const metadataHash = createHash('sha256')
		.update(`${envelopeFrom.trim().toLowerCase()}\n${recipient.trim().toLowerCase()}\n${idempotencyKey.trim()}`)
		.digest('hex');
	const canonical = ['POST', RAW_SEND_PATH, String(timestamp), nonce, bodyHash, metadataHash].join('\n');
	return new Headers({
		'content-type': 'message/rfc822',
		'x-bridge-timestamp': String(timestamp),
		'x-bridge-nonce': nonce,
		'x-bridge-content-sha256': bodyHash,
		'x-bridge-signature': createHmac('sha256', SECRET).update(canonical).digest('hex'),
		'x-idempotency-key': idempotencyKey,
		'x-envelope-from': envelopeFrom,
		'x-envelope-recipient': recipient,
	});
}

describe.sequential('Bridge raw-send Worker API', () => {
	let fixture;

	beforeEach(() => {
		fixture = createFixture();
	});

	afterEach(() => {
		fixture.sqlite.close();
		vi.restoreAllMocks();
	});

	it('verifies exact-body HMAC and rejects a replayed nonce', async () => {
		const raw = rawMime();
		const headers = signedHeaders(raw, { timestamp: 1_788_400_000, nonce: 'fixed-nonce' });
		await expect(verifyRawSendHmac({
			env: fixture.env, headers, rawMime: raw, now: () => 1_788_400_000_000,
		})).resolves.toEqual({
			envelopeFrom: FROM,
			recipients: [TO],
			idempotencyKey: 'smtp:message-1:rcpt-1',
		});
		await expect(verifyRawSendHmac({
			env: fixture.env, headers, rawMime: raw, now: () => 1_788_400_000_000,
		})).rejects.toMatchObject({ code: 'RAW_SEND_REPLAY', status: 409 });
	});

	it('does not accept the general External API key in place of Bridge HMAC', async () => {
		const response = await app.request('/external/send-raw', {
			method: 'POST',
			headers: { 'content-type': 'message/rfc822', 'x-api-key': 'general-key' },
			body: rawMime(),
		}, fixture.env);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: 400 });
		expect(fixture.EMAIL.send).not.toHaveBeenCalled();
	});

	it.each([
		['x-envelope-from', 'attacker@charcoalgo.com'],
		['x-envelope-recipient', 'other@example.net'],
		['x-idempotency-key', 'smtp:message-1:tampered'],
	])('rejects a signed request when %s is changed', async (header, tamperedValue) => {
		const raw = rawMime();
		const headers = signedHeaders(raw);
		headers.set(header, tamperedValue);
		const response = await app.request('/external/send-raw', {
			method: 'POST', headers, body: raw,
		}, fixture.env);

		expect(response.status).toBe(401);
		expect(fixture.EMAIL.send).not.toHaveBeenCalled();
		expect(fixture.bucket.put).not.toHaveBeenCalled();
	});

	it('rejects an oversized Content-Length before reading the stream', async () => {
		const cancel = vi.fn();
		const read = vi.fn();
		const request = {
			headers: new Headers({ 'content-length': '5' }),
			body: { getReader: () => ({ read, cancel, releaseLock: vi.fn() }) },
		};

		await expect(readRawMimeBody(request, 4))
			.rejects.toMatchObject({ code: 'RAW_SEND_BODY_SIZE', status: 413 });
		expect(read).not.toHaveBeenCalled();
		expect(cancel).not.toHaveBeenCalled();
	});

	it('stops an unbounded stream once its bytes exceed the configured limit', async () => {
		const cancel = vi.fn();
		const releaseLock = vi.fn();
		const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])];
		const read = vi.fn(async () => (
			chunks.length > 0 ? { done: false, value: chunks.shift() } : { done: true }
		));
		const request = {
			headers: new Headers(),
			body: { getReader: () => ({ read, cancel, releaseLock }) },
		};

		await expect(readRawMimeBody(request, 4))
			.rejects.toMatchObject({ code: 'RAW_SEND_BODY_SIZE', status: 413 });
		expect(read).toHaveBeenCalledTimes(2);
		expect(cancel).toHaveBeenCalledOnce();
		expect(releaseLock).toHaveBeenCalledOnce();
	});

	it('preserves exact MIME bytes, sends once, and archives one Sent row', async () => {
		const raw = rawMime();
		const result = await sendRawMime({
			env: fixture.env,
			rawMime: raw,
			envelopeFrom: FROM,
			recipients: [TO],
			idempotencyKey: 'smtp:message-1:rcpt-1',
		});

		expect(result).toMatchObject({ duplicate: false, state: 'SENT', acceptedCount: 1, failedCount: 0 });
		expect(fixture.EMAIL.send).toHaveBeenCalledOnce();
		const sentMessage = fixture.EMAIL.send.mock.calls[0][0];
		const sentBytes = new Uint8Array(await new Response(sentMessage.raw).arrayBuffer());
		expect(Array.from(sentBytes)).toEqual(Array.from(raw));
		expect(new TextDecoder().decode(sentBytes)).toContain('X-Custom-Trace: keep-me');
		expect(new TextDecoder().decode(sentBytes)).toContain('AP8Q');
		expect(fixture.bucket.put).toHaveBeenCalledTimes(2);
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM email').get()).toEqual({ count: 1 });
		const archived = fixture.sqlite.prepare('SELECT type, status, raw_key, source_key FROM email').get();
		expect(archived).toMatchObject({ type: 1, status: 1 });
		expect(archived.raw_key).toMatch(/^raw-mail\//);
		expect(archived.source_key).toMatch(/^outbound:/);
	});

	it('preserves reply headers in the Sent archive', async () => {
		await sendRawMime({
			env: fixture.env,
			rawMime: rawMime({ extraFrom: 'In-Reply-To: <parent@test>\r\nReferences: <root@test> <parent@test>' }),
			envelopeFrom: FROM,
			recipients: [TO],
			idempotencyKey: 'smtp:reply:rcpt-1',
		});
		expect(fixture.sqlite.prepare('SELECT in_reply_to, relation FROM email').get())
			.toEqual({ in_reply_to: '<parent@test>', relation: '<root@test> <parent@test>' });
	});

	it('treats an identical retry as duplicate without sending or archiving twice', async () => {
		const input = {
			env: fixture.env,
			rawMime: rawMime(),
			envelopeFrom: FROM,
			recipients: [TO],
			idempotencyKey: 'smtp:message-1:rcpt-1',
		};
		await sendRawMime(input);
		await expect(sendRawMime(input)).resolves.toMatchObject({ duplicate: true, state: 'SENT' });
		expect(fixture.EMAIL.send).toHaveBeenCalledOnce();
		expect(fixture.bucket.put).toHaveBeenCalledTimes(2);
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM email').get()).toEqual({ count: 1 });
	});

	it('archives one Sent row when one SMTP message is split across recipients', async () => {
		const raw = rawMime();
		fixture.EMAIL.send
			.mockResolvedValueOnce({ messageId: 'cf-message-recipient-1' })
			.mockResolvedValueOnce({ messageId: 'cf-message-recipient-2' });
		await Promise.all([
			sendRawMime({
				env: fixture.env, rawMime: raw, envelopeFrom: FROM,
				recipients: [TO], idempotencyKey: 'smtp:multi:recipient-1',
			}),
			sendRawMime({
				env: fixture.env, rawMime: raw, envelopeFrom: FROM,
				recipients: ['second@example.net'], idempotencyKey: 'smtp:multi:recipient-2',
			}),
		]);

		expect(fixture.EMAIL.send).toHaveBeenCalledTimes(2);
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM raw_send_delivery').get())
			.toEqual({ count: 2 });
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM email').get())
			.toEqual({ count: 1 });
		const linked = fixture.sqlite.prepare('SELECT COUNT(DISTINCT email_id) AS count FROM raw_send_delivery').get();
		expect(linked).toEqual({ count: 1 });
		const archivedRecipients = JSON.parse(fixture.sqlite.prepare('SELECT recipient FROM email').get().recipient)
			.map(item => item.address).sort();
		expect(archivedRecipients).toEqual([TO, 'second@example.net'].sort());
		const providerRows = fixture.sqlite.prepare(`SELECT provider_message_id, recipient, email_id
			FROM outbound_message_id ORDER BY recipient`).all();
		expect(providerRows).toHaveLength(2);
		expect(providerRows.map(row => row.recipient).sort())
			.toEqual([TO, 'second@example.net'].sort());
		expect(new Set(providerRows.map(row => row.provider_message_id)))
			.toEqual(new Set(['cf-message-recipient-1', 'cf-message-recipient-2']));
		expect(providerRows.every(row => row.email_id === 1)).toBe(true);
		const archived = fixture.sqlite.prepare('SELECT message_id FROM email WHERE email_id = 1').get();
		const secondary = fixture.sqlite.prepare(`SELECT provider_message_id, recipient
			FROM outbound_message_id WHERE provider_message_id <> ? LIMIT 1`)
			.get(archived.message_id);
		await expect(emailEventService.applyEvent(fixture.env, {
			type: 'cf.email.sending.message.delivered',
			payload: { messageId: `<${secondary.provider_message_id}>`, recipient: secondary.recipient },
		})).resolves.toBe('applied:message.delivered:emailId=1');
	});

	it('rejects a reused idempotency key with different MIME before creating another R2 object', async () => {
		const base = {
			env: fixture.env,
			envelopeFrom: FROM,
			recipients: [TO],
			idempotencyKey: 'smtp:conflict:rcpt-1',
		};
		await sendRawMime({ ...base, rawMime: rawMime({ body: 'first body' }) });
		await expect(sendRawMime({ ...base, rawMime: rawMime({ body: 'different body' }) }))
			.rejects.toMatchObject({ code: 'RAW_SEND_IDEMPOTENCY_CONFLICT', status: 409 });
		expect(fixture.bucket.put).toHaveBeenCalledTimes(2);
		expect(fixture.bucket.objects.size).toBe(2);
		expect(fixture.EMAIL.send).toHaveBeenCalledOnce();
	});

	it('rejects spoofed, duplicate, grouped, malformed, and multiple From before side effects', async () => {
		const variants = [
			rawMime({ from: 'spoof@example.net' }),
			rawMime({ extraFrom: `From: ${FROM}` }),
			rawMime({ from: `Group: ${FROM};` }),
			new TextEncoder().encode('Subject: missing from\r\n\r\nbody'),
			rawMime({ from: `${FROM}, other@charcoalgo.com` }),
		];
		for (const [index, raw] of variants.entries()) {
			await expect(sendRawMime({
				env: fixture.env,
				rawMime: raw,
				envelopeFrom: FROM,
				recipients: [TO],
				idempotencyKey: `invalid:${index}`,
			})).rejects.toBeInstanceOf(RawSendError);
		}
		expect(fixture.bucket.put).not.toHaveBeenCalled();
		expect(fixture.EMAIL.send).not.toHaveBeenCalled();
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM raw_send_delivery').get()).toEqual({ count: 0 });
	});

	it('enforces a one-recipient atomic boundary before storage or delivery', async () => {
		await expect(sendRawMime({
			env: fixture.env,
			rawMime: rawMime(),
			envelopeFrom: FROM,
			recipients: [TO, 'second@example.net'],
			idempotencyKey: 'smtp:message-1:multi',
		})).rejects.toMatchObject({ code: 'RAW_SEND_SINGLE_RECIPIENT_REQUIRED' });
		expect(fixture.bucket.put).not.toHaveBeenCalled();
		expect(fixture.EMAIL.send).not.toHaveBeenCalled();
	});

	it('never automatically retries an unknown Cloudflare outcome', async () => {
		fixture.EMAIL.send.mockRejectedValue(new Error('sensitive provider failure'));
		const input = {
			env: fixture.env,
			rawMime: rawMime(),
			envelopeFrom: FROM,
			recipients: [TO],
			idempotencyKey: 'smtp:unknown:rcpt-1',
		};
		await expect(sendRawMime(input)).rejects.toMatchObject({ code: 'RAW_SEND_DELIVERY_UNKNOWN', retryable: false });
		await expect(sendRawMime(input)).rejects.toMatchObject({ code: 'RAW_SEND_OUTCOME_UNKNOWN', retryable: false });
		expect(fixture.EMAIL.send).toHaveBeenCalledOnce();
		expect(fixture.sqlite.prepare('SELECT state FROM raw_send_delivery').get()).toEqual({ state: 'UNKNOWN' });
	});

	it('safely retries the same request when R2 failed before any delivery', async () => {
		fixture.bucket.put.mockRejectedValueOnce(new Error('storage unavailable'));
		const input = {
			env: fixture.env,
			rawMime: rawMime(),
			envelopeFrom: FROM,
			recipients: [TO],
			idempotencyKey: 'smtp:r2-recovery:recipient-1',
		};

		await expect(sendRawMime(input)).rejects.toMatchObject({
			code: 'RAW_SEND_STORAGE_UNAVAILABLE', status: 503, retryable: true,
		});
		expect(fixture.EMAIL.send).not.toHaveBeenCalled();
		expect(fixture.sqlite.prepare('SELECT state FROM raw_send_delivery').get())
			.toEqual({ state: 'PREPARE_FAILED' });

		await expect(sendRawMime(input)).resolves.toMatchObject({ state: 'SENT' });
		expect(fixture.EMAIL.send).toHaveBeenCalledOnce();
	});

	it('serves a signed request over the dedicated route with no-store response headers', async () => {
		const raw = rawMime();
		const response = await app.request('/external/send-raw', {
			method: 'POST', headers: signedHeaders(raw), body: raw,
		}, fixture.env);
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store, private');
		expect(await response.json()).toMatchObject({
			code: 200,
			data: { duplicate: false, state: 'SENT', acceptedCount: 1 },
		});
	});

	it('returns a stable machine-readable code for idempotency conflicts', async () => {
		const raw = rawMime({ body: 'first' });
		const idempotencyKey = 'smtp:http-conflict:recipient-1';
		await sendRawMime({
			env: fixture.env, rawMime: raw, envelopeFrom: FROM,
			recipients: [TO], idempotencyKey,
		});
		const changed = rawMime({ body: 'changed' });
		const response = await app.request('/external/send-raw', {
			method: 'POST', headers: signedHeaders(changed, { idempotencyKey }), body: changed,
		}, fixture.env);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			code: 409, error: 'RAW_SEND_IDEMPOTENCY_CONFLICT',
		});
	});
});
