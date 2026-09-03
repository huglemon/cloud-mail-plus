import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createD1Adapter } from './helpers/test-db';
import {
	createAccount,
	createUserWithAccount,
	enqueueProvisioningJob,
	requestAccountAction,
	requestUserAction,
	restoreAccount,
} from '../src/service/account-lifecycle-service';

let sqlite;
let context;

function seedAccount({
	userId = 10,
	email = 'owner@charcoalgo.com',
	actualState = 'ACTIVE',
	desiredState = actualState,
	generation = 1,
	isDel = 0,
} = {}) {
	const account = sqlite.prepare(`
		INSERT INTO account (user_id, email, name, is_del)
		VALUES (?, ?, ?, ?)
		RETURNING account_id AS accountId
	`).get(userId, email, email.split('@')[0], isDel);
	sqlite.prepare(`
		INSERT INTO mail_principal_link (
			account_id, stalwart_principal_id, desired_state, actual_state, generation
		) VALUES (?, ?, ?, ?, ?)
	`).run(
		account.accountId,
		actualState === 'DELETED' ? null : `principal-${account.accountId}`,
		desiredState,
		actualState,
		generation,
	);
	return account.accountId;
}

beforeEach(() => {
	sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE user (
			user_id INTEGER PRIMARY KEY AUTOINCREMENT,
			email TEXT NOT NULL COLLATE NOCASE,
			password TEXT NOT NULL,
			salt TEXT NOT NULL,
			type INTEGER NOT NULL,
			reg_key_id INTEGER NOT NULL DEFAULT 0,
			status INTEGER NOT NULL DEFAULT 0,
			is_del INTEGER NOT NULL DEFAULT 0
		);
		CREATE UNIQUE INDEX idx_user_email_nocase ON user(email COLLATE NOCASE);
		CREATE TABLE account (
			account_id INTEGER PRIMARY KEY AUTOINCREMENT,
			email TEXT NOT NULL COLLATE NOCASE,
			name TEXT NOT NULL DEFAULT '',
			user_id INTEGER NOT NULL,
			is_del INTEGER NOT NULL DEFAULT 0,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		);
		CREATE UNIQUE INDEX idx_account_email_nocase ON account(email COLLATE NOCASE);
		CREATE TABLE mail_principal_link (
			account_id INTEGER PRIMARY KEY,
			stalwart_principal_id TEXT UNIQUE,
			desired_state TEXT NOT NULL,
			actual_state TEXT NOT NULL,
			generation INTEGER NOT NULL DEFAULT 1,
			credential_version INTEGER NOT NULL DEFAULT 0,
			last_error TEXT NOT NULL DEFAULT '',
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
			last_error TEXT NOT NULL DEFAULT '',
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
	context = { env: { db: createD1Adapter(sqlite) } };
	sqlite.prepare(`
		INSERT INTO user (user_id, email, password, salt, type, is_del)
		VALUES (10, 'owner@charcoalgo.com', 'hash', 'salt', 1, 0)
	`).run();
});

describe('account lifecycle atomic primitives', () => {
	it('atomically creates an account, principal link and CREATE outbox job', async () => {
		const result = await createAccount(context, {
			userId: 10,
			email: 'new@charcoalgo.com',
			name: 'New mailbox',
		});

		expect(result.account).toMatchObject({
			userId: 10,
			email: 'new@charcoalgo.com',
			name: 'New mailbox',
			isDel: 0,
		});
		expect(result.provisioning).toMatchObject({
			accountId: result.account.accountId,
			action: 'CREATE',
			generation: 1,
			status: 'PENDING',
		});
		expect(sqlite.prepare(`
			SELECT desired_state, actual_state, generation
			FROM mail_principal_link WHERE account_id = ?
		`).get(result.account.accountId)).toMatchObject({
			desired_state: 'PENDING',
			actual_state: 'UNMANAGED',
			generation: 1,
		});
	});

	it('atomically creates a user, primary account and CREATE outbox job', async () => {
		const result = await createUserWithAccount(context, {
			email: 'atomic@charcoalgo.com',
			passwordHash: 'hash',
			salt: 'salt',
			type: 1,
			name: 'atomic',
		});
		expect(result).toMatchObject({
			account: { email: 'atomic@charcoalgo.com', userId: result.userId },
			provisioning: { action: 'CREATE', status: 'PENDING' },
		});

		sqlite.exec(`
			CREATE TRIGGER reject_user_create_job BEFORE INSERT ON provisioning_job
			WHEN NEW.account_id > 1
			BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END;
		`);
		await expect(createUserWithAccount(context, {
			email: 'rollback-user@charcoalgo.com', passwordHash: 'hash', salt: 'salt', type: 1,
		})).rejects.toThrow('outbox unavailable');
		expect(sqlite.prepare("SELECT COUNT(*) AS count FROM user WHERE email = 'rollback-user@charcoalgo.com'").get().count)
			.toBe(0);
	});

	it('rolls account creation back when the outbox insert fails', async () => {
		sqlite.exec(`
			CREATE TRIGGER reject_create_job BEFORE INSERT ON provisioning_job
			WHEN NEW.action = 'CREATE'
			BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END;
		`);

		await expect(createAccount(context, {
			userId: 10,
			email: 'rollback@charcoalgo.com',
			name: 'Rollback',
		})).rejects.toThrow('outbox unavailable');
		expect(sqlite.prepare('SELECT COUNT(*) AS count FROM account').get().count).toBe(0);
	});

	it('stores hostile input as data instead of executing it as SQL', async () => {
		const hostile = "x'); DROP TABLE account; --@charcoalgo.com";
		await createAccount(context, { userId: 10, email: hostile, name: hostile });

		expect(sqlite.prepare('SELECT email FROM account').get().email).toBe(hostile.toLowerCase());
		expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='account'").get())
			.toBeTruthy();
	});

	it('requests DELETE atomically and retains the account tombstone', async () => {
		const accountId = seedAccount();
		const result = await requestAccountAction(context, { accountId, action: 'DELETE' });

		expect(result.provisioning).toMatchObject({ accountId, action: 'DELETE', generation: 1 });
		expect(sqlite.prepare('SELECT is_del FROM account WHERE account_id = ?').get(accountId).is_del).toBe(1);
		expect(sqlite.prepare(`
			SELECT desired_state, actual_state FROM mail_principal_link WHERE account_id = ?
		`).get(accountId)).toMatchObject({ desired_state: 'DELETE_PENDING', actual_state: 'ACTIVE' });
		expect(sqlite.prepare('SELECT email FROM account WHERE account_id = ?').get(accountId).email)
			.toBe('owner@charcoalgo.com');
	});

	it('reuses the same outbox job when an account action is retried', async () => {
		const accountId = seedAccount();
		const first = await requestAccountAction(context, { accountId, action: 'SUSPEND' });
		const second = await requestAccountAction(context, { accountId, action: 'SUSPEND' });

		expect(second.provisioning.jobId).toBe(first.provisioning.jobId);
		expect(sqlite.prepare("SELECT COUNT(*) AS count FROM provisioning_job WHERE action = 'SUSPEND'").get().count)
			.toBe(1);
	});

	it('restores a deleted principal with a new generation and protects stale jobs', async () => {
		const accountId = seedAccount({ actualState: 'DELETED', desiredState: 'DELETED', isDel: 1 });
		sqlite.prepare(`
			INSERT INTO provisioning_job (
				job_id, account_id, action, generation, idempotency_key, status
			) VALUES ('old-delete', ?, 'DELETE', 1, ?, 'SUCCEEDED')
		`).run(accountId, `provisioning:${accountId}:1:DELETE`);

		const restored = await restoreAccount(context, { accountId });

		expect(restored.provisioning).toMatchObject({ action: 'CREATE', generation: 2 });
		expect(sqlite.prepare(`
			SELECT generation, desired_state, actual_state
			FROM mail_principal_link WHERE account_id = ?
		`).get(accountId)).toMatchObject({
			generation: 2,
			desired_state: 'PENDING',
			actual_state: 'PENDING',
		});
		expect(sqlite.prepare('SELECT is_del FROM account WHERE account_id = ?').get(accountId).is_del).toBe(0);
		expect(sqlite.prepare('SELECT generation, status FROM provisioning_job WHERE job_id = ?').get('old-delete'))
			.toMatchObject({ generation: 1, status: 'SUCCEEDED' });

		// 新 principal 激活后产生的后续动作只能绑定 generation 2；旧 job
		// 即使稍后被重放，也无法代表当前 principal。
		sqlite.prepare(`
			UPDATE mail_principal_link
			SET stalwart_principal_id = 'principal-v2',
				desired_state = 'ACTIVE', actual_state = 'ACTIVE'
			WHERE account_id = ? AND generation = 2
		`).run(accountId);
		sqlite.prepare(`
			UPDATE provisioning_job SET status = 'SUCCEEDED'
			WHERE account_id = ? AND generation = 2 AND action = 'CREATE'
		`).run(accountId);
		const nextDelete = await requestAccountAction(context, { accountId, action: 'DELETE' });
		expect(nextDelete.provisioning).toMatchObject({ action: 'DELETE', generation: 2 });
		expect(nextDelete.provisioning.idempotencyKey).toMatch(
			new RegExp(`^provisioning:${accountId}:2:DELETE:`),
		);
	});

	it('restores a suspended principal with RESUME without changing generation', async () => {
		const accountId = seedAccount({ actualState: 'SUSPENDED', desiredState: 'SUSPENDED', isDel: 1 });
		const restored = await restoreAccount(context, { accountId });

		expect(restored.provisioning).toMatchObject({ action: 'RESUME', generation: 1 });
		expect(sqlite.prepare('SELECT is_del FROM account WHERE account_id = ?').get(accountId).is_del).toBe(0);
	});

	it('restores a historical soft-deleted account that has no principal link', async () => {
		const accountId = sqlite.prepare(`
			INSERT INTO account (user_id, email, name, is_del)
			VALUES (10, 'legacy-deleted@charcoalgo.com', 'legacy', 1)
			RETURNING account_id AS accountId
		`).get().accountId;
		const restored = await restoreAccount(context, { accountId });
		expect(restored.provisioning).toMatchObject({ action: 'CREATE', generation: 1, status: 'PENDING' });
		expect(sqlite.prepare('SELECT desired_state FROM mail_principal_link WHERE account_id = ?').get(accountId).desired_state)
			.toBe('PENDING');
		expect(sqlite.prepare('SELECT is_del FROM account WHERE account_id = ?').get(accountId).is_del).toBe(0);
	});

	it('returns a stable conflict when restore races an unfinished DELETE', async () => {
		const accountId = seedAccount();
		await requestAccountAction(context, { accountId, action: 'DELETE' });
		await expect(restoreAccount(context, { accountId }))
			.rejects.toThrow('Account deletion is still in progress');
	});

	it('requests one atomic action for every user account', async () => {
		const firstId = seedAccount({ email: 'one@charcoalgo.com' });
		const secondId = seedAccount({ email: 'two@charcoalgo.com' });

		const result = await requestUserAction(context, { userId: 10, action: 'DELETE' });

		expect(result.map(({ accountId }) => accountId)).toEqual([firstId, secondId]);
		expect(sqlite.prepare("SELECT COUNT(*) AS count FROM provisioning_job WHERE action = 'DELETE'").get().count)
			.toBe(2);
		expect(sqlite.prepare('SELECT COUNT(*) AS count FROM account WHERE is_del = 1').get().count).toBe(2);
	});

	it('supports repeated suspend/resume cycles with a fresh operation key', async () => {
		const accountId = seedAccount();
		const first = await requestAccountAction(context, { accountId, action: 'SUSPEND' });
		sqlite.prepare("UPDATE provisioning_job SET status = 'SUCCEEDED' WHERE job_id = ?").run(first.provisioning.jobId);
		sqlite.prepare("UPDATE mail_principal_link SET desired_state = 'SUSPENDED', actual_state = 'SUSPENDED' WHERE account_id = ?").run(accountId);
		const resumed = await requestAccountAction(context, { accountId, action: 'RESUME' });
		sqlite.prepare("UPDATE provisioning_job SET status = 'SUCCEEDED' WHERE job_id = ?").run(resumed.provisioning.jobId);
		sqlite.prepare("UPDATE mail_principal_link SET desired_state = 'ACTIVE', actual_state = 'ACTIVE' WHERE account_id = ?").run(accountId);
		const second = await requestAccountAction(context, { accountId, action: 'SUSPEND' });
		expect(second.provisioning.jobId).not.toBe(first.provisioning.jobId);
		expect(second.provisioning.idempotencyKey).not.toBe(first.provisioning.idempotencyKey);
	});

	it('supersedes a pending CREATE when the mailbox is deleted immediately', async () => {
		const created = await createAccount(context, { userId: 10, email: 'quick-delete@charcoalgo.com' });
		const deleted = await requestAccountAction(context, {
			accountId: created.account.accountId,
			action: 'DELETE',
		});
		expect(sqlite.prepare('SELECT status FROM provisioning_job WHERE job_id = ?').get(created.provisioning.jobId).status)
			.toBe('SUPERSEDED');
		expect(deleted.provisioning.action).toBe('DELETE');
	});

	it('does not supersede a RUNNING remote operation with the opposite action', async () => {
		const accountId = seedAccount();
		const suspended = await requestAccountAction(context, { accountId, action: 'SUSPEND' });
		sqlite.prepare("UPDATE provisioning_job SET status = 'RUNNING' WHERE job_id = ?")
			.run(suspended.provisioning.jobId);
		await expect(requestAccountAction(context, { accountId, action: 'RESUME' }))
			.rejects.toThrow('operation is still running');
		expect(sqlite.prepare('SELECT status FROM provisioning_job WHERE job_id = ?').get(suspended.provisioning.jobId).status)
			.toBe('RUNNING');
	});

	it('allows mixed ACTIVE and historical UNMANAGED accounts to be suspended', async () => {
		seedAccount({ email: 'active@charcoalgo.com' });
		seedAccount({ email: 'legacy@charcoalgo.com', actualState: 'UNMANAGED' });
		const rows = await requestUserAction(context, { userId: 10, action: 'SUSPEND' });
		expect(rows).toHaveLength(2);
		expect(sqlite.prepare("SELECT COUNT(*) AS count FROM provisioning_job WHERE action = 'SUSPEND'").get().count)
			.toBe(2);
	});

	it('does not partially mutate a user when one principal transition is invalid', async () => {
		seedAccount({ email: 'active@charcoalgo.com' });
		seedAccount({ email: 'deleted@charcoalgo.com', actualState: 'DELETED' });

		await expect(requestUserAction(context, { userId: 10, action: 'SUSPEND' }))
			.rejects.toThrow('Invalid SUSPEND transition');
		expect(sqlite.prepare("SELECT COUNT(*) AS count FROM provisioning_job WHERE action = 'SUSPEND'").get().count)
			.toBe(0);
		expect(sqlite.prepare("SELECT COUNT(*) AS count FROM mail_principal_link WHERE desired_state = 'SUSPEND_PENDING'").get().count)
			.toBe(0);
	});

	it('enqueues only the minimal job identity and keeps the D1 outbox on Queue failure', async () => {
		const accountId = seedAccount();
		const { provisioning } = await requestAccountAction(context, { accountId, action: 'SUSPEND' });
		const send = vi.fn().mockRejectedValue(new Error('queue unavailable'));

		await expect(enqueueProvisioningJob({ PROVISIONING_QUEUE: { send } }, provisioning))
			.rejects.toThrow('queue unavailable');
		expect(send).toHaveBeenCalledWith({
			version: 1,
			jobId: provisioning.jobId,
			idempotencyKey: provisioning.idempotencyKey,
		});
		expect(sqlite.prepare('SELECT status FROM provisioning_job WHERE job_id = ?').get(provisioning.jobId).status)
			.toBe('PENDING');
	});
});
