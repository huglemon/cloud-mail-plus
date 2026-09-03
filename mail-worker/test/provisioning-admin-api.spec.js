import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../src/security/security.js';
import app, {
	MAX_RECONCILE_BATCH_SIZE,
	createProvisioningReconcileHandlers,
} from '../src/api/provisioning-admin-api.js';
import { migrateStalwartProvisioning } from '../src/init/stalwart-provisioning-schema.js';
import { createProvisioningTestDb } from './helpers/test-db';

function addAccount(sqlite, id, email) {
	sqlite.prepare('INSERT INTO account (account_id, user_id, email, is_del) VALUES (?, ?, ?, 0)')
		.run(id, id + 100, email);
}

function context({
	env,
	user = { userId: 1, email: 'admin@charcoalgo.com' },
	domain = 'charcoalgo.com',
	body,
} = {}) {
	const headers = new Map();
	return {
		env,
		get(key) {
			return key === 'user' ? user : undefined;
		},
		header(name, value) {
			headers.set(name.toLowerCase(), value);
		},
		req: {
			query(name) {
				return name === 'domain' ? domain : undefined;
			},
			async json() {
				return body;
			},
		},
		json(value) {
			return value;
		},
		headers,
	};
}

describe.sequential('administrator provisioning reconcile API', () => {
	let fixture;
	let infoSpy;
	let logSpy;

	beforeEach(async () => {
		fixture = createProvisioningTestDb();
		await migrateStalwartProvisioning(fixture.d1);
		infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
	});

	afterEach(() => {
		fixture.sqlite.close();
		infoSpy.mockRestore();
		logSpy.mockRestore();
		vi.restoreAllMocks();
	});

	it('lets the JWT middleware reject an unauthenticated endpoint request', async () => {
		const response = await app.request('/admin/provisioning/reconcile?domain=charcoalgo.com', {}, {
			jwt_secret: 'test-jwt-secret',
		});
		expect(await response.json()).toMatchObject({ code: 401 });
	});

	it('rejects a non-admin again at the endpoint even if routing reaches the handler', async () => {
		const fetchSnapshot = vi.fn();
		const handlers = createProvisioningReconcileHandlers({ fetchSnapshot });
		const c = context({
			env: { db: fixture.d1, admin: 'admin@charcoalgo.com' },
			user: { userId: 2, email: 'operator@charcoalgo.com' },
		});

		await expect(handlers.get(c)).rejects.toMatchObject({ code: 403 });
		expect(fetchSnapshot).not.toHaveBeenCalled();
	});

	it('GET uses a live Bridge snapshot, writes no jobs, and disables caching', async () => {
		addAccount(fixture.sqlite, 11, 'owner@charcoalgo.com');
		const fetchSnapshot = vi.fn(async () => []);
		const handlers = createProvisioningReconcileHandlers({ fetchSnapshot });
		const c = context({ env: {
			db: fixture.d1,
			admin: 'admin@charcoalgo.com',
			MAIL_BRIDGE_URL: 'https://bridge.example.test',
		} });

		const response = await handlers.get(c);
		expect(fetchSnapshot).toHaveBeenCalledWith(c.env, 'charcoalgo.com');
		expect(response.data).toMatchObject({ mode: 'dry-run', summary: { missing: 1 } });
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM provisioning_job').get().count).toBe(0);
		expect(c.headers.get('cache-control')).toBe('no-store, private');
		expect(infoSpy).toHaveBeenCalledWith(
			'[provisioning-reconcile]',
			JSON.stringify({ operator: 1, domain: 'charcoalgo.com' }),
		);
	});

	it('POST without apply=true or with a forged snapshot performs no writes', async () => {
		addAccount(fixture.sqlite, 12, 'owner@charcoalgo.com');
		const fetchSnapshot = vi.fn(async () => []);
		const handlers = createProvisioningReconcileHandlers({ fetchSnapshot });
		const env = {
			db: fixture.d1,
			admin: 'admin@charcoalgo.com',
			PROVISIONING_QUEUE: { send: vi.fn() },
		};

		await expect(handlers.post(context({ env, body: {
			domain: 'charcoalgo.com', batchSize: 1,
		} }))).rejects.toMatchObject({ code: 400 });
		await expect(handlers.post(context({ env, body: {
			domain: 'charcoalgo.com', apply: true, batchSize: 1,
			observedPrincipals: [{ principalId: 'forged', email: 'owner@charcoalgo.com' }],
		} }))).rejects.toMatchObject({ code: 400 });

		expect(fetchSnapshot).not.toHaveBeenCalled();
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM provisioning_job').get().count).toBe(0);
	});

	it('POST without a Queue binding performs no snapshot request or D1 write', async () => {
		addAccount(fixture.sqlite, 13, 'owner@charcoalgo.com');
		const fetchSnapshot = vi.fn(async () => []);
		const handlers = createProvisioningReconcileHandlers({ fetchSnapshot });

		await expect(handlers.post(context({
			env: { db: fixture.d1, admin: 'admin@charcoalgo.com' },
			body: { domain: 'charcoalgo.com', apply: true, batchSize: 1 },
		}))).rejects.toMatchObject({ code: 503 });
		expect(fetchSnapshot).not.toHaveBeenCalled();
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM provisioning_job').get().count).toBe(0);
	});

	it('caps batch size and dispatches only the one job applied in this request', async () => {
		addAccount(fixture.sqlite, 21, 'first@charcoalgo.com');
		addAccount(fixture.sqlite, 22, 'second@charcoalgo.com');
		const send = vi.fn(async () => {});
		const env = {
			db: fixture.d1,
			admin: 'admin@charcoalgo.com',
			PROVISIONING_QUEUE: { send },
		};
		const handlers = createProvisioningReconcileHandlers({ fetchSnapshot: vi.fn(async () => []) });

		await expect(handlers.post(context({ env, body: {
			domain: 'charcoalgo.com', apply: true, batchSize: MAX_RECONCILE_BATCH_SIZE + 1,
		} }))).rejects.toMatchObject({ code: 400 });
		const response = await handlers.post(context({ env, body: {
			domain: 'charcoalgo.com', apply: true, batchSize: 1,
		} }));

		expect(send).toHaveBeenCalledOnce();
		expect(send.mock.calls[0][0]).toEqual({
			version: 1,
			jobId: response.data.applied[0].jobId,
			idempotencyKey: expect.any(String),
		});
		expect(response.data.applied).toHaveLength(1);
		expect(response.data.applied[0]).not.toHaveProperty('idempotencyKey');
		expect(response.data.queue).toMatchObject({ attempted: 1, dispatched: 1, failed: 0 });
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM provisioning_job').get().count).toBe(1);
	});

	it('reports Queue failure while retaining the PENDING D1 outbox job', async () => {
		addAccount(fixture.sqlite, 31, 'owner@charcoalgo.com');
		const env = {
			db: fixture.d1,
			admin: 'admin@charcoalgo.com',
			PROVISIONING_QUEUE: { send: vi.fn(async () => { throw new Error('private queue failure'); }) },
		};
		const handlers = createProvisioningReconcileHandlers({ fetchSnapshot: vi.fn(async () => []) });
		const response = await handlers.post(context({ env, body: {
			domain: 'charcoalgo.com', apply: true, batchSize: 1,
		} }));

		expect(response.data.queue).toMatchObject({ attempted: 1, dispatched: 0, failed: 1 });
		expect(response.data.queue.items[0]).toMatchObject({ status: 'QUEUE_SEND_FAILED' });
		expect(JSON.stringify(response)).not.toContain('private queue failure');
		expect(fixture.sqlite.prepare('SELECT status FROM provisioning_job').get())
			.toEqual({ status: 'PENDING' });
	});
});
