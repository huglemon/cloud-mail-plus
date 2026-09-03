import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createD1Adapter } from './helpers/test-db';
import {
	getMailAccess,
	rotateMailPassword,
} from '../src/service/account-provisioning-service.js';
import { createProvisioningBridgeClient } from '../src/service/provisioning-bridge-client.js';
import { migrateStalwartProvisioning } from '../src/init/stalwart-provisioning-schema.js';

const ONE_TIME_PASSWORD = 'A-secure-one-time-password_42';

function source(relativePath) {
	return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

function fixture({
	currentUser = { userId: 7, email: 'owner@charcoalgo.com' },
	actualState = 'ACTIVE',
	desiredState = 'ACTIVE',
	principalId = 'principal-7',
} = {}) {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE account (
			account_id INTEGER PRIMARY KEY,
			email TEXT NOT NULL,
			user_id INTEGER NOT NULL,
			is_del INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE mail_principal_link (
			account_id INTEGER PRIMARY KEY,
			stalwart_principal_id TEXT,
			desired_state TEXT NOT NULL,
			actual_state TEXT NOT NULL,
			generation INTEGER NOT NULL DEFAULT 1,
			credential_version INTEGER NOT NULL DEFAULT 0,
			rotation_lock_token TEXT,
			rotation_lease_until TEXT,
			last_error TEXT NOT NULL DEFAULT '',
			retry_at TEXT,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		);
		INSERT INTO account (account_id, email, user_id) VALUES (12, 'owner@charcoalgo.com', 7);
	`);
	sqlite.prepare(`
		INSERT INTO mail_principal_link (
			account_id, stalwart_principal_id, desired_state, actual_state, generation
		) VALUES (12, ?, ?, ?, 2)
	`).run(principalId, desiredState, actualState);
	const forbiddenPersistence = new Proxy({}, {
		get() {
			throw new Error('credential flow must not use KV or Queue');
		},
	});
	const c = {
		env: {
			admin: 'admin@charcoalgo.com',
			db: createD1Adapter(sqlite),
			kv: forbiddenPersistence,
			PROVISIONING_QUEUE: forbiddenPersistence,
			MAIL_PROTOCOL_HOST: 'mailbox.inwindoverseas.com',
			MAIL_PROTOCOL_IMAPS_PORT: '993',
			MAIL_PROTOCOL_SMTPS_PORT: '465',
		},
		get(key) {
			return key === 'user' ? currentUser : undefined;
		},
	};
	return { c, sqlite };
}

describe.sequential('mail access API service', () => {
	let active;

	beforeEach(() => {
		active = fixture();
	});

	afterEach(() => {
		active.sqlite.close();
		vi.restoreAllMocks();
	});

	it('registers exact routes and disables credential response caching', () => {
		const api = source('../src/api/account-api.js');
		const security = source('../src/security/security.js');
		expect(api).toContain("app.get('/account/:id/mail-access'");
		expect(api).toContain("app.post('/account/:id/rotate-mail-password'");
		expect(api).toContain("'Cache-Control', 'no-store, private'");
		expect(api).toContain("'Pragma', 'no-cache'");
		expect(api).toContain("'Referrer-Policy', 'no-referrer'");
		expect(security).toContain("'account:query'");
	});

	it('adds renewable rotation lock columns to an existing principal table', async () => {
		const legacy = new Database(':memory:');
		legacy.exec(`
			CREATE TABLE account (
				account_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL,
				email TEXT NOT NULL, is_del INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE mail_principal_link (
				account_id INTEGER PRIMARY KEY, stalwart_principal_id TEXT,
				desired_state TEXT NOT NULL, actual_state TEXT NOT NULL,
				generation INTEGER NOT NULL DEFAULT 1,
				credential_version INTEGER NOT NULL DEFAULT 0,
				last_error TEXT NOT NULL DEFAULT '', retry_at TEXT,
				create_time TEXT, update_time TEXT
			);
		`);
		try {
			await migrateStalwartProvisioning(createD1Adapter(legacy));
			const columns = legacy.prepare('PRAGMA table_info(mail_principal_link)')
				.all().map(({ name }) => name);
			expect(columns).toEqual(expect.arrayContaining([
				'rotation_lock_token', 'rotation_lease_until',
			]));
		} finally {
			legacy.close();
		}
	});

	it('returns only status and connection settings to the owner', async () => {
		const access = await getMailAccess(active.c, { accountId: 12, userId: 7 });
		expect(access).toMatchObject({
			accountId: 12,
			email: 'owner@charcoalgo.com',
			status: 'AVAILABLE',
			canRotate: true,
			credentialVersion: 0,
			imap: { host: 'mailbox.inwindoverseas.com', port: 993, security: 'SSL_TLS' },
			smtp: { host: 'mailbox.inwindoverseas.com', port: 465, security: 'SSL_TLS' },
		});
		expect(access).not.toHaveProperty('password');
		expect(access).not.toHaveProperty('stalwartPrincipalId');
	});

	it('allows admin status reads but never admin password rotation', async () => {
		active.sqlite.close();
		active = fixture({ currentUser: { userId: 1, email: 'admin@charcoalgo.com' } });
		await expect(getMailAccess(active.c, { accountId: 12, userId: 1 }))
			.resolves.toMatchObject({ status: 'AVAILABLE', canRotate: false });
		await expect(rotateMailPassword(active.c, {
			accountId: 12,
			userId: 1,
			deliver: vi.fn(),
		})).rejects.toMatchObject({ code: 403 });
	});

	it('rejects non-owners and non-ACTIVE principals', async () => {
		active.sqlite.close();
		active = fixture({ currentUser: { userId: 8, email: 'other@charcoalgo.com' } });
		await expect(getMailAccess(active.c, { accountId: 12, userId: 8 }))
			.rejects.toMatchObject({ code: 403 });

		active.sqlite.close();
		active = fixture({ actualState: 'RETRY_WAIT', desiredState: 'ACTIVE' });
		await expect(rotateMailPassword(active.c, {
			accountId: 12, userId: 7, deliver: vi.fn(),
		})).rejects.toMatchObject({ code: 409 });
	});

	it('returns the password once and persists only credential_version', async () => {
		const deliver = vi.fn(async () => ({
			duplicate: false,
			principalId: 'principal-7',
			password: ONE_TIME_PASSWORD,
		}));
		const rotated = await rotateMailPassword(active.c, {
			accountId: 12,
			userId: 7,
			deliver,
			randomUUID: () => 'rotation-token-1',
		});
		expect(rotated.password).toBe(ONE_TIME_PASSWORD);
		expect(rotated.credentialVersion).toBe(1);
		expect(deliver).toHaveBeenCalledTimes(1);

		const stored = active.sqlite.prepare('SELECT * FROM mail_principal_link').get();
		expect(stored.credential_version).toBe(1);
		expect(stored.rotation_lock_token).toBeNull();
		expect(JSON.stringify(stored)).not.toContain(ONE_TIME_PASSWORD);
		const later = await getMailAccess(active.c, { accountId: 12, userId: 7 });
		expect(JSON.stringify(later)).not.toContain(ONE_TIME_PASSWORD);
	});

	it.each([
		['timeout', new Error(ONE_TIME_PASSWORD)],
		['unknown result', { duplicate: true, principalId: 'principal-7', password: null }],
	])('does not retry or persist a password after Bridge %s', async (_label, outcome) => {
		const deliver = vi.fn(async () => {
			if (outcome instanceof Error) throw outcome;
			return outcome;
		});
		const error = await rotateMailPassword(active.c, {
			accountId: 12, userId: 7, deliver, randomUUID: () => 'unknown-token',
		}).catch(cause => cause);
		expect(error).toMatchObject({ code: 502 });
		expect(error.message).not.toContain(ONE_TIME_PASSWORD);
		expect(deliver).toHaveBeenCalledTimes(1);
		const stored = active.sqlite.prepare('SELECT * FROM mail_principal_link').get();
		expect(stored.credential_version).toBe(0);
		expect(stored.rotation_lock_token).toBeNull();
		expect(JSON.stringify(stored)).not.toContain(ONE_TIME_PASSWORD);
	});

	it('allows only one concurrent request to reach Bridge', async () => {
		active.c.env.MAIL_BRIDGE_TIMEOUT_MS = 'invalid';
		let release;
		const firstDeliver = vi.fn(() => new Promise(resolve => { release = resolve; }));
		const first = rotateMailPassword(active.c, {
			accountId: 12, userId: 7, deliver: firstDeliver, randomUUID: () => 'first-token',
		});
		await vi.waitFor(() => expect(firstDeliver).toHaveBeenCalledTimes(1));

		const secondDeliver = vi.fn();
		await expect(rotateMailPassword(active.c, {
			accountId: 12, userId: 7, deliver: secondDeliver, randomUUID: () => 'second-token',
		})).rejects.toMatchObject({ code: 409 });
		expect(secondDeliver).not.toHaveBeenCalled();

		release({ duplicate: false, principalId: 'principal-7', password: ONE_TIME_PASSWORD });
		await expect(first).resolves.toMatchObject({ password: ONE_TIME_PASSWORD });
	});
});

describe('mail password Bridge request', () => {
	const hmacSecret = 'mail-access-test-secret-with-32-bytes';

	it('signs one rotate request and returns a fresh password only', async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
			duplicate: false,
			principalId: 'principal/7',
			credentialState: 'ISSUED',
			password: ONE_TIME_PASSWORD,
		}), { status: 200, headers: { 'content-type': 'application/json' } }));
		const client = createProvisioningBridgeClient({
			baseUrl: 'https://bridge.example.test',
			hmacSecret,
			fetchImpl,
			now: () => 1_788_400_000_123,
			randomUUID: () => 'mail-access-nonce',
		});

		await expect(client.rotatePassword({
			principalId: 'principal/7',
			generation: 2,
			idempotencyKey: 'credential:12:2:rotation-token',
		})).resolves.toMatchObject({ password: ONE_TIME_PASSWORD, duplicate: false });

		const [url, init] = fetchImpl.mock.calls[0];
		const path = '/v1/principals/principal%2F7/rotate-password';
		const bodyHash = createHash('sha256').update(init.body).digest('hex');
		const canonical = ['POST', path, '1788400000', 'mail-access-nonce', bodyHash].join('\n');
		expect(url).toBe(`https://bridge.example.test${path}`);
		expect(init.headers['x-bridge-signature'])
			.toBe(createHmac('sha256', hmacSecret).update(canonical).digest('hex'));
		expect(JSON.parse(init.body)).toEqual({
			generation: 2,
			idempotencyKey: 'credential:12:2:rotation-token',
		});
	});

	it('treats redacted replay and timeout as unknown without retrying', async () => {
		const redactedFetch = vi.fn(async () => new Response(JSON.stringify({
			duplicate: true,
			principalId: 'principal-7',
			credentialState: 'UNKNOWN',
			password: null,
		}), { status: 200 }));
		const input = {
			principalId: 'principal-7', generation: 2, idempotencyKey: 'credential:12:2:test',
		};
		await expect(createProvisioningBridgeClient({
			baseUrl: 'https://bridge.example.test', hmacSecret, fetchImpl: redactedFetch,
		}).rotatePassword(input)).rejects.toMatchObject({ code: 'BRIDGE_CREDENTIAL_UNKNOWN' });
		expect(redactedFetch).toHaveBeenCalledTimes(1);

		const timeoutFetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
			signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
		}));
		await expect(createProvisioningBridgeClient({
			baseUrl: 'https://bridge.example.test', hmacSecret, fetchImpl: timeoutFetch, timeoutMs: 5,
		}).rotatePassword(input)).rejects.toMatchObject({ code: 'BRIDGE_TIMEOUT' });
		expect(timeoutFetch).toHaveBeenCalledTimes(1);
	});

	it('rejects a credential response for a different principal', async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
			duplicate: false,
			principalId: 'principal-other',
			credentialState: 'ISSUED',
			password: ONE_TIME_PASSWORD,
		}), { status: 200 }));
		await expect(createProvisioningBridgeClient({
			baseUrl: 'https://bridge.example.test', hmacSecret, fetchImpl,
		}).rotatePassword({
			principalId: 'principal-7', generation: 2,
			idempotencyKey: 'credential:12:2:mismatch',
		})).rejects.toMatchObject({ code: 'BRIDGE_CREDENTIAL_UNKNOWN' });
	});
});
