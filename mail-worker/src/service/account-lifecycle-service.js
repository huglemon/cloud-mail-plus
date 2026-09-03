import { buildIdempotencyKey } from './provisioning-job-service';

export const PROVISIONING_MESSAGE_VERSION = 1;

const ACTION_CONFIG = Object.freeze({
	SUSPEND: Object.freeze({ desiredState: 'SUSPEND_PENDING', allowedActualStates: ['ACTIVE', 'UNMANAGED', 'PENDING', 'PROVISIONING', 'RETRY_WAIT', 'FAILED_MANUAL', 'RESUME_PENDING'] }),
	RESUME: Object.freeze({ desiredState: 'RESUME_PENDING', allowedActualStates: ['SUSPENDED', 'SUSPEND_PENDING', 'UNMANAGED', 'PENDING', 'PROVISIONING', 'RETRY_WAIT', 'FAILED_MANUAL'] }),
	DELETE: Object.freeze({ desiredState: 'DELETE_PENDING', allowedActualStates: ['ACTIVE', 'SUSPENDED', 'UNMANAGED', 'PENDING', 'PROVISIONING', 'RETRY_WAIT', 'FAILED_MANUAL', 'SUSPEND_PENDING', 'RESUME_PENDING'] }),
});

function databaseOf(c) {
	const db = c?.env?.db;
	if (!db?.prepare || !db?.batch) throw new TypeError('D1 database binding is required');
	return db;
}

function positiveInteger(value, name) {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1) throw new TypeError(`${name} must be a positive integer`);
	return parsed;
}

