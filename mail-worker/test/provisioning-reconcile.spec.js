import { beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { migrateStalwartProvisioning } from '../src/init/stalwart-provisioning-schema';
import {
	applyProvisioningReconcile,
	planProvisioningReconcile,
} from '../src/service/provisioning-reconcile-service';
import { createProvisioningTestDb } from './helpers/test-db';

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL('../../scripts/reconcile-charcoalgo.mjs', import.meta.url));

function addAccount(sqlite, { id, userId, email, deleted = false }) {
	sqlite.prepare(`
		INSERT INTO account (account_id, user_id, email, is_del)
		VALUES (?, ?, ?, ?)
	`).run(id, userId, email, deleted ? 1 : 0);
}

function addLink(sqlite, {
	accountId,
	principalId = null,
	desiredState = 'UNMANAGED',
	actualState = 'UNMANAGED',
	generation = 1,
}) {
	sqlite.prepare(`
		INSERT INTO mail_principal_link (
			account_id, stalwart_principal_id, desired_state, actual_state, generation
		) VALUES (?, ?, ?, ?, ?)
	`).run(accountId, principalId, desiredState, actualState, generation);
}

describe('provisioning reconcile core', () => {
	let fixture;

	beforeEach(async () => {
		fixture = createProvisioningTestDb();
		await migrateStalwartProvisioning(fixture.d1);
	});

	it('reports missing, active, orphan, conflict and deleted without writing', async () => {
		addAccount(fixture.sqlite, { id: 1, userId: 10, email: ' Missing@CharcoalGo.COM ' });
		addAccount(fixture.sqlite, { id: 2, userId: 10, email: 'active@charcoalgo.com' });
		addAccount(fixture.sqlite, { id: 3, userId: 11, email: 'conflict@charcoalgo.com' });
		addAccount(fixture.sqlite, { id: 4, userId: 12, email: 'deleted@charcoalgo.com', deleted: true });
		addLink(fixture.sqlite, {
			accountId: 2,
			principalId: 'principal-active',
			desiredState: 'ACTIVE',
			actualState: 'ACTIVE',
		});
		addLink(fixture.sqlite, {
			accountId: 3,
			principalId: 'principal-stale',
			desiredState: 'ACTIVE',
			actualState: 'ACTIVE',
		});
		addLink(fixture.sqlite, { accountId: 4, principalId: 'principal-deleted' });

		const plan = await planProvisioningReconcile(fixture.d1, {
			domain: 'CHARCOALGO.COM.',
			observedPrincipals: [
				{ principalId: 'principal-active', email: 'ACTIVE@CHARCOALGO.COM' },
				{ principalId: 'principal-other', email: 'conflict@charcoalgo.com' },
				{ principalId: 'principal-orphan', email: 'orphan@charcoalgo.com' },
				{ principalId: 'ignored-domain', email: 'else@example.com' },
			],
		});

		expect(plan.mode).toBe('dry-run');
		expect(plan.summary).toMatchObject({
			missing: 1,
			active: 1,
			orphan: 1,
			conflict: 1,
			deleted: 1,
			actionable: 1,
		});
		expect(plan.items.find(({ email }) => email === 'missing@charcoalgo.com'))
			.toMatchObject({ category: 'missing', action: 'CREATE', accountId: 1 });
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM provisioning_job').get().count)
			.toBe(0);
	});

	it('normalizes case, skips soft-deleted accounts and keeps multiple accounts per user', async () => {
		addAccount(fixture.sqlite, { id: 11, userId: 20, email: 'One@CharcoalGo.com' });
		addAccount(fixture.sqlite, { id: 12, userId: 20, email: 'TWO@CHARCOALGO.COM' });
		addAccount(fixture.sqlite, { id: 13, userId: 20, email: 'old@charcoalgo.com', deleted: true });
		addAccount(fixture.sqlite, { id: 14, userId: 20, email: 'outside@example.com' });
		addLink(fixture.sqlite, { accountId: 12 });

		const result = await applyProvisioningReconcile(fixture.d1, {
			domain: 'charcoalgo.com',
			batchSize: 10,
		});

		expect(result.applied.map(({ accountId, action }) => [accountId, action]))
			.toEqual([[11, 'CREATE'], [12, 'RECONCILE']]);
		expect(result.items.find(({ accountId }) => accountId === 13).category).toBe('deleted');
		expect(result.items.some(({ accountId }) => accountId === 14)).toBe(false);
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM provisioning_job').get().count)
			.toBe(2);
	});

	it('limits each apply batch and is idempotent when repeated', async () => {
		addAccount(fixture.sqlite, { id: 21, userId: 30, email: 'first@charcoalgo.com' });
		addAccount(fixture.sqlite, { id: 22, userId: 31, email: 'second@charcoalgo.com' });

		const first = await applyProvisioningReconcile(fixture.d1, {
			domain: 'charcoalgo.com',
			batchSize: 1,
		});
		const repeated = await applyProvisioningReconcile(fixture.d1, {
			domain: 'charcoalgo.com',
			batchSize: 1,
		});

		expect(first.applied).toHaveLength(1);
		expect(repeated.applied).toHaveLength(1);
		expect(repeated.applied[0].jobId).toBe(first.applied[0].jobId);
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM provisioning_job').get().count)
			.toBe(1);
	});

	it('never applies conflicts, orphans or deleted accounts', async () => {
		addAccount(fixture.sqlite, { id: 31, userId: 40, email: 'conflict@charcoalgo.com' });
		addAccount(fixture.sqlite, { id: 32, userId: 41, email: 'deleted@charcoalgo.com', deleted: true });
		addLink(fixture.sqlite, {
			accountId: 31,
			principalId: 'wrong-id',
			desiredState: 'ACTIVE',
			actualState: 'ACTIVE',
		});

		const result = await applyProvisioningReconcile(fixture.d1, {
			domain: 'charcoalgo.com',
			batchSize: 10,
			observedPrincipals: [
				{ principalId: 'right-id', email: 'conflict@charcoalgo.com' },
				{ principalId: 'orphan-id', email: 'orphan@charcoalgo.com' },
			],
		});

		expect(result.applied).toEqual([]);
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM provisioning_job').get().count)
			.toBe(0);
	});

	it('rejects invalid domain and batch-size inputs', async () => {
		await expect(planProvisioningReconcile(fixture.d1, { domain: '' }))
			.rejects.toThrow('domain');
		await expect(applyProvisioningReconcile(fixture.d1, {
			domain: 'charcoalgo.com',
			batchSize: 0,
		})).rejects.toThrow('batchSize');
	});
});

