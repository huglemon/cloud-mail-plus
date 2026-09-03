import { beforeEach, describe, expect, it } from 'vitest';
import { createProvisioningTestDb } from './helpers/test-db';

let serviceModule = {};
try {
	serviceModule = await import('../src/service/account-provisioning-service');
} catch (error) {
	if (error?.code !== 'ERR_MODULE_NOT_FOUND' && !String(error).includes('Failed to load url')) {
		throw error;
	}
}

const accountProvisioningService = serviceModule.default;
const {
	claimProvisioningJob,
	recordProvisioningFailure,
	recordProvisioningPermanentFailure,
	recordProvisioningSuccess,
	requestProvisioning,
	restoreProvisioning,
} = serviceModule;

let testDb;

beforeEach(() => {
	testDb = createProvisioningTestDb();
	testDb.sqlite.exec(`
		CREATE TABLE mail_principal_link (
			account_id INTEGER PRIMARY KEY,
			stalwart_principal_id TEXT UNIQUE,
			desired_state TEXT NOT NULL,
			actual_state TEXT NOT NULL,
			generation INTEGER NOT NULL DEFAULT 1,
			credential_version INTEGER NOT NULL DEFAULT 0,
			last_error TEXT,
			retry_at TEXT,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		);
		CREATE TABLE provisioning_job (
			job_id TEXT PRIMARY KEY,
			account_id INTEGER NOT NULL,
			action TEXT NOT NULL,
			generation INTEGER NOT NULL,
			idempotency_key TEXT NOT NULL UNIQUE,
			status TEXT NOT NULL,
			attempts INTEGER NOT NULL DEFAULT 0,
			next_attempt_at TEXT,
			last_error TEXT,
			claim_token TEXT,
			lease_until TEXT,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			completed_time TEXT
		);
		CREATE UNIQUE INDEX idx_provisioning_job_one_active
			ON provisioning_job(account_id, generation)
			WHERE status IN ('PENDING', 'RUNNING', 'RETRY_WAIT');
	`);
	testDb.sqlite.prepare(`
		INSERT INTO account (account_id, user_id, email, is_del)
		VALUES (1, 10, 'owner@charcoalgo.com', 0)
	`).run();
});

function expectContract() {
	expect(accountProvisioningService, '模块必须提供默认 service 导出').toBeTruthy();
	expect(requestProvisioning, '缺少 requestProvisioning(db, input)').toBeTypeOf('function');
	expect(recordProvisioningFailure, '缺少 recordProvisioningFailure(db, input)').toBeTypeOf('function');
	expect(recordProvisioningSuccess, '缺少 recordProvisioningSuccess(db, input)').toBeTypeOf('function');
	expect(claimProvisioningJob, '缺少 claimProvisioningJob(db, input)').toBeTypeOf('function');
	expect(restoreProvisioning, '缺少 restoreProvisioning(db, input)').toBeTypeOf('function');
}

