import { describe, expect, it, vi } from 'vitest';
import { createHmacSignature, sha256Body } from '../src/security/hmac.js';
import { createServer } from '../src/server.js';

const secret = 'server-test-secret-with-32-bytes!!';

function authHeaders({ method, path, body, nonce = 'nonce-1' }) {
	const timestamp = String(Math.floor(Date.now() / 1_000));
	const bodyHash = sha256Body(body);
	const signature = createHmacSignature({ secret, method, path, timestamp, nonce, bodyHash });
	return {
		'x-bridge-timestamp': timestamp,
		'x-bridge-nonce': nonce,
		'x-bridge-content-sha256': bodyHash,
		'x-bridge-signature': signature,
	};
}

function fixture() {
	const principalClient = {
		ready: vi.fn(),
		listDomainPrincipals: vi.fn().mockResolvedValue([]),
		ensure: vi.fn().mockResolvedValue({ principalId: 'p1', created: true }),
		rotatePassword: vi.fn(),
		suspend: vi.fn(),
		resume: vi.fn(),
		delete: vi.fn(),
	};
	return {
		principalClient,
		app: createServer({
			config: { hmacSecret: secret, requestTimeoutMs: 5_000 },
			principalClient,
			inboundClient: { deliver: vi.fn() },
			sentClient: { append: vi.fn() },
		}),
	};
}

describe('Mail Bridge HTTP server', () => {
	it('exposes unauthenticated liveness and dependency-aware readiness', async () => {
		const { app, principalClient } = fixture();
		await expect(app.inject({ method: 'GET', url: '/health/live' }))
			.resolves.toMatchObject({ statusCode: 200 });
		principalClient.ready.mockRejectedValueOnce(new Error('offline'));
		await expect(app.inject({ method: 'GET', url: '/health/ready' }))
			.resolves.toMatchObject({ statusCode: 503 });
		await app.close();
	});

	it('authenticates the exact raw JSON bytes before dispatch', async () => {
		const { app, principalClient } = fixture();
		const path = '/v1/principals/ensure';
		const body = Buffer.from('{"email":"owner@charcoalgo.com","idempotencyKey":"job-1"}');
		const response = await app.inject({
			method: 'POST',
			url: path,
			headers: { 'content-type': 'application/json', ...authHeaders({ method: 'POST', path, body }) },
			payload: body,
		});

		expect(response.statusCode).toBe(200);
		expect(response.json()).toMatchObject({ principalId: 'p1', created: true });
		expect(principalClient.ensure).toHaveBeenCalledWith({
			email: 'owner@charcoalgo.com',
			idempotencyKey: 'job-1',
		});
		await app.close();
	});

	it('returns a no-store, password-free principal snapshot for the signed path and query', async () => {
		const { app, principalClient } = fixture();
		principalClient.listDomainPrincipals.mockResolvedValue([{
			principalId: 'p1',
			email: 'owner@charcoalgo.com',
			credentials: { 0: { secret: 'must-not-leak' } },
			permissions: { authenticate: true },
		}]);
		const path = '/v1/principals?domain=CharcoalGo.com';
		const body = Buffer.alloc(0);
		const response = await app.inject({
			method: 'GET',
			url: path,
			headers: authHeaders({ method: 'GET', path, body, nonce: 'snapshot-1' }),
		});

		expect(response.statusCode).toBe(200);
		expect(response.headers['cache-control']).toBe('no-store');
		expect(response.json()).toEqual({
			principals: [{ principalId: 'p1', email: 'owner@charcoalgo.com' }],
		});
		expect(response.body).not.toContain('secret');
		expect(response.body).not.toContain('permissions');
		expect(principalClient.listDomainPrincipals).toHaveBeenCalledWith('charcoalgo.com');
		await app.close();
	});

	it('rejects invalid or unsigned principal snapshot requests', async () => {
		const { app, principalClient } = fixture();
		const invalidPath = '/v1/principals?domain=-bad.example';
		const invalid = await app.inject({
			method: 'GET',
			url: invalidPath,
			headers: authHeaders({
				method: 'GET', path: invalidPath, body: Buffer.alloc(0), nonce: 'snapshot-invalid',
			}),
		});
		const unsigned = await app.inject({
			method: 'GET', url: '/v1/principals?domain=charcoalgo.com',
		});

		expect(invalid.statusCode).toBe(400);
		expect(invalid.headers['cache-control']).toBe('no-store');
		expect(invalid.json()).toMatchObject({ error: 'INVALID_DOMAIN' });
		expect(unsigned.statusCode).toBe(400);
		expect(principalClient.listDomainPrincipals).not.toHaveBeenCalled();
		await app.close();
	});

	it('binds the principal snapshot HMAC to the exact query string', async () => {
		const { app, principalClient } = fixture();
		const signedPath = '/v1/principals?domain=other.example';
		const response = await app.inject({
			method: 'GET',
			url: '/v1/principals?domain=charcoalgo.com',
			headers: authHeaders({
				method: 'GET', path: signedPath, body: Buffer.alloc(0), nonce: 'snapshot-tampered',
			}),
		});

		expect(response.statusCode).toBe(401);
		expect(principalClient.listDomainPrincipals).not.toHaveBeenCalled();
		await app.close();
	});

	it('returns a generated password once and redacts it on an idempotent retry', async () => {
		const { app, principalClient } = fixture();
		principalClient.ensure.mockResolvedValue({
			principalId: 'p1',
			created: true,
			password: 'one-time-password',
			credentialState: 'ISSUED',
		});
		const path = '/v1/principals/ensure';
		const body = Buffer.from('{"email":"owner@charcoalgo.com","idempotencyKey":"job-once"}');
		const first = await app.inject({
			method: 'POST', url: path,
			headers: { 'content-type': 'application/json', ...authHeaders({ method: 'POST', path, body, nonce: 'once-1' }) },
			payload: body,
		});
		const second = await app.inject({
			method: 'POST', url: path,
			headers: { 'content-type': 'application/json', ...authHeaders({ method: 'POST', path, body, nonce: 'once-2' }) },
			payload: body,
		});

		expect(first.json()).toMatchObject({ password: 'one-time-password', credentialState: 'ISSUED' });
		expect(second.json()).toMatchObject({ password: null, credentialState: 'UNKNOWN', duplicate: true });
		expect(principalClient.ensure).toHaveBeenCalledOnce();
		await app.close();
	});

	it('requires generation and persists idempotency for lifecycle operations', async () => {
		const { app, principalClient } = fixture();
		principalClient.suspend.mockResolvedValue({ principalId: 'p1', suspended: true });
		const path = '/v1/principals/p1/suspend';
		const body = Buffer.from('{"idempotencyKey":"suspend-1","generation":1}');
		for (const nonce of ['suspend-nonce-1', 'suspend-nonce-2']) {
			const response = await app.inject({
				method: 'POST', url: path,
				headers: { 'content-type': 'application/json', ...authHeaders({ method: 'POST', path, body, nonce }) },
				payload: body,
			});
			expect(response.statusCode).toBe(200);
		}
		expect(principalClient.suspend).toHaveBeenCalledOnce();
		await app.close();
	});

	it('rejects unsigned v1 calls without reflecting sensitive input', async () => {
		const { app } = fixture();
		const response = await app.inject({
			method: 'POST',
			url: '/v1/principals/ensure',
			headers: { 'content-type': 'application/json' },
			payload: '{"password":"must-not-be-reflected"}',
		});

		expect(response.statusCode).toBe(400);
		expect(response.body).not.toContain('must-not-be-reflected');
		await app.close();
	});
});
