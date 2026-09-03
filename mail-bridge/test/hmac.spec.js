import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	HmacVerificationError,
	buildCanonicalRequest,
	createHmacSignature,
	sha256Body,
	verifyHmacRequest,
} from '../src/security/hmac.js';
import { IdempotencyStore } from '../src/security/idempotency-store.js';

const SECRET = 'test-only-secret-with-enough-entropy';
const NOW = Date.parse('2026-09-03T08:00:00.000Z');

function signedRequest(overrides = {}) {
	const request = {
		method: 'POST',
		path: '/v1/principals/ensure?source=worker',
		timestamp: String(Math.floor(NOW / 1_000)),
		nonce: 'nonce-0001',
		body: Buffer.from('{"email":"owner@charcoalgo.com"}'),
		...overrides,
	};
	request.bodyHash = sha256Body(request.body);
	request.signature = createHmacSignature({ secret: SECRET, ...request });
	return request;
}

describe('Mail Bridge HMAC', () => {
	it('signs the exact METHOD, PATH, TIMESTAMP, NONCE and SHA256(BODY) contract', () => {
		const request = signedRequest();
		const expectedHash = createHash('sha256').update(request.body).digest('hex');

		expect(buildCanonicalRequest({ ...request, bodyHash: expectedHash })).toBe([
			'POST',
			'/v1/principals/ensure?source=worker',
			request.timestamp,
			'nonce-0001',
			expectedHash,
		].join('\n'));
		expect(request.signature).toMatch(/^[a-f0-9]{64}$/);
	});

	it('accepts a valid request once', () => {
		const nonceStore = new IdempotencyStore({ ttlMs: 300_000, now: () => NOW });

		expect(verifyHmacRequest({
			secret: SECRET,
			nonceStore,
			now: NOW,
			...signedRequest(),
		})).toMatchObject({ ok: true, bodyHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
	});

	it('rejects timestamps outside the five-minute window', () => {
		const nonceStore = new IdempotencyStore({ now: () => NOW });
		const request = signedRequest({ timestamp: String(Math.floor((NOW - 300_001) / 1_000)) });

		expect(() => verifyHmacRequest({
			secret: SECRET,
			nonceStore,
			now: NOW,
			...request,
		})).toThrowError(expect.objectContaining({ code: 'TIMESTAMP_OUT_OF_WINDOW' }));
	});

	it('rejects a nonce replay without extending its lifetime', () => {
		const nonceStore = new IdempotencyStore({ ttlMs: 300_000, now: () => NOW });
		const request = signedRequest();
		verifyHmacRequest({ secret: SECRET, nonceStore, now: NOW, ...request });

		expect(() => verifyHmacRequest({
			secret: SECRET,
			nonceStore,
			now: NOW + 1_000,
			...request,
		})).toThrowError(expect.objectContaining({ code: 'NONCE_REPLAY' }));
		expect(nonceStore.expiresAt(request.nonce)).toBe(NOW + 300_000);
	});

	it('rejects a body hash that does not match the received raw body', () => {
		const nonceStore = new IdempotencyStore({ now: () => NOW });
		const request = signedRequest();
		request.body = Buffer.from('{"email":"attacker@example.com"}');

		expect(() => verifyHmacRequest({
			secret: SECRET,
			nonceStore,
			now: NOW,
			...request,
		})).toThrowError(expect.objectContaining({ code: 'BODY_HASH_MISMATCH' }));
		expect(nonceStore.has(request.nonce)).toBe(false);
	});

	it('rejects an invalid signature using the constant-time comparison path', () => {
		const nonceStore = new IdempotencyStore({ now: () => NOW });
		const request = signedRequest({ signature: undefined });
		request.signature = `${request.signature.slice(0, -1)}${request.signature.endsWith('0') ? '1' : '0'}`;
		const timingSafeEqual = vi.fn()
			.mockReturnValueOnce(true)
			.mockReturnValueOnce(false);

		expect(() => verifyHmacRequest({
			secret: SECRET,
			nonceStore,
			now: NOW,
			timingSafeEqual,
			...request,
		})).toThrowError(expect.objectContaining({ code: 'INVALID_SIGNATURE' }));
		expect(timingSafeEqual).toHaveBeenCalledTimes(2);
		expect(nonceStore.has(request.nonce)).toBe(false);
	});

	it('uses a typed error without exposing sensitive values', () => {
		const error = new HmacVerificationError('INVALID_SIGNATURE', 'Request signature is invalid');

		expect(error).toMatchObject({
			name: 'HmacVerificationError',
			code: 'INVALID_SIGNATURE',
			statusCode: 401,
		});
		expect(JSON.stringify(error)).not.toContain(SECRET);
	});
});

describe('IdempotencyStore', () => {
	let clock;
	let store;

	beforeEach(() => {
		clock = NOW;
		store = new IdempotencyStore({ ttlMs: 10_000, maxEntries: 2, now: () => clock });
	});

	it('atomically claims a key until it expires', () => {
		expect(store.claim('nonce-a')).toBe(true);
		expect(store.claim('nonce-a')).toBe(false);
		clock += 10_001;
		expect(store.claim('nonce-a')).toBe(true);
	});

	it('bounds memory and rejects new keys while all entries are live', () => {
		expect(store.claim('nonce-a')).toBe(true);
		expect(store.claim('nonce-b')).toBe(true);
		expect(() => store.claim('nonce-c')).toThrowError(expect.objectContaining({
			code: 'IDEMPOTENCY_STORE_FULL',
		}));
	});

	it('validates keys and supports explicit cleanup', () => {
		expect(() => store.claim('')).toThrow(TypeError);
		expect(store.claim('nonce-a')).toBe(true);
		expect(store.delete('nonce-a')).toBe(true);
		expect(store.has('nonce-a')).toBe(false);
		store.claim('nonce-b');
		store.clear();
		expect(store.size).toBe(0);
	});
});
