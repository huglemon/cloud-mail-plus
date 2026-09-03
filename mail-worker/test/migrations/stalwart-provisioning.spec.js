import { beforeEach, describe, expect, it } from 'vitest';
import { createProvisioningTestDb } from '../helpers/test-db';

const initModule = await import('../../src/init/init');
const migrateStalwartProvisioning = initModule.migrateStalwartProvisioning;

let testDb;

beforeEach(() => {
	testDb = createProvisioningTestDb();
});

async function runMigration(db = testDb.d1) {
	expect(
		migrateStalwartProvisioning,
		'请从 src/init/init.js 导出 migrateStalwartProvisioning(db)',
	).toBeTypeOf('function');
	await migrateStalwartProvisioning(db);
}

function tableNames() {
	return testDb.sqlite
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
		.all()
		.map(({ name }) => name);
}

function seedAccount({ accountId, email, isDel = 0 }) {
	testDb.sqlite.prepare(`
		INSERT INTO account (account_id, user_id, email, is_del)
		VALUES (?, 1, ?, ?)
	`).run(accountId, email, isDel);
}

describe('Stalwart provisioning migration', () => {
	it('creates mail_domain, mail_principal_link, and provisioning_job', async () => {
		await runMigration();

		expect(tableNames()).toEqual(expect.arrayContaining([
			'mail_domain',
			'mail_principal_link',
			'provisioning_job',
		]));
	});

	it('enforces unique account and Stalwart principal mappings', async () => {
		seedAccount({ accountId: 1, email: 'one@charcoalgo.com' });
		seedAccount({ accountId: 2, email: 'two@charcoalgo.com' });
		await runMigration();

		testDb.sqlite.prepare(`
			UPDATE mail_principal_link
			SET stalwart_principal_id = 'principal-1'
			WHERE account_id = 1
		`).run();

		const duplicateAccount = testDb.sqlite.prepare(`
			INSERT INTO mail_principal_link (
				account_id, stalwart_principal_id, desired_state, actual_state, generation
			) VALUES (?, ?, 'ACTIVE', 'ACTIVE', 1)
		`);
		const duplicatePrincipal = testDb.sqlite.prepare(`
			UPDATE mail_principal_link
			SET stalwart_principal_id = ?
			WHERE account_id = ?
		`);

		expect(() => duplicateAccount.run(1, 'principal-2')).toThrow(/unique/i);
		expect(() => duplicatePrincipal.run('principal-1', 2)).toThrow(/unique/i);
	});

	it('enforces unique provisioning idempotency keys', async () => {
		seedAccount({ accountId: 1, email: 'one@charcoalgo.com' });
		await runMigration();

		const insert = testDb.sqlite.prepare(`
			INSERT INTO provisioning_job (
				job_id, account_id, action, generation, idempotency_key, status, attempts
			) VALUES (?, 1, 'CREATE', 1, 'account:1:create:1', 'PENDING', 0)
		`);
		insert.run('job-1');

		expect(() => insert.run('job-2')).toThrow(/unique/i);
	});

	it('allows only one active job per account generation', async () => {
		seedAccount({ accountId: 1, email: 'one@charcoalgo.com' });
		await runMigration();
		const insert = testDb.sqlite.prepare(`
			INSERT INTO provisioning_job (
				job_id, account_id, action, generation, idempotency_key, status, attempts
			) VALUES (?, 1, ?, 1, ?, ?, 0)
		`);
		insert.run('job-1', 'CREATE', 'job-1', 'PENDING');

		expect(() => insert.run('job-2', 'DELETE', 'job-2', 'RUNNING')).toThrow(/unique/i);
		expect(() => insert.run('job-3', 'CREATE', 'job-3', 'SUCCEEDED')).not.toThrow();
	});

	it('enforces case-insensitive domain uniqueness', async () => {
		await runMigration();
		const insert = testDb.sqlite.prepare(`
			INSERT INTO mail_domain (domain) VALUES (?)
		`);
		insert.run('charcoalgo.com');
		expect(() => insert.run('CharcoalGo.COM')).toThrow(/unique/i);
	});

	it('is idempotent when the migration runs repeatedly', async () => {
		seedAccount({ accountId: 1, email: 'one@charcoalgo.com' });

		await runMigration();
		await expect(runMigration()).resolves.toBeUndefined();

		const links = testDb.sqlite
			.prepare('SELECT * FROM mail_principal_link WHERE account_id = 1')
			.all();
		expect(links).toHaveLength(1);

		testDb.sqlite.prepare(`
			UPDATE mail_principal_link
			SET desired_state = 'ACTIVE', actual_state = 'ACTIVE'
			WHERE account_id = 1
		`).run();
		await runMigration();
		expect(testDb.sqlite.prepare(`
			SELECT desired_state, actual_state FROM mail_principal_link WHERE account_id = 1
		`).get()).toMatchObject({ desired_state: 'ACTIVE', actual_state: 'ACTIVE' });
	});

	it('upgrades a legacy provisioning_job table with lease fencing columns', async () => {
		testDb.sqlite.exec(`
			CREATE TABLE provisioning_job (
				job_id TEXT PRIMARY KEY, account_id INTEGER NOT NULL, action TEXT NOT NULL,
				generation INTEGER NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT,
				create_time TEXT, update_time TEXT, completed_time TEXT
			)
		`);
		await runMigration();
		const columns = testDb.sqlite.prepare('PRAGMA table_info(provisioning_job)').all().map(({ name }) => name);
		expect(columns).toEqual(expect.arrayContaining(['claim_token', 'lease_until']));
		await expect(runMigration()).resolves.toBeUndefined();
	});

	it('backfills historical active accounts as UNMANAGED without creating jobs', async () => {
		seedAccount({ accountId: 1, email: 'existing@charcoalgo.com' });
		await runMigration();

		const link = testDb.sqlite
			.prepare('SELECT * FROM mail_principal_link WHERE account_id = 1')
			.get();
		expect(link).toMatchObject({
			account_id: 1,
			desired_state: 'UNMANAGED',
			actual_state: 'UNMANAGED',
			generation: 1,
		});
		expect(testDb.sqlite.prepare('SELECT COUNT(*) AS count FROM provisioning_job').get().count).toBe(0);
	});

	it('does not create a principal link for historical soft-deleted accounts', async () => {
		seedAccount({ accountId: 1, email: 'deleted@charcoalgo.com', isDel: 1 });
		await runMigration();

		expect(
			testDb.sqlite.prepare('SELECT * FROM mail_principal_link WHERE account_id = 1').get(),
		).toBeUndefined();
	});

	it('propagates real SQL errors instead of swallowing them', async () => {
		const failingDb = {
			prepare() {
				throw new Error('synthetic SQL failure');
			},
			exec() {
				throw new Error('synthetic SQL failure');
			},
			batch() {
				throw new Error('synthetic SQL failure');
			},
		};

		await expect(runMigration(failingDb)).rejects.toThrow('synthetic SQL failure');
	});
});