describe('reconcile CLI safety', () => {
	it('defaults to GET dry-run and requires explicit --apply for POST', async () => {
		const requests = [];
		const server = createServer((request, response) => {
			let body = '';
			request.on('data', (chunk) => { body += chunk; });
			request.on('end', () => {
				requests.push({ method: request.method, url: request.url, body });
				response.setHeader('Content-Type', 'application/json');
				response.end(JSON.stringify({
					code: 200,
					data: {
						domain: 'charcoalgo.com',
						mode: request.method === 'POST' ? 'apply' : 'dry-run',
						summary: { total: 0 },
						items: [],
						applied: [],
						password: 'must-never-be-printed',
					},
				}));
			});
		});
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address();
		const env = {
			...process.env,
			CLOUD_MAIL_BASE_URL: `http://127.0.0.1:${port}`,
			CLOUD_MAIL_ADMIN_TOKEN: 'test-token-never-print',
		};

		try {
			const dryRun = await execFileAsync(process.execPath, [scriptPath,
				'--domain', 'charcoalgo.com'], { env });
			const apply = await execFileAsync(process.execPath, [scriptPath,
				'--domain', 'charcoalgo.com', '--apply', '--batch-size', '1'], { env });

			expect(requests.map(({ method }) => method)).toEqual(['GET', 'POST']);
			expect(requests[1].body).toContain('"apply":true');
			expect(dryRun.stdout).toContain('"mode": "dry-run"');
			expect(apply.stdout).toContain('"mode": "apply"');
			expect(`${dryRun.stdout}${apply.stdout}`).not.toContain('must-never-be-printed');
			expect(`${dryRun.stdout}${apply.stdout}`).not.toContain('test-token-never-print');
		} finally {
			await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		}
	});

	it('rejects ambiguous modes before making a request', async () => {
		await expect(execFileAsync(process.execPath, [scriptPath,
			'--domain', 'charcoalgo.com', '--dry-run', '--apply']))
			.rejects.toMatchObject({ code: 2 });
	});
});
