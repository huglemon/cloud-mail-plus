const DEFAULT_BASE_DELAY_MS = 30_000;
const DEFAULT_MAX_DELAY_MS = 3_600_000;
const DEFAULT_MAX_ATTEMPTS = 8;
const DEFAULT_LEASE_MS = 60_000;
const MAX_ERROR_LENGTH = 1_000;

const ACTION_RUNNING_STATE = {
	CREATE: 'PROVISIONING',
	SUSPEND: 'SUSPEND_PENDING',
	RESUME: 'RESUME_PENDING',
	DELETE: 'DELETING',
	RECONCILE: 'PROVISIONING',
};

const ACTION_SUCCESS_STATE = {
	CREATE: 'ACTIVE',
	SUSPEND: 'SUSPENDED',
	RESUME: 'ACTIVE',
	DELETE: 'DELETED',
	RECONCILE: 'ACTIVE',
};

function changesOf(result) {
	return Number(result?.meta?.changes ?? result?.changes ?? 0);
}

function asDate(value) {
	const date = value instanceof Date ? value : new Date(value ?? Date.now());
	if (Number.isNaN(date.getTime())) {
		throw new TypeError('now must be a valid Date');
	}
	return date;
}

function toTimestamp(value) {
	return asDate(value).toISOString();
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
		claimToken: row.claim_token,
		leaseUntil: row.lease_until,
	};
}

export function buildIdempotencyKey(accountId, generation, action) {
	return `provisioning:${accountId}:${generation}:${String(action).toUpperCase()}`;
}

export function calculateBackoffMs(
	attempts,
	{ baseDelayMs = DEFAULT_BASE_DELAY_MS, maxDelayMs = DEFAULT_MAX_DELAY_MS } = {},
) {
	if (!Number.isInteger(attempts) || attempts < 1) {
		throw new TypeError('attempts must be a positive integer');
	}
	if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
		throw new TypeError('baseDelayMs must be a non-negative number');
	}
	if (!Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
		throw new TypeError('maxDelayMs must be a non-negative number');
	}
	return Math.min(baseDelayMs * (2 ** (attempts - 1)), maxDelayMs);
}

/**
 * Provisioning errors are persisted for operators, so remove common credential
 * shapes before writing them to D1. This is deliberately conservative: losing
 * some diagnostic text is preferable to retaining an authentication secret.
 */
export function sanitizeProvisioningError(error) {
	let message = error instanceof Error ? error.message : String(error ?? 'Unknown provisioning error');
	message = message
		.replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, '[AUTH REDACTED]')
		.replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s/@]+@/gi, '$1[REDACTED]@')
		.replace(
			/(["']?(?:authorization|password|passwd|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret)["']?\s*[:=]\s*["']?)[^"',;\s}&]+/gi,
			'$1[REDACTED]',
		);
	return message.slice(0, MAX_ERROR_LENGTH);
}

export async function getProvisioningJob(db, jobId) {
	return mapJob(await db.prepare(`
		SELECT job_id, account_id, action, generation, idempotency_key,
		       status, attempts, next_attempt_at, last_error, claim_token, lease_until
		FROM provisioning_job
		WHERE job_id = ?
	`).bind(jobId).first());
}

export async function getProvisioningJobByKey(db, idempotencyKey) {
	return mapJob(await db.prepare(`
		SELECT job_id, account_id, action, generation, idempotency_key,
		       status, attempts, next_attempt_at, last_error, claim_token, lease_until
		FROM provisioning_job
		WHERE idempotency_key = ?
	`).bind(idempotencyKey).first());
}

