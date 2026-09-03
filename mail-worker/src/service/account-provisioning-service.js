import provisioningJobService, {
	buildIdempotencyKey,
	claimProvisioningJob,
	getProvisioningJobByKey,
	recordProvisioningFailure,
	recordProvisioningPermanentFailure,
	recordProvisioningSuccess,
} from './provisioning-job-service';

const ACTION_DESIRED_STATE = {
	CREATE: 'PENDING',
	SUSPEND: 'SUSPEND_PENDING',
	RESUME: 'RESUME_PENDING',
	DELETE: 'DELETE_PENDING',
	RECONCILE: 'PENDING',
};

const ACTION_ALLOWED_ACTUAL_STATES = {
	CREATE: ['UNMANAGED'],
	SUSPEND: ['ACTIVE'],
	RESUME: ['SUSPENDED'],
	DELETE: ['ACTIVE', 'SUSPENDED'],
	RECONCILE: ['UNMANAGED', 'ACTIVE', 'FAILED_MANUAL'],
};

function normalizePositiveInteger(value, name) {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1) {
		throw new TypeError(`${name} must be a positive integer`);
	}
	return parsed;
}

function normalizeAction(action) {
	const normalized = String(action || '').toUpperCase();
	if (!Object.hasOwn(ACTION_DESIRED_STATE, normalized)) {
		throw new TypeError(`Unsupported provisioning action: ${action}`);
	}
	return normalized;
}

function makeJobId() {
	return crypto.randomUUID();
}

async function assertActiveAccount(db, accountId) {
	const account = await db.prepare(`
		SELECT account_id FROM account WHERE account_id = ? AND is_del = 0
	`).bind(accountId).first();
	if (!account) throw new Error(`Active account not found: ${accountId}`);
}

/**
 * Atomically records the desired principal state and its outbox job. Calling
 * this repeatedly for the same account/generation/action returns the first job.
 */
export async function requestProvisioning(db, { accountId, action, generation }) {
	const normalizedAccountId = normalizePositiveInteger(accountId, 'accountId');
	const normalizedGeneration = normalizePositiveInteger(generation, 'generation');
	const normalizedAction = normalizeAction(action);
	const desiredState = ACTION_DESIRED_STATE[normalizedAction];
	const idempotencyKey = buildIdempotencyKey(
		normalizedAccountId,
		normalizedGeneration,
		normalizedAction,
	);

	const existing = await getProvisioningJobByKey(db, idempotencyKey);
	if (existing) return existing;

	await assertActiveAccount(db, normalizedAccountId);
	const link = await db.prepare(`
		SELECT generation, desired_state, actual_state
		FROM mail_principal_link
		WHERE account_id = ?
	`).bind(normalizedAccountId).first();
	const allowedStates = ACTION_ALLOWED_ACTUAL_STATES[normalizedAction];
	if (link && link.generation !== normalizedGeneration) {
		throw new Error(`Principal generation mismatch: ${normalizedAccountId}`);
	}
	if ((!link && normalizedAction !== 'CREATE') || (link && !allowedStates.includes(link.actual_state))) {
		throw new Error(
			`Invalid ${normalizedAction} transition from ${link?.actual_state ?? 'MISSING'}: ${normalizedAccountId}`,
		);
	}
	const activeJob = await db.prepare(`
		SELECT job_id, action
		FROM provisioning_job
		WHERE account_id = ? AND generation = ?
		  AND status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')
		LIMIT 1
	`).bind(normalizedAccountId, normalizedGeneration).first();
	if (activeJob) {
		throw new Error(
			`Active ${activeJob.action} provisioning job already exists for account ${normalizedAccountId}`,
		);
	}
	const jobId = makeJobId();
	try {
		await db.batch([
			db.prepare(`
				INSERT INTO mail_principal_link (
					account_id, desired_state, actual_state, generation,
					credential_version, last_error, retry_at
				) VALUES (?, ?, 'UNMANAGED', ?, 0, '', NULL)
				ON CONFLICT(account_id) DO UPDATE SET
					desired_state = excluded.desired_state,
					update_time = CURRENT_TIMESTAMP
				WHERE mail_principal_link.generation = excluded.generation
				  AND mail_principal_link.actual_state IN (${allowedStates.map(() => '?').join(', ')})
			`).bind(normalizedAccountId, desiredState, normalizedGeneration, ...allowedStates),
			db.prepare(`
				INSERT INTO provisioning_job (
					job_id, account_id, action, generation, idempotency_key,
					status, attempts, next_attempt_at, last_error
				)
				SELECT ?, ?, ?, ?, ?, 'PENDING', 0, NULL, ''
				WHERE EXISTS (
					SELECT 1 FROM mail_principal_link
					WHERE account_id = ? AND generation = ? AND desired_state = ?
					  AND actual_state IN (${allowedStates.map(() => '?').join(', ')})
				)
			`).bind(
				jobId,
				normalizedAccountId,
				normalizedAction,
				normalizedGeneration,
				idempotencyKey,
				normalizedAccountId,
				normalizedGeneration,
				desiredState,
				...allowedStates,
			),
		]);
	} catch (error) {
		// A concurrent request may have inserted the same deterministic outbox
		// key. Only treat that exact row as success; all other D1 errors escape.
		const concurrent = await getProvisioningJobByKey(db, idempotencyKey);
		if (concurrent) return concurrent;
		throw error;
	}
	const inserted = await getProvisioningJobByKey(db, idempotencyKey);
	if (!inserted) {
		throw new Error(`Provisioning state changed concurrently: ${normalizedAccountId}`);
	}

	return inserted;
}

