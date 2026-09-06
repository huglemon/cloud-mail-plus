import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
	createBridgeClient,
	deliverInboundToBridge,
	PermanentBridgeError,
	RetryableBridgeError,
} from '../src/service/bridge-client';

const baseUrl = 'https://bridge.example.test/';
const hmacSecret = 'bridge-test-secret-with-at-least-32-bytes';
const rawMime = Uint8Array.from([0x46, 0x72, 0x6f, 0x6d, 0x3a, 0xff, 0x00, 0x0d, 0x0a]);

function successResponse(value = { duplicate: false, messageId: 'smtp-1' }) {
	return new Response(JSON.stringify(value), {
		status: 200,
		headers: { 'content-type': 'application/json' },
	});
}

function clientWith(fetchImpl, overrides = {}) {
	return createBridgeClient({
		baseUrl,
		hmacSecret,
		fetchImpl,
		now: () => 1_788_400_000_123,
		randomUUID: () => 'nonce-fixed',
		...overrides,
	});
}

describe('Worker Mail Bridge client', () => {
	it('sends exact MIME bytes and signs the exact canonical request', async () => {
		const fetchImpl = vi.fn(async (_url, init) => successResponse());
		const client = clientWith(fetchImpl);

		await expect(client.deliverInbound({
			rawMime,
			recipient: 'Owner@CharcoalGo.COM',
			envelopeFrom: 'sender@example.com',
			idempotencyKey: 'inbound:source-1',
		})).resolves.toEqual({ duplicate: false, messageId: 'smtp-1', requestId: null });

		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe('https://bridge.example.test/v1/inbound');
		expect(init.method).toBe('POST');
		expect(Array.from(init.body)).toEqual(Array.from(rawMime));
		expect(init.headers).toMatchObject({
			'content-type': 'message/rfc822',
			'x-bridge-timestamp': '1788400000',
			'x-bridge-nonce': 'nonce-fixed',
			'x-idempotency-key': 'inbound:source-1',
			'x-envelope-recipient': 'owner@charcoalgo.com',
			'x-envelope-from': 'sender@example.com',
		});

		const bodyHash = createHash('sha256').update(rawMime).digest('hex');
		const canonical = ['POST', '/v1/inbound', '1788400000', 'nonce-fixed', bodyHash].join('\n');
		expect(init.headers['x-bridge-content-sha256']).toBe(bodyHash);
		expect(init.headers['x-bridge-signature']).toBe(
			createHmac('sha256', hmacSecret).update(canonical).digest('hex'),
		);
	});

	it('accepts an idempotent duplicate response', async () => {
		const client = clientWith(vi.fn(async () => successResponse({ duplicate: true, messageId: null })));
		await expect(client.deliverInbound({
			rawMime,
			recipient: 'owner@charcoalgo.com',
			idempotencyKey: 'inbound:source-1',
		})).resolves.toEqual({ duplicate: true, messageId: null, requestId: null });
	});

	it('generates a fresh nonce for every HTTP attempt', async () => {
		const fetchImpl = vi.fn(async () => successResponse());
		const randomUUID = vi.fn()
			.mockReturnValueOnce('nonce-1')
			.mockReturnValueOnce('nonce-2');
		const client = clientWith(fetchImpl, { randomUUID });
		const input = {
			rawMime,
			recipient: 'owner@charcoalgo.com',
			idempotencyKey: 'inbound:stable-source',
		};

		await client.deliverInbound(input);
		await client.deliverInbound(input);

		expect(fetchImpl.mock.calls[0][1].headers['x-bridge-nonce']).toBe('nonce-1');
		expect(fetchImpl.mock.calls[1][1].headers['x-bridge-nonce']).toBe('nonce-2');
		expect(fetchImpl.mock.calls[0][1].headers['x-idempotency-key']).toBe('inbound:stable-source');
		expect(fetchImpl.mock.calls[1][1].headers['x-idempotency-key']).toBe('inbound:stable-source');
	});

	it.each([400, 401, 409, 413])('classifies HTTP %i as permanent', async (status) => {
		const responseBody = JSON.stringify({ error: 'BAD_REQUEST', requestId: 'req-safe' });
		const client = clientWith(vi.fn(async () => new Response(responseBody, { status })));

		const error = await client.deliverInbound({
			rawMime,
			recipient: 'private@example.com',
			idempotencyKey: 'inbound:sensitive-source',
		}).catch(value => value);

		expect(error).toBeInstanceOf(PermanentBridgeError);
		expect(error).toMatchObject({ status, retryable: false, permanent: true, requestId: 'req-safe' });
		expect(error.message).not.toContain('private@example.com');
		expect(error.message).not.toContain('sensitive-source');
		expect(error.message).not.toContain(hmacSecret);
	});

	it('retries an in-progress delivery even when the Bridge returns HTTP 409', async () => {
		const client = clientWith(vi.fn(async () => new Response(JSON.stringify({
			error: 'DELIVERY_IN_PROGRESS',
			requestId: 'req-safe',
		}), { status: 409 })));

		await expect(client.deliverInbound({
			rawMime,
			recipient: 'owner@charcoalgo.com',
			idempotencyKey: 'inbound:source-1',
		})).rejects.toMatchObject({
			code: 'DELIVERY_IN_PROGRESS', status: 409, retryable: true, permanent: false,
		});
	});

	it.each([408, 429, 500, 502, 503, 504])('classifies HTTP %i as retryable', async (status) => {
		const client = clientWith(vi.fn(async () => new Response('{}', { status })));
		await expect(client.deliverInbound({
			rawMime,
			recipient: 'owner@charcoalgo.com',
			idempotencyKey: 'inbound:source-1',
		})).rejects.toMatchObject({
			name: 'RetryableBridgeError', status, retryable: true, permanent: false,
		});
	});

	it('classifies network failure without exposing the original exception', async () => {
		const fetchImpl = vi.fn(async () => {
			throw new Error('connection failed for private@example.com using secret-value');
		});
		const error = await clientWith(fetchImpl).deliverInbound({
			rawMime,
			recipient: 'private@example.com',
			idempotencyKey: 'inbound:source-1',
		}).catch(value => value);

		expect(error).toBeInstanceOf(RetryableBridgeError);
		expect(error.code).toBe('BRIDGE_NETWORK_ERROR');
		expect(error.message).not.toContain('private@example.com');
		expect(error.message).not.toContain('secret-value');
	});

	it('aborts after the configured timeout', async () => {
		const fetchImpl = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
			signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
		}));
		const client = clientWith(fetchImpl, { timeoutMs: 10 });

		await expect(client.deliverInbound({
			rawMime,
			recipient: 'owner@charcoalgo.com',
			idempotencyKey: 'inbound:source-1',
		})).rejects.toMatchObject({ code: 'BRIDGE_TIMEOUT', retryable: true });
	});

	it('keeps the timeout active while reading the response body', async () => {
		const fetchImpl = vi.fn(async (_url, { signal }) => new Response(new ReadableStream({
			start(controller) {
				signal.addEventListener('abort', () => {
					controller.error(new DOMException('aborted', 'AbortError'));
				});
			},
		}), { status: 200, headers: { 'content-type': 'application/json' } }));
		const client = clientWith(fetchImpl, { timeoutMs: 10 });

		await expect(client.deliverInbound({
			rawMime,
			recipient: 'owner@charcoalgo.com',
			idempotencyKey: 'inbound:source-1',
		})).rejects.toMatchObject({ code: 'BRIDGE_TIMEOUT', retryable: true });
	});

	it('does not follow redirects carrying authenticated mail headers', async () => {
		const fetchImpl = vi.fn(async () => new Response('{}', {
			status: 302,
			headers: { location: 'https://wrong.example.test/inbound' },
		}));
		const client = clientWith(fetchImpl);

		await expect(client.deliverInbound({
			rawMime,
			recipient: 'owner@charcoalgo.com',
			idempotencyKey: 'inbound:source-1',
		})).rejects.toBeInstanceOf(PermanentBridgeError);
		expect(fetchImpl.mock.calls[0][1].redirect).toBe('manual');
	});

	it.each([
		new Response('not-json', { status: 200 }),
		new Response(JSON.stringify({ messageId: 'missing-duplicate' }), { status: 200 }),
		new Response(JSON.stringify({ duplicate: false, messageId: 123 }), { status: 200 }),
	])('treats an invalid 2xx response as retryable', async (response) => {
		const client = clientWith(vi.fn(async () => response.clone()));
		await expect(client.deliverInbound({
			rawMime,
			recipient: 'owner@charcoalgo.com',
			idempotencyKey: 'inbound:source-1',
		})).rejects.toMatchObject({ code: 'BRIDGE_INVALID_RESPONSE', retryable: true });
	});

	it('builds the default client from Worker environment bindings', async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn(async () => successResponse());
		try {
			await expect(deliverInboundToBridge({
				MAIL_BRIDGE_URL: 'https://bridge.example.test',
				MAIL_BRIDGE_HMAC_KEY: hmacSecret,
				MAIL_BRIDGE_TIMEOUT_MS: 1_000,
			}, {
				rawMime,
				recipient: 'owner@charcoalgo.com',
				idempotencyKey: 'inbound:source-1',
			})).resolves.toMatchObject({ duplicate: false, messageId: 'smtp-1' });
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it('rejects URL paths and multiline header values before fetch', async () => {
		expect(() => clientWith(vi.fn(), { baseUrl: 'https://bridge.example.test/prefix' }))
			.toThrow('baseUrl must not contain a path');
		const fetchImpl = vi.fn();
		const client = clientWith(fetchImpl);
		await expect(client.deliverInbound({
			rawMime,
			recipient: 'owner@charcoalgo.com\r\nx-injected: yes',
			idempotencyKey: 'inbound:source-1',
		})).rejects.toThrow('recipient must be a single-line string');
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});