export async function claimProvisioningJob(db, {
	jobId,
	now = new Date(),
	leaseMs = DEFAULT_LEASE_MS,
	claimToken = crypto.randomUUID(),
}) {
	const job = await getProvisioningJob(db, jobId);
	if (!job) throw new Error(`Provisioning job not found: ${jobId}`);

	const link = await db.prepare(`
		SELECT generation FROM mail_principal_link WHERE account_id = ?
	`).bind(job.accountId).first();
	const expectedGeneration = job.generation;

	if (!link || link.generation !== expectedGeneration) {
		await db.prepare(`
			UPDATE provisioning_job
			SET status = 'CANCELLED_STALE', claim_token = NULL, lease_until = NULL, update_time = ?
			WHERE job_id = ? AND status <> 'CANCELLED_STALE'
		`).bind(toTimestamp(now), jobId).run();
		return { claimed: false, reason: 'STALE_GENERATION', jobId };
	}

	if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new TypeError('leaseMs must be greater than zero');
	if (typeof claimToken !== 'string' || !claimToken) throw new TypeError('claimToken is required');
	const claimedAt = asDate(now);
	const timestamp = claimedAt.toISOString();
	const leaseUntil = new Date(claimedAt.getTime() + leaseMs).toISOString();
	const updateJob = db.prepare(`
		UPDATE provisioning_job
		SET status = 'RUNNING', next_attempt_at = NULL, claim_token = ?, lease_until = ?, update_time = ?
		WHERE job_id = ?
		  AND generation = ?
		  AND (
			(status IN ('PENDING', 'RETRY_WAIT') AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
			OR (status = 'RUNNING' AND lease_until IS NOT NULL AND lease_until <= ?)
		  )
	`).bind(claimToken, leaseUntil, timestamp, jobId, expectedGeneration, timestamp, timestamp);
	const updateLink = db.prepare(`
		UPDATE mail_principal_link
		SET actual_state = ?, update_time = ?
		WHERE account_id = ? AND generation = ?
		  AND EXISTS (
			SELECT 1 FROM provisioning_job
			WHERE job_id = ? AND status = 'RUNNING' AND claim_token = ?
		  )
	`).bind(
		ACTION_RUNNING_STATE[job.action] ?? 'PROVISIONING',
		timestamp,
		job.accountId,
		expectedGeneration,
		jobId,
		claimToken,
	);
	const [jobResult] = await db.batch([updateJob, updateLink]);

	if (changesOf(jobResult) !== 1) {
		return { claimed: false, reason: 'NOT_CLAIMABLE', jobId };
	}
	return { claimed: true, claimToken, leaseUntil, jobId, accountId: job.accountId, action: job.action, generation: expectedGeneration };
}

export async function recordProvisioningFailure(db, {
	jobId,
	claimToken,
	error,
	now = new Date(),
	baseDelayMs = DEFAULT_BASE_DELAY_MS,
	maxDelayMs = DEFAULT_MAX_DELAY_MS,
	maxAttempts = DEFAULT_MAX_ATTEMPTS,
}) {
	const job = await getProvisioningJob(db, jobId);
	if (!job) throw new Error(`Provisioning job not found: ${jobId}`);
	if (job.status !== 'RUNNING' || job.claimToken !== claimToken) {
		throw new Error(`Provisioning job is not running: ${jobId}`);
	}
	if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
		throw new TypeError('maxAttempts must be a positive integer');
	}
	const link = await db.prepare(`
		SELECT generation FROM mail_principal_link WHERE account_id = ?
	`).bind(job.accountId).first();
	if (!link || link.generation !== job.generation) {
		await db.prepare(`
			UPDATE provisioning_job
			SET status = 'CANCELLED_STALE', claim_token = NULL, lease_until = NULL, update_time = ?
			WHERE job_id = ? AND status = 'RUNNING' AND claim_token = ?
		`).bind(toTimestamp(now), jobId, claimToken).run();
		return { jobId, status: 'CANCELLED_STALE', attempts: job.attempts };
	}

	const attempts = job.attempts + 1;
	const failedPermanently = attempts >= maxAttempts;
	const status = failedPermanently ? 'FAILED_MANUAL' : 'RETRY_WAIT';
	const timestamp = asDate(now);
	const nextAttemptAt = failedPermanently
		? null
		: new Date(timestamp.getTime() + calculateBackoffMs(attempts, { baseDelayMs, maxDelayMs })).toISOString();
	const lastError = sanitizeProvisioningError(error);
	const updateTime = timestamp.toISOString();

	const [jobResult] = await db.batch([
		db.prepare(`
			UPDATE provisioning_job
			SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?,
				claim_token = NULL, lease_until = NULL, update_time = ?
			WHERE job_id = ? AND generation = ? AND status = 'RUNNING' AND claim_token = ?
		`).bind(status, attempts, nextAttemptAt, lastError, updateTime, jobId, job.generation, claimToken),
		db.prepare(`
			UPDATE mail_principal_link
			SET actual_state = ?, last_error = ?, retry_at = ?, update_time = ?
			WHERE account_id = ? AND generation = ?
			  AND EXISTS (
				SELECT 1 FROM provisioning_job
				WHERE job_id = ? AND status = ? AND update_time = ?
			  )
		`).bind(
			status,
			lastError,
			nextAttemptAt,
			updateTime,
			job.accountId,
			job.generation,
			jobId,
			status,
			updateTime,
		),
	]);
	if (changesOf(jobResult) !== 1) {
		throw new Error(`Provisioning job failure was not recorded: ${jobId}`);
	}

	return { jobId, status, attempts, nextAttemptAt, lastError };
}