function requiredString(value, name) {
	if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is required`);
	return value.trim();
}

function normalizeAction(action) {
	const normalized = String(action || '').toUpperCase();
	if (!Object.hasOwn(ACTION_CONFIG, normalized)) {
		throw new TypeError('action must be SUSPEND, RESUME or DELETE');
	}
	return normalized;
}

function makeJobId() {
	return crypto.randomUUID();
}

function mapAccount(row) {
	if (!row) return null;
	return {
		accountId: row.account_id,
		userId: row.user_id,
		email: row.email,
		name: row.name,
		isDel: row.is_del,
	};
}

function mapJob(row) {
	if (!row) return null;
	return {
		jobId: row.job_id,
		accountId: row.account_id,
		action: row.action,
		generation: row.generation,
		idempotencyKey: row.idempotency_key,
		status: row.status,
		attempts: row.attempts,
		nextAttemptAt: row.next_attempt_at,
		lastError: row.last_error,
	};
}

async function selectAccount(db, accountId) {
	return db.prepare(`
		SELECT account_id, user_id, email, name, is_del
		FROM account WHERE account_id = ?
	`).bind(accountId).first();
}

async function selectLifecycleAccount(db, accountId) {
	return db.prepare(`
		SELECT
			a.account_id, a.user_id, a.email, a.name, a.is_del,
			p.generation, p.desired_state, p.actual_state
			, p.stalwart_principal_id
		FROM account a
		LEFT JOIN mail_principal_link p ON p.account_id = a.account_id
		WHERE a.account_id = ?
	`).bind(accountId).first();
}

async function selectJobByKey(db, idempotencyKey) {
	return mapJob(await db.prepare(`
		SELECT job_id, account_id, action, generation, idempotency_key,
		       status, attempts, next_attempt_at, last_error
		FROM provisioning_job WHERE idempotency_key = ?
	`).bind(idempotencyKey).first());
}

async function selectJobById(db, jobId) {
	return mapJob(await db.prepare(`
		SELECT job_id, account_id, action, generation, idempotency_key,
		       status, attempts, next_attempt_at, last_error
		FROM provisioning_job WHERE job_id = ?
	`).bind(jobId).first());
}

async function selectActiveJob(db, accountId, generation) {
	return mapJob(await db.prepare(`
		SELECT job_id, account_id, action, generation, idempotency_key,
		       status, attempts, next_attempt_at, last_error
		FROM provisioning_job
		WHERE account_id = ? AND generation = ?
		  AND status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')
		ORDER BY create_time DESC LIMIT 1
	`).bind(accountId, generation).first());
}

function activeJobGuardSql() {
	return `NOT EXISTS (
		SELECT 1 FROM provisioning_job active
		WHERE active.account_id = mail_principal_link.account_id
		  AND active.generation = mail_principal_link.generation
		  AND active.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')
	)`;
}

function actionStatements(db, row, action, jobId, { restoreLocal = false, supersedeJobId = null } = {}) {
	const config = ACTION_CONFIG[action];
	const placeholders = config.allowedActualStates.map(() => '?').join(', ');
	const idempotencyKey = `${buildIdempotencyKey(row.account_id, row.generation, action)}:${jobId}`;
	const statements = [];
	if (supersedeJobId) {
		statements.push(db.prepare(`
			UPDATE provisioning_job
			SET status = 'SUPERSEDED', claim_token = NULL, lease_until = NULL,
				update_time = CURRENT_TIMESTAMP
			WHERE job_id = ? AND status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')
		`).bind(supersedeJobId));
	}
	statements.push(
		db.prepare(`
			UPDATE mail_principal_link
			SET desired_state = ?, last_error = '', retry_at = NULL,
				update_time = CURRENT_TIMESTAMP
			WHERE account_id = ? AND generation = ?
			  AND actual_state IN (${placeholders})
			  AND ${activeJobGuardSql()}
		`).bind(
			config.desiredState,
			row.account_id,
			row.generation,
			...config.allowedActualStates,
		),
		// The scalar subquery deliberately yields NULL if a concurrent state change
		// invalidates this transition. account_id is NOT NULL, so SQLite aborts the
		// complete D1 batch instead of committing only part of a user-wide action.
		db.prepare(`
			INSERT INTO provisioning_job (
				job_id, account_id, action, generation, idempotency_key,
				status, attempts, next_attempt_at, last_error
			) VALUES (
				?,
				(SELECT account_id FROM mail_principal_link
				 WHERE account_id = ? AND generation = ? AND desired_state = ?
				   AND actual_state IN (${placeholders})),
				?, ?, ?, 'PENDING', 0, NULL, ''
			)
		`).bind(
			jobId,
			row.account_id,
			row.generation,
			config.desiredState,
			...config.allowedActualStates,
			action,
			row.generation,
			idempotencyKey,
		),
	);

	if (action === 'DELETE' || restoreLocal) {
		statements.push(db.prepare(`
			UPDATE account
			SET is_del = ?
			WHERE account_id = ?
			  AND EXISTS (SELECT 1 FROM provisioning_job WHERE job_id = ?)
		`).bind(action === 'DELETE' ? 1 : 0, row.account_id, jobId));
	}

	return { statements, idempotencyKey };
}

function assertActionTransition(row, action, { allowDeleted = false } = {}) {
	if (!row) throw new Error('Account not found');
	if (!row.generation || !row.actual_state) throw new Error('Principal lifecycle state not found');
	if (!allowDeleted && row.is_del !== 0) throw new Error('Account is not active');
	if (!ACTION_CONFIG[action].allowedActualStates.includes(row.actual_state)) {
		throw new Error(`Invalid ${action} transition`);
	}
}

/**
 * 原子创建本地邮箱、principal link 和 CREATE outbox。
 * 所有外部输入均通过 D1 bind 传递，不参与 SQL 文本拼接。
 */
export async function createAccount(c, { userId, email, name = '' }) {
	const db = databaseOf(c);
	const normalizedUserId = positiveInteger(userId, 'userId');
	const normalizedEmail = requiredString(email, 'email').toLowerCase();
	const normalizedName = typeof name === 'string' ? name.trim() : '';
	const jobId = makeJobId();

	await db.batch([
		db.prepare(`
			INSERT INTO account (user_id, email, name, is_del)
			VALUES (?, ?, ?, 0)
		`).bind(normalizedUserId, normalizedEmail, normalizedName),
		db.prepare(`
			INSERT INTO mail_principal_link (
				account_id, desired_state, actual_state, generation,
				credential_version, last_error, retry_at
			)
			SELECT account_id, 'PENDING', 'UNMANAGED', 1, 0, '', NULL
			FROM account
			WHERE email COLLATE NOCASE = ? AND user_id = ? AND is_del = 0
		`).bind(normalizedEmail, normalizedUserId),
		db.prepare(`
			INSERT INTO provisioning_job (
				job_id, account_id, action, generation, idempotency_key,
				status, attempts, next_attempt_at, last_error
			) VALUES (
				?,
				(SELECT account_id FROM account
				 WHERE email COLLATE NOCASE = ? AND user_id = ? AND is_del = 0),
				'CREATE', 1,
				'provisioning:' || (SELECT account_id FROM account
				 WHERE email COLLATE NOCASE = ? AND user_id = ? AND is_del = 0) || ':1:CREATE',
				'PENDING', 0, NULL, ''
			)
		`).bind(jobId, normalizedEmail, normalizedUserId, normalizedEmail, normalizedUserId),
	]);

	const accountRow = await db.prepare(`
		SELECT account_id, user_id, email, name, is_del
		FROM account WHERE email COLLATE NOCASE = ? AND user_id = ?
	`).bind(normalizedEmail, normalizedUserId).first();
	const job = await selectJobById(db, jobId);
	if (!accountRow || !job) throw new Error('Atomic account creation did not complete');
	return { account: mapAccount(accountRow), provisioning: job };
}

/** 原子创建用户、主邮箱、principal link 和 CREATE outbox，避免留下孤立用户。 */
export async function createUserWithAccount(c, {
	email,
	passwordHash,
	salt,
	type,
	regKeyId = 0,
	name = '',
}) {
	const db = databaseOf(c);
	const normalizedEmail = requiredString(email, 'email').toLowerCase();
	const normalizedHash = requiredString(passwordHash, 'passwordHash');
	const normalizedSalt = requiredString(salt, 'salt');
	const normalizedType = positiveInteger(type, 'type');
	const normalizedRegKeyId = Number(regKeyId) || 0;
	const normalizedName = typeof name === 'string' ? name.trim() : '';
	const jobId = makeJobId();

	await db.batch([
		db.prepare(`
			INSERT INTO user (email, password, salt, type, reg_key_id, is_del)
			VALUES (?, ?, ?, ?, ?, 0)
		`).bind(normalizedEmail, normalizedHash, normalizedSalt, normalizedType, normalizedRegKeyId),
		db.prepare(`
			INSERT INTO account (user_id, email, name, is_del)
			SELECT user_id, ?, ?, 0 FROM user
			WHERE email COLLATE NOCASE = ? AND is_del = 0
		`).bind(normalizedEmail, normalizedName, normalizedEmail),
		db.prepare(`
			INSERT INTO mail_principal_link (
				account_id, desired_state, actual_state, generation,
				credential_version, last_error, retry_at
			)
			SELECT account_id, 'PENDING', 'UNMANAGED', 1, 0, '', NULL
			FROM account WHERE email COLLATE NOCASE = ? AND is_del = 0
		`).bind(normalizedEmail),
		db.prepare(`
			INSERT INTO provisioning_job (
				job_id, account_id, action, generation, idempotency_key,
				status, attempts, next_attempt_at, last_error
			) VALUES (
				?,
				(SELECT account_id FROM account WHERE email COLLATE NOCASE = ? AND is_del = 0),
				'CREATE', 1,
				'provisioning:' || (SELECT account_id FROM account
					WHERE email COLLATE NOCASE = ? AND is_del = 0) || ':1:CREATE',
				'PENDING', 0, NULL, ''
			)
		`).bind(jobId, normalizedEmail, normalizedEmail),
	]);

	const userRow = await db.prepare(`
		SELECT user_id FROM user WHERE email COLLATE NOCASE = ? AND is_del = 0
	`).bind(normalizedEmail).first();
	const accountRow = await db.prepare(`
		SELECT account_id, user_id, email, name, is_del
		FROM account WHERE email COLLATE NOCASE = ? AND is_del = 0
	`).bind(normalizedEmail).first();
	const job = await selectJobById(db, jobId);
	if (!userRow || !accountRow || !job) throw new Error('Atomic user creation did not complete');
	return { userId: userRow.user_id, account: mapAccount(accountRow), provisioning: job };
}

/** 原子请求单个邮箱的暂停、恢复或删除。DELETE 只软删并保留 tombstone。 */
export async function requestAccountAction(c, { accountId, action }) {
	const db = databaseOf(c);
	const normalizedAccountId = positiveInteger(accountId, 'accountId');
	const normalizedAction = normalizeAction(action);
	const row = await selectLifecycleAccount(db, normalizedAccountId);
	if (!row) throw new Error('Account not found');
	const active = await selectActiveJob(db, normalizedAccountId, row.generation);
	if (active?.action === normalizedAction) return { account: mapAccount(row), provisioning: active };
	if (active?.status === 'RUNNING') {
		throw new Error(`Account ${active.action} operation is still running`);
	}

	assertActionTransition(row, normalizedAction);
	const jobId = makeJobId();
	const { statements, idempotencyKey } = actionStatements(db, row, normalizedAction, jobId, {
		supersedeJobId: active?.jobId,
	});
	try {
		await db.batch(statements);
	} catch (error) {
		const concurrent = await selectActiveJob(db, normalizedAccountId, row.generation);
		if (concurrent) {
			return { account: mapAccount(await selectAccount(db, normalizedAccountId)), provisioning: concurrent };
		}
		throw error;
	}

	const job = await selectJobById(db, jobId);
	if (!job) throw new Error('Account lifecycle state changed concurrently');
	return {
		account: mapAccount(await selectAccount(db, normalizedAccountId)),
		provisioning: job,
	};
}

async function planAccountRestore(db, row) {
	const normalizedAccountId = row.account_id;
	if (!row.generation || !row.actual_state) {
		const jobId = makeJobId();
		const idempotencyKey = buildIdempotencyKey(normalizedAccountId, 1, 'CREATE');
		return {
			jobId,
			statements: [
				db.prepare(`
					INSERT INTO mail_principal_link (
						account_id, desired_state, actual_state, generation,
						credential_version, last_error, retry_at
					) VALUES (?, 'PENDING', 'UNMANAGED', 1, 0, '', NULL)
				`).bind(normalizedAccountId),
				db.prepare(`
					INSERT INTO provisioning_job (
						job_id, account_id, action, generation, idempotency_key,
						status, attempts, next_attempt_at, last_error
					) VALUES (?, ?, 'CREATE', 1, ?, 'PENDING', 0, NULL, '')
				`).bind(jobId, normalizedAccountId, idempotencyKey),
				db.prepare('UPDATE account SET is_del = 0 WHERE account_id = ?').bind(normalizedAccountId),
			],
		};
	}
	const active = await selectActiveJob(db, normalizedAccountId, row.generation);
	if (active?.action === 'DELETE') {
		throw new Error('Account deletion is still in progress');
	}

	if (row.actual_state === 'SUSPENDED') {
		const existing = active;
		if (existing?.action === 'RESUME') return { existing, statements: [] };
		assertActionTransition(row, 'RESUME', { allowDeleted: true });
		const jobId = makeJobId();
		const { statements } = actionStatements(db, row, 'RESUME', jobId, {
			restoreLocal: true,
			supersedeJobId: existing?.jobId,
		});
		return { jobId, statements };
	}

	if (row.actual_state === 'PENDING' && row.desired_state === 'PENDING') {
		const existing = await selectJobByKey(
			db,
			buildIdempotencyKey(normalizedAccountId, row.generation, 'CREATE'),
		);
		if (existing) return { existing, statements: [] };
	}

	if (row.actual_state !== 'DELETED' || row.desired_state !== 'DELETED') {
		throw new Error('Invalid account restore transition');
	}

	const nextGeneration = row.generation + 1;
	const jobId = makeJobId();
	const idempotencyKey = buildIdempotencyKey(normalizedAccountId, nextGeneration, 'CREATE');
	return {
		jobId,
		statements: [
			db.prepare(`
				UPDATE mail_principal_link
				SET stalwart_principal_id = NULL,
					desired_state = 'PENDING', actual_state = 'PENDING',
					generation = ?, credential_version = 0,
					last_error = '', retry_at = NULL, update_time = CURRENT_TIMESTAMP
				WHERE account_id = ? AND generation = ?
				  AND desired_state = 'DELETED' AND actual_state = 'DELETED'
			`).bind(nextGeneration, normalizedAccountId, row.generation),
			db.prepare(`
				INSERT INTO provisioning_job (
					job_id, account_id, action, generation, idempotency_key,
					status, attempts, next_attempt_at, last_error
				) VALUES (
					?,
					(SELECT account_id FROM mail_principal_link
					 WHERE account_id = ? AND generation = ?
					   AND desired_state = 'PENDING' AND actual_state = 'PENDING'),
					'CREATE', ?, ?, 'PENDING', 0, NULL, ''
				)
			`).bind(jobId, normalizedAccountId, nextGeneration, nextGeneration, idempotencyKey),
			db.prepare(`
				UPDATE account SET is_del = 0
				WHERE account_id = ?
				  AND EXISTS (SELECT 1 FROM provisioning_job WHERE job_id = ?)
			`).bind(normalizedAccountId, jobId),
		],
	};
}

/** DELETED principal 以新 generation 重建；SUSPENDED principal 在原 generation 恢复。 */
export async function restoreAccount(c, { accountId }) {
	const db = databaseOf(c);
	const normalizedAccountId = positiveInteger(accountId, 'accountId');
	const row = await selectLifecycleAccount(db, normalizedAccountId);
	if (!row) throw new Error('Account not found');
	const plan = await planAccountRestore(db, row);
	if (plan.existing) return { account: mapAccount(row), provisioning: plan.existing };
	await db.batch(plan.statements);
	const job = await selectJobById(db, plan.jobId);
	if (!job) throw new Error('Account restore state changed concurrently');
	return { account: mapAccount(await selectAccount(db, normalizedAccountId)), provisioning: job };
}

/** 在一个 D1 batch 中恢复用户及其主邮箱（或全部邮箱）。 */
export async function restoreUser(c, { userId, includeAll = false }) {
	const db = databaseOf(c);
	const normalizedUserId = positiveInteger(userId, 'userId');
	const userRow = await db.prepare('SELECT user_id, email FROM user WHERE user_id = ?')
		.bind(normalizedUserId).first();
	if (!userRow) throw new Error('User not found');
	const { results = [] } = await db.prepare(`
		SELECT a.account_id, a.user_id, a.email, a.name, a.is_del,
		       p.generation, p.desired_state, p.actual_state, p.stalwart_principal_id
		FROM account a
		LEFT JOIN mail_principal_link p ON p.account_id = a.account_id
		WHERE a.user_id = ? ORDER BY a.account_id
	`).bind(normalizedUserId).all();
	const targets = includeAll
		? results
		: results.filter(({ email }) => email.toLowerCase() === userRow.email.toLowerCase());
	if (targets.length === 0) throw new Error('User primary account not found');

	const plans = [];
	const statements = [];
	for (const row of targets) {
		const plan = await planAccountRestore(db, row);
		plans.push({ accountId: row.account_id, ...plan });
		statements.push(...plan.statements);
	}
	statements.push(db.prepare('UPDATE user SET is_del = 0, status = 0 WHERE user_id = ?')
		.bind(normalizedUserId));
	await db.batch(statements);

	const output = [];
	for (const plan of plans) {
		const provisioning = plan.existing || await selectJobById(db, plan.jobId);
		if (!provisioning) throw new Error('User restore state changed concurrently');
		output.push({
			accountId: plan.accountId,
			account: mapAccount(await selectAccount(db, plan.accountId)),
			provisioning,
		});
	}
	return output;
}

/** 为用户的所有邮箱在一个 D1 batch 中产生同一种生命周期动作。 */
export async function requestUserAction(c, { userId, action }) {
	const db = databaseOf(c);
	const normalizedUserId = positiveInteger(userId, 'userId');
	const normalizedAction = normalizeAction(action);
	const userRow = await db.prepare('SELECT user_id FROM user WHERE user_id = ?').bind(normalizedUserId).first();
	if (!userRow) throw new Error('User not found');
	const { results = [] } = await db.prepare(`
		SELECT
			a.account_id, a.user_id, a.email, a.name, a.is_del,
			p.generation, p.desired_state, p.actual_state
		FROM account a
		LEFT JOIN mail_principal_link p ON p.account_id = a.account_id
		WHERE a.user_id = ?
		ORDER BY a.account_id
	`).bind(normalizedUserId).all();

	const lifecycleRows = results.filter((row) => (
		normalizedAction === 'DELETE'
			? !(row.is_del === 1 && row.actual_state === 'DELETED')
			: row.is_del === 0
	));
	const planned = [];
	const statements = [];
	for (const row of lifecycleRows) {
		if (!row.generation || !row.actual_state) throw new Error('Principal lifecycle state not found');
		const existing = await selectActiveJob(db, row.account_id, row.generation);
		if (existing?.action === normalizedAction) {
			planned.push({ accountId: row.account_id, existing });
			continue;
		}
		if (existing?.status === 'RUNNING') {
			throw new Error(`Account ${existing.action} operation is still running`);
		}
		assertActionTransition(row, normalizedAction);
		const jobId = makeJobId();
		const actionPlan = actionStatements(db, row, normalizedAction, jobId, {
			supersedeJobId: existing?.jobId,
		});
		statements.push(...actionPlan.statements);
		planned.push({ accountId: row.account_id, jobId });
	}

	if (normalizedAction === 'DELETE') {
		statements.push(db.prepare('UPDATE user SET is_del = 1 WHERE user_id = ?').bind(normalizedUserId));
	} else {
		statements.push(db.prepare('UPDATE user SET status = ? WHERE user_id = ?')
			.bind(normalizedAction === 'SUSPEND' ? 1 : 0, normalizedUserId));
	}
	await db.batch(statements);
	const output = [];
	for (const item of planned) {
		const provisioning = item.existing || await selectJobById(db, item.jobId);
		if (!provisioning) throw new Error('User lifecycle state changed concurrently');
		output.push({
			accountId: item.accountId,
			account: mapAccount(await selectAccount(db, item.accountId)),
			provisioning,
		});
	}
	return output;
}

/** Queue 仅携带 outbox 身份；发送失败时 D1 中的 PENDING job 保持不变。 */
export async function enqueueProvisioningJob(env, job) {
	if (!env?.PROVISIONING_QUEUE?.send) throw new Error('PROVISIONING_QUEUE_NOT_CONFIGURED');
	const message = {
		version: PROVISIONING_MESSAGE_VERSION,
		jobId: requiredString(job?.jobId, 'jobId'),
		idempotencyKey: requiredString(job?.idempotencyKey, 'idempotencyKey'),
	};
	await env.PROVISIONING_QUEUE.send(message);
	return { enqueued: true, message };
}

export default {
	createAccount,
	createUserWithAccount,
	enqueueProvisioningJob,
	requestAccountAction,
	requestUserAction,
	restoreAccount,
	restoreUser,
};
