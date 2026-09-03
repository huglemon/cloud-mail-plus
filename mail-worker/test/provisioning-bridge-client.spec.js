import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
	MAX_SNAPSHOT_BYTES,
	createProvisioningBridgeClient,
	deliverProvisioningToBridge,
} from '../src/service/provisioning-bridge-client.js';

const baseUrl = 'https://bridge.example.test';
const hmacSecret = 'provisioning-test-secret-with-32-bytes';

function jsonResponse(value, status = 200) {
	return new Response(JSON.stringify(value), {
		status,
		headers: { 'content-type': 'application/json' },
	});
}

function makeClient(fetchImpl, overrides = {}) {
	return createProvisioningBridgeClient({
		baseUrl,
		hmacSecret,
		fetchImpl,
		now: () => 1_788_400_000_123,
		randomUUID: () => 'provisioning-nonce',
		...overrides,
	});
}

function expectSignedRequest(init, method, path) {
	const bodyHash = createHash('sha256').update(init.body).digest('hex');
	const canonical = [method, path, '1788400000', 'provisioning-nonce', bodyHash].join('\n');
	expect(init.headers).toMatchObject({
		'content-type': 'application/json',
		'x-bridge-timestamp': '1788400000',
		'x-bridge-nonce': 'provisioning-nonce',
		'x-bridge-content-sha256': bodyHash,
		'x-bridge-signature': createHmac('sha256', hmacSecret).update(canonical).digest('hex'),
	});
}