export async function recordProvisioningSuccess(db, {
	jobId,
	claimToken,
	principalId = null,
	now = new Date(),
}) {
	const job = await getProvisioningJob(db, jobId);
	if (!job) throw new Error(`Provisioning job not found: ${jobId}`);
	if (job.status !== 'RUNNING' || job.claimToken !== claimToken) {
		throw new Error(`Provisioning job is not running: ${jobId}`);
	}
	const expectedGeneration = job.generation;
	const successState = ACTION_SUCCESS_STATE[job.action];
	if (!successState) throw new Error(`Unsupported provisioning action: ${job.action}`);

	const link = await db.prepare(`
		SELECT generation, stalwart_principal_id
		FROM mail_principal_link WHERE account_id = ?
	`).bind(job.accountId).first();
	if (!link || link.generation !== expectedGeneration) {
		await db.prepare(`
			UPDATE provisioning_job
			SET status = 'CANCELLED_STALE', claim_token = NULL, lease_until = NULL, update_time = ?
			WHERE job_id = ? AND status = 'RUNNING' AND claim_token = ?
		`).bind(toTimestamp(now), jobId, claimToken).run();
		return { succeeded: false, reason: 'STALE_GENERATION', jobId };
	}
	const resolvedPrincipalId = principalId ?? link.stalwart_principal_id;
	if ((job.action === 'CREATE' || job.action === 'RECONCILE') && !resolvedPrincipalId) {
		throw new TypeError(`principalId is required after ${job.action}`);
	}

	const timestamp = toTimestamp(now);
	const clearPrincipal = job.action === 'DELETE' ? 1 : 0;
	const [jobResult] = await db.batch([
		db.prepare(`
			UPDATE provisioning_job
			SET status = 'SUCCEEDED', next_attempt_at = NULL, last_error = '',
				claim_token = NULL, lease_until = NULL, update_time = ?, completed_time = ?
			WHERE job_id = ? AND generation = ? AND status = 'RUNNING' AND claim_token = ?
		`).bind(timestamp, timestamp, jobId, expectedGeneration, claimToken),
		db.prepare(`
			UPDATE mail_principal_link
			SET stalwart_principal_id = CASE
					WHEN ? = 1 THEN NULL
					WHEN ? IS NOT NULL THEN ?
					ELSE stalwart_principal_id
				END,
				desired_state = ?, actual_state = ?, last_error = '', retry_at = NULL,
				update_time = ?
			WHERE account_id = ? AND generation = ?
			  AND EXISTS (
				SELECT 1 FROM provisioning_job
				WHERE job_id = ? AND status = 'SUCCEEDED' AND completed_time = ?
			  )
		`).bind(
			clearPrincipal,
			resolvedPrincipalId,
			resolvedPrincipalId,
			successState,
			successState,
			timestamp,
			job.accountId,
			expectedGeneration,
			jobId,
			timestamp,
		),
	]);

	if (changesOf(jobResult) !== 1) {
		return { succeeded: false, reason: 'NOT_RUNNING', jobId };
	}
	return {
		succeeded: true,
		jobId,
		accountId: job.accountId,
		generation: expectedGeneration,
		actualState: successState,
	};
}