describe('account provisioning state machine', () => {
	it('creates one idempotent CREATE job for the same account generation', async () => {
		expectContract();
		const input = { accountId: 1, action: 'CREATE', generation: 1 };

		const first = await requestProvisioning(testDb.d1, input);
		const second = await requestProvisioning(testDb.d1, input);

		expect(second.jobId).toBe(first.jobId);
		expect(
			testDb.sqlite.prepare("SELECT COUNT(*) AS count FROM provisioning_job WHERE action = 'CREATE'").get().count,
		).toBe(1);
	});

	it('uses exponential retry backoff and records the failure', async () => {
		expectContract();
		const { jobId } = await requestProvisioning(testDb.d1, {
			accountId: 1,
			action: 'CREATE',
			generation: 1,
		});
		const now = new Date('2026-09-03T00:00:00.000Z');
		const firstClaim = await claimProvisioningJob(testDb.d1, { jobId, now });

		const first = await recordProvisioningFailure(testDb.d1, {
			jobId,
			claimToken: firstClaim.claimToken,
			now,
			baseDelayMs: 1_000,
			maxAttempts: 3,
			error: new Error('bridge unavailable'),
		});
		const secondClaim = await claimProvisioningJob(testDb.d1, {
			jobId,
			now: new Date(first.nextAttemptAt),
		});
		const second = await recordProvisioningFailure(testDb.d1, {
			jobId,
			claimToken: secondClaim.claimToken,
			now: new Date(first.nextAttemptAt),
			baseDelayMs: 1_000,
			maxAttempts: 3,
			error: new Error('bridge unavailable'),
		});

		expect(first).toMatchObject({ status: 'RETRY_WAIT', attempts: 1 });
		expect(new Date(first.nextAttemptAt).getTime()).toBe(now.getTime() + 1_000);
		expect(second).toMatchObject({ status: 'RETRY_WAIT', attempts: 2 });
		expect(new Date(second.nextAttemptAt).getTime()).toBe(now.getTime() + 3_000);
	});

	it('moves a job to FAILED_MANUAL after the maximum retry count', async () => {
		expectContract();
		const { jobId } = await requestProvisioning(testDb.d1, {
			accountId: 1,
			action: 'CREATE',
			generation: 1,
		});

		let now = new Date('2026-09-03T00:00:00.000Z');
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			const claim = await claimProvisioningJob(testDb.d1, { jobId, now });
			const failure = await recordProvisioningFailure(testDb.d1, {
				jobId,
				claimToken: claim.claimToken,
				now,
				baseDelayMs: 1_000,
				maxAttempts: 3,
				error: new Error('bridge unavailable'),
			});
			if (failure.nextAttemptAt) now = new Date(failure.nextAttemptAt);
		}

		expect(testDb.sqlite.prepare('SELECT status, attempts FROM provisioning_job WHERE job_id = ?').get(jobId))
			.toMatchObject({ status: 'FAILED_MANUAL', attempts: 3 });
	});

	it('claims CREATE atomically and records the active principal', async () => {
		expectContract();
		const { jobId } = await requestProvisioning(testDb.d1, {
			accountId: 1,
			action: 'CREATE',
			generation: 1,
		});

		const claim = await claimProvisioningJob(testDb.d1, { jobId });
		expect(claim).toMatchObject({ claimed: true, action: 'CREATE' });
		await expect(recordProvisioningSuccess(testDb.d1, {
			jobId,
			claimToken: claim.claimToken,
			principalId: 'principal-1',
		})).resolves.toMatchObject({ succeeded: true, actualState: 'ACTIVE' });

		expect(testDb.sqlite.prepare('SELECT status FROM provisioning_job WHERE job_id = ?').get(jobId).status)
			.toBe('SUCCEEDED');
		expect(testDb.sqlite.prepare(`
			SELECT stalwart_principal_id, desired_state, actual_state
			FROM mail_principal_link WHERE account_id = 1
		`).get()).toMatchObject({
			stalwart_principal_id: 'principal-1',
			desired_state: 'ACTIVE',
			actual_state: 'ACTIVE',
		});
	});

	it('refuses a stale DELETE job after the principal generation changes', async () => {
		expectContract();
		testDb.sqlite.prepare(`
			INSERT INTO mail_principal_link (
				account_id, stalwart_principal_id, desired_state, actual_state, generation
			) VALUES (1, 'principal-v1', 'ACTIVE', 'ACTIVE', 1)
		`).run();
		const { jobId } = await requestProvisioning(testDb.d1, {
			accountId: 1,
			action: 'DELETE',
			generation: 1,
		});
		testDb.sqlite.prepare(`
			UPDATE mail_principal_link
			SET stalwart_principal_id = 'principal-v2', generation = 2,
				desired_state = 'ACTIVE', actual_state = 'ACTIVE'
			WHERE account_id = 1
		`).run();

		await expect(claimProvisioningJob(testDb.d1, { jobId }))
			.resolves.toMatchObject({ claimed: false, reason: 'STALE_GENERATION' });
		expect(testDb.sqlite.prepare('SELECT status FROM provisioning_job WHERE job_id = ?').get(jobId).status)
			.toBe('CANCELLED_STALE');
	});

	it('ignores a caller-supplied generation and claims against persisted state', async () => {
		const { jobId } = await requestProvisioning(testDb.d1, {
			accountId: 1,
			action: 'CREATE',
			generation: 1,
		});

		await expect(claimProvisioningJob(testDb.d1, { jobId, generation: 999 }))
			.resolves.toMatchObject({ claimed: true, generation: 1 });
		expect(testDb.sqlite.prepare('SELECT status FROM provisioning_job WHERE job_id = ?').get(jobId).status)
			.toBe('RUNNING');
	});

	it('reclaims an expired RUNNING lease and fences the stale worker', async () => {
		const { jobId } = await requestProvisioning(testDb.d1, {
			accountId: 1, action: 'CREATE', generation: 1,
		});
		const started = new Date('2026-09-03T00:00:00.000Z');
		const first = await claimProvisioningJob(testDb.d1, {
			jobId, now: started, leaseMs: 1_000, claimToken: 'worker-1',
		});
		await expect(claimProvisioningJob(testDb.d1, {
			jobId, now: new Date(started.getTime() + 999), claimToken: 'worker-2',
		})).resolves.toMatchObject({ claimed: false });
		const second = await claimProvisioningJob(testDb.d1, {
			jobId, now: new Date(started.getTime() + 1_000), claimToken: 'worker-2',
		});
		expect(second).toMatchObject({ claimed: true, claimToken: 'worker-2' });
		await expect(recordProvisioningSuccess(testDb.d1, {
			jobId, claimToken: first.claimToken, principalId: 'stale-principal',
		})).rejects.toThrow('not running');
		await expect(recordProvisioningSuccess(testDb.d1, {
			jobId, claimToken: second.claimToken, principalId: 'principal-2',
		})).resolves.toMatchObject({ succeeded: true });
	});

	it('does not let a late permanent failure overwrite a successful principal', async () => {
		const { jobId } = await requestProvisioning(testDb.d1, {
			accountId: 1,
			action: 'CREATE',
			generation: 1,
		});
		const claim = await claimProvisioningJob(testDb.d1, { jobId });
		await recordProvisioningSuccess(testDb.d1, { jobId, claimToken: claim.claimToken, principalId: 'principal-1' });

		await expect(recordProvisioningPermanentFailure(testDb.d1, {
			jobId,
			error: new Error('late timeout'),
		})).rejects.toThrow('not running');
		expect(testDb.sqlite.prepare(`
			SELECT desired_state, actual_state FROM mail_principal_link WHERE account_id = 1
		`).get()).toMatchObject({ desired_state: 'ACTIVE', actual_state: 'ACTIVE' });
	});

	it('rejects invalid transitions and competing active jobs', async () => {
		testDb.sqlite.prepare(`
			INSERT INTO mail_principal_link (
				account_id, stalwart_principal_id, desired_state, actual_state, generation
			) VALUES (1, 'principal-1', 'ACTIVE', 'ACTIVE', 1)
		`).run();

		await expect(requestProvisioning(testDb.d1, {
			accountId: 1,
			action: 'CREATE',
			generation: 1,
		})).rejects.toThrow('Invalid CREATE transition');
		await requestProvisioning(testDb.d1, { accountId: 1, action: 'SUSPEND', generation: 1 });
		await expect(requestProvisioning(testDb.d1, {
			accountId: 1,
			action: 'DELETE',
			generation: 1,
		})).rejects.toThrow('Active SUSPEND provisioning job');
		expect(testDb.sqlite.prepare(`
			SELECT COUNT(*) AS count FROM provisioning_job
			WHERE account_id = 1 AND status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')
		`).get().count).toBe(1);
	});

	it('does not mark an unmanaged RECONCILE active without a principal id', async () => {
		testDb.sqlite.prepare(`
			INSERT INTO mail_principal_link (
				account_id, desired_state, actual_state, generation
			) VALUES (1, 'UNMANAGED', 'UNMANAGED', 1)
		`).run();
		const { jobId } = await requestProvisioning(testDb.d1, {
			accountId: 1,
			action: 'RECONCILE',
			generation: 1,
		});
		const claim = await claimProvisioningJob(testDb.d1, { jobId });

		await expect(recordProvisioningSuccess(testDb.d1, { jobId, claimToken: claim.claimToken }))
			.rejects.toThrow('principalId is required after RECONCILE');
		expect(testDb.sqlite.prepare(`
			SELECT stalwart_principal_id, actual_state
			FROM mail_principal_link WHERE account_id = 1
		`).get()).toMatchObject({ stalwart_principal_id: null, actual_state: 'PROVISIONING' });
		expect(testDb.sqlite.prepare('SELECT status FROM provisioning_job WHERE job_id = ?').get(jobId).status)
			.toBe('RUNNING');
	});

	it('restores a deleted principal with a new generation and CREATE job', async () => {
		expectContract();
		testDb.sqlite.prepare(`
			INSERT INTO mail_principal_link (
				account_id, stalwart_principal_id, desired_state, actual_state, generation
			) VALUES (1, 'principal-v1', 'DELETED', 'DELETED', 1)
		`).run();

		const restored = await restoreProvisioning(testDb.d1, { accountId: 1 });

		expect(restored).toMatchObject({
			accountId: 1,
			generation: 2,
			desiredState: 'PENDING',
		});
		expect(testDb.sqlite.prepare('SELECT generation, desired_state FROM mail_principal_link WHERE account_id = 1').get())
			.toMatchObject({ generation: 2, desired_state: 'PENDING' });
		expect(testDb.sqlite.prepare("SELECT action, generation, status FROM provisioning_job WHERE account_id = 1").get())
			.toMatchObject({ action: 'CREATE', generation: 2, status: 'PENDING' });
	});
});