/**
 * Restoring a deleted principal starts a new generation. The generation bump,
 * link reset and CREATE outbox insert share one D1 transaction so an old DELETE
 * retry can never target the newly restored principal.
 */
export async function restoreProvisioning(db, { accountId }) {
	const normalizedAccountId = normalizePositiveInteger(accountId, 'accountId');
	await assertActiveAccount(db, normalizedAccountId);
	const link = await db.prepare(`
		SELECT generation, desired_state, actual_state
		FROM mail_principal_link
		WHERE account_id = ?
	`).bind(normalizedAccountId).first();
	if (!link) throw new Error(`Principal link not found: ${normalizedAccountId}`);

	// A retry after a successful restore returns that generation's existing job.
	if (link.actual_state !== 'DELETED' || link.desired_state !== 'DELETED') {
		const existingKey = buildIdempotencyKey(normalizedAccountId, link.generation, 'CREATE');
		const existing = await getProvisioningJobByKey(db, existingKey);
		if (existing) {
			return {
				accountId: normalizedAccountId,
				generation: link.generation,
				desiredState: link.desired_state,
				jobId: existing.jobId,
			};
		}
		throw new Error(`Principal is not deleted: ${normalizedAccountId}`);
	}

	const generation = link.generation + 1;
	const jobId = makeJobId();
	const idempotencyKey = buildIdempotencyKey(normalizedAccountId, generation, 'CREATE');
	try {
		await db.batch([
			db.prepare(`
				UPDATE mail_principal_link
				SET stalwart_principal_id = NULL,
					desired_state = 'PENDING', actual_state = 'PENDING',
					generation = ?, credential_version = 0,
					last_error = '', retry_at = NULL,
					update_time = CURRENT_TIMESTAMP
				WHERE account_id = ? AND generation = ?
				  AND desired_state = 'DELETED' AND actual_state = 'DELETED'
			`).bind(generation, normalizedAccountId, link.generation),
			db.prepare(`
				INSERT INTO provisioning_job (
					job_id, account_id, action, generation, idempotency_key,
					status, attempts, next_attempt_at, last_error
				) VALUES (?, ?, 'CREATE', ?, ?, 'PENDING', 0, NULL, '')
			`).bind(jobId, normalizedAccountId, generation, idempotencyKey),
		]);
	} catch (error) {
		const concurrent = await getProvisioningJobByKey(db, idempotencyKey);
		if (concurrent) {
			return {
				accountId: normalizedAccountId,
				generation,
				desiredState: 'PENDING',
				jobId: concurrent.jobId,
			};
		}
		throw error;
	}

	return { accountId: normalizedAccountId, generation, desiredState: 'PENDING', jobId };
}

const accountProvisioningService = {
	claimProvisioningJob,
	provisioningJobService,
	recordProvisioningFailure,
	recordProvisioningPermanentFailure,
	recordProvisioningSuccess,
	requestProvisioning,
	restoreProvisioning,
};

export {
	claimProvisioningJob,
	recordProvisioningFailure,
	recordProvisioningPermanentFailure,
	recordProvisioningSuccess,
};

export default accountProvisioningService;