export async function recordProvisioningPermanentFailure(db, {
	jobId,
	claimToken,
	error,
	now = new Date(),
}) {
	const job = await getProvisioningJob(db, jobId);
	if (!job) throw new Error(`Provisioning job not found: ${jobId}`);
	if (job.status !== 'RUNNING' || job.claimToken !== claimToken) {
		throw new Error(`Provisioning job is not running: ${jobId}`);
	}
	const timestamp = toTimestamp(now);
	const lastError = sanitizeProvisioningError(error);
	const link = await db.prepare(`
		SELECT generation FROM mail_principal_link WHERE account_id = ?
	`).bind(job.accountId).first();
	if (!link || link.generation !== job.generation) {
		await db.prepare(`
			UPDATE provisioning_job
			SET status = 'CANCELLED_STALE', claim_token = NULL, lease_until = NULL, update_time = ?
			WHERE job_id = ? AND status = 'RUNNING' AND claim_token = ?
		`).bind(timestamp, jobId, claimToken).run();
		return { jobId, status: 'CANCELLED_STALE', attempts: job.attempts };
	}

	const [jobResult] = await db.batch([
		db.prepare(`
			UPDATE provisioning_job
			SET status = 'FAILED_MANUAL', next_attempt_at = NULL,
				last_error = ?, claim_token = NULL, lease_until = NULL, update_time = ?
			WHERE job_id = ? AND generation = ? AND status = 'RUNNING' AND claim_token = ?
		`).bind(lastError, timestamp, jobId, job.generation, claimToken),
		db.prepare(`
			UPDATE mail_principal_link
			SET actual_state = 'FAILED_MANUAL', last_error = ?, retry_at = NULL,
				update_time = ?
			WHERE account_id = ? AND generation = ?
			  AND EXISTS (
				SELECT 1 FROM provisioning_job
				WHERE job_id = ? AND status = 'FAILED_MANUAL' AND update_time = ?
			  )
		`).bind(lastError, timestamp, job.accountId, job.generation, jobId, timestamp),
	]);
	if (changesOf(jobResult) !== 1) {
		throw new Error(`Provisioning job permanent failure was not recorded: ${jobId}`);
	}

	return { jobId, status: 'FAILED_MANUAL', attempts: job.attempts, lastError };
}

export async function listDueProvisioningJobs(db, { now = new Date(), limit = 20, domain = '', domains = [] } = {}) {
	const normalizedLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
	const normalizedDomains = [...new Set((domains.length ? domains : [domain])
		.map((value) => String(value || '').trim().toLowerCase()).filter(Boolean))];
	const domainClause = normalizedDomains.length
		? `AND LOWER(SUBSTR(a.email, INSTR(a.email, '@') + 1)) IN (${normalizedDomains.map(() => '?').join(', ')})`
		: '';
	const bindings = normalizedDomains.length
		? [toTimestamp(now), toTimestamp(now), ...normalizedDomains, normalizedLimit]
		: [toTimestamp(now), toTimestamp(now), normalizedLimit];
	const { results = [] } = await db.prepare(`
		SELECT j.job_id, j.account_id, j.action, j.generation, j.idempotency_key,
		       j.status, j.attempts, j.next_attempt_at, j.last_error, j.claim_token, j.lease_until
		FROM provisioning_job j
		JOIN account a ON a.account_id = j.account_id
		WHERE (j.status = 'PENDING'
		   OR (j.status = 'RETRY_WAIT' AND j.next_attempt_at <= ?)
		   OR (j.status = 'RUNNING' AND j.lease_until IS NOT NULL AND j.lease_until <= ?))
		  ${domainClause}
		ORDER BY j.create_time ASC
		LIMIT ?
	`).bind(...bindings).all();
	return results.map(mapJob);
}

const provisioningJobService = {
	buildIdempotencyKey,
	calculateBackoffMs,
	claimProvisioningJob,
	getProvisioningJob,
	getProvisioningJobByKey,
	listDueProvisioningJobs,
	recordProvisioningFailure,
	recordProvisioningPermanentFailure,
	recordProvisioningSuccess,
	sanitizeProvisioningError,
};

export default provisioningJobService;