describe('provisioning Bridge client', () => {
	it('signs the real principal snapshot path and query with an empty body hash', async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({
			principals: [
				{ principalId: 'principal-1', email: 'OWNER@CHARCOALGO.COM' },
				{ principalId: 'principal-2', email: 'two@charcoalgo.com' },
			],
		}));
		const principals = await makeClient(fetchImpl).listPrincipals({ domain: 'CHARCOALGO.COM.' });

		expect(principals).toEqual([
			{ principalId: 'principal-1', email: 'owner@charcoalgo.com' },
			{ principalId: 'principal-2', email: 'two@charcoalgo.com' },
		]);
		const [url, init] = fetchImpl.mock.calls[0];
		const path = '/v1/principals?domain=charcoalgo.com';
		const bodyHash = createHash('sha256').update('').digest('hex');
		const canonical = ['GET', path, '1788400000', 'provisioning-nonce', bodyHash].join('\n');
		expect(url).toBe(`${baseUrl}${path}`);
		expect(init.method).toBe('GET');
		expect(init.body).toBeUndefined();
		expect(init.headers).toMatchObject({
			'x-bridge-timestamp': '1788400000',
			'x-bridge-nonce': 'provisioning-nonce',
			'x-bridge-content-sha256': bodyHash,
			'x-bridge-signature': createHmac('sha256', hmacSecret).update(canonical).digest('hex'),
		});
	});

	it('rejects snapshot fields outside principalId/email and principals outside the requested domain', async () => {
		await expect(makeClient(vi.fn(async () => jsonResponse({
			principals: [{ principalId: 'principal-1', email: 'owner@charcoalgo.com', password: 'forbidden' }],
		}))).listPrincipals({ domain: 'charcoalgo.com' }))
			.rejects.toMatchObject({ code: 'BRIDGE_INVALID_RESPONSE', retryable: true });

		await expect(makeClient(vi.fn(async () => jsonResponse({
			principals: [{ principalId: 'principal-1', email: 'owner@example.com' }],
		}))).listPrincipals({ domain: 'charcoalgo.com' }))
			.rejects.toMatchObject({ code: 'BRIDGE_INVALID_RESPONSE', retryable: true });
	});

	it('rejects oversized principal snapshots before parsing them', async () => {
		const response = new Response('{"principals":[]}', {
			status: 200,
			headers: { 'content-length': String(MAX_SNAPSHOT_BYTES + 1) },
		});
		await expect(makeClient(vi.fn(async () => response))
			.listPrincipals({ domain: 'charcoalgo.com' }))
			.rejects.toMatchObject({ code: 'BRIDGE_RESPONSE_TOO_LARGE', retryable: true });
	});

	it('signs ensure and discards the one-time password immediately', async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({
			duplicate: false,
			created: true,
			principalId: 'principal-1',
			password: 'must-never-leave-the-client',
			credentialState: 'ISSUED',
		}));
		const client = makeClient(fetchImpl);

		const result = await client.execute({
			action: 'CREATE',
			email: 'Owner@CharcoalGo.com',
			generation: 2,
			idempotencyKey: 'provisioning:7:2:CREATE',
		});

		expect(result).toEqual({
			duplicate: false,
			principalId: 'principal-1',
			credentialState: 'UNKNOWN',
		});
		expect(JSON.stringify(result)).not.toContain('must-never-leave-the-client');
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe(`${baseUrl}/v1/principals/ensure`);
		expect(init.method).toBe('POST');
		expect(JSON.parse(init.body)).toEqual({
			email: 'owner@charcoalgo.com',
			generation: 2,
			idempotencyKey: 'provisioning:7:2:CREATE',
		});
		expectSignedRequest(init, 'POST', '/v1/principals/ensure');
	});

	it.each([
		['SUSPEND', 'POST', '/v1/principals/principal%2F1/suspend'],
		['RESUME', 'POST', '/v1/principals/principal%2F1/resume'],
		['DELETE', 'DELETE', '/v1/principals/principal%2F1'],
	])('calls and signs %s lifecycle requests', async (action, method, path) => {
		const fetchImpl = vi.fn(async () => jsonResponse({
			duplicate: false,
			principalId: 'principal/1',
		}));
		const client = makeClient(fetchImpl);

		await expect(client.execute({
			action,
			principalId: 'principal/1',
			generation: 3,
			idempotencyKey: `provisioning:7:3:${action}`,
		})).resolves.toMatchObject({ principalId: 'principal/1' });

		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe(`${baseUrl}${path}`);
		expect(init.method).toBe(method);
		expect(JSON.parse(init.body)).toEqual({
			generation: 3,
			idempotencyKey: `provisioning:7:3:${action}`,
		});
		expectSignedRequest(init, method, path);
	});

	it('uses ensure for RECONCILE', async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({
			duplicate: true,
			created: false,
			principalId: 'principal-1',
			credentialState: 'EXISTING',
		}));
		const result = await makeClient(fetchImpl).execute({
			action: 'RECONCILE',
			email: 'owner@charcoalgo.com',
			generation: 1,
			idempotencyKey: 'provisioning:7:1:RECONCILE',
		});

		expect(fetchImpl.mock.calls[0][0]).toBe(`${baseUrl}/v1/principals/ensure`);
		expect(result).toMatchObject({
			duplicate: true,
			principalId: 'principal-1',
			credentialState: 'UNKNOWN',
		});
	});

	it.each([408, 429, 500, 502, 503])('classifies HTTP %i as retryable', async (status) => {
		const client = makeClient(vi.fn(async () => jsonResponse({ error: 'TEMPORARY' }, status)));
		await expect(client.execute({
			action: 'DELETE',
			principalId: 'principal-1',
			generation: 1,
			idempotencyKey: 'provisioning:7:1:DELETE',
		})).rejects.toMatchObject({ retryable: true, permanent: false, status });
	});

	it('retries OPERATION_IN_PROGRESS but treats other 409 responses as permanent', async () => {
		const input = {
			action: 'DELETE', principalId: 'principal-1', generation: 1,
			idempotencyKey: 'provisioning:7:1:DELETE',
		};
		await expect(makeClient(vi.fn(async () => jsonResponse({
			error: 'OPERATION_IN_PROGRESS',
		}, 409))).execute(input)).rejects.toMatchObject({ retryable: true });
		await expect(makeClient(vi.fn(async () => jsonResponse({
			error: 'IDEMPOTENCY_CONFLICT',
		}, 409))).execute(input)).rejects.toMatchObject({ permanent: true });
	});

	it('classifies timeout and invalid success JSON as retryable without leaking inputs', async () => {
		const timeoutFetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
			signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
		}));
		const input = {
			action: 'CREATE', email: 'private@charcoalgo.com', generation: 1,
			idempotencyKey: 'provisioning:sensitive-value',
		};
		const timeoutError = await makeClient(timeoutFetch, { timeoutMs: 10 }).execute(input).catch(error => error);
		expect(timeoutError).toMatchObject({ code: 'BRIDGE_TIMEOUT', retryable: true });
		expect(timeoutError.message).not.toContain('private@charcoalgo.com');
		expect(timeoutError.message).not.toContain('sensitive-value');

		await expect(makeClient(vi.fn(async () => new Response('not-json', { status: 200 })))
			.execute(input)).rejects.toMatchObject({ code: 'BRIDGE_INVALID_RESPONSE', retryable: true });
	});

	it('builds the default client from Worker bindings', async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn(async () => jsonResponse({ duplicate: false, principalId: 'principal-1' }));
		try {
			await expect(deliverProvisioningToBridge({
				MAIL_BRIDGE_URL: baseUrl,
				MAIL_BRIDGE_HMAC_KEY: hmacSecret,
			}, {
				action: 'DELETE', principalId: 'principal-1', generation: 1,
				idempotencyKey: 'provisioning:7:1:DELETE',
			})).resolves.toMatchObject({ principalId: 'principal-1' });
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
