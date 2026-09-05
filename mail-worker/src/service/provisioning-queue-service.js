import { deliverProvisioningToBridge } from './provisioning-bridge-client.js';
import { parseManagedMailDomains } from '../utils/mail-domain-utils.js';
import {
	claimProvisioningJob,
	listDueProvisioningJobs,
	recordProvisioningFailure,
	recordProvisioningPermanentFailure,
	recordProvisioningSuccess,
} from './provisioning-job-service.js';

const PROVISIONING_MESSAGE_VERSION = 1;
const MESSAGE_KEYS = Object.freeze(['idempotencyKey', 'jobId', 'version']);
const TERMINAL_JOB_STATES = new Set(['SUCCEEDED', 'FAILED_MANUAL', 'CANCELLED_STALE', 'SUPERSEDED']);
const EXPECTED_DESIRED_STATE = Object.freeze({
	CREATE: 'PENDING',
	RECONCILE: 'PENDING',
	SUSPEND: 'SUSPEND_PENDING',
	RESUME: 'RESUME_PENDING',
	DELETE: 'DELETE_PENDING',
});

class InvalidProvisioningMessageError extends Error {
	constructor(code = 'INVALID_PROVISIONING_MESSAGE') {
		super('Provisioning Queue message is invalid');
		this.name = 'InvalidProvisioningMessageError';
		this.code = code;
		this.permanent = true;
	}
}

function normalizeRequiredString(value, name) {
	if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is required`);
	const normalized = value.trim();
	if (normalized.includes(String.fromCharCode(10)) || normalized.includes(String.fromCharCode(13))) {
		throw new TypeError(`${name} must be a single-line string`);
	}
	return normalized;
}

export function provisioningMessage(job) {
	return {
		version: PROVISIONING_MESSAGE_VERSION,
		jobId: normalizeRequiredString(job?.jobId, 'jobId'),
		idempotencyKey: normalizeRequiredString(job?.idempotencyKey, 'idempotencyKey'),
	};
}

function parseProvisioningMessage(body) {
	let value;
	try {
		value = typeof body === 'string' ? JSON.parse(body) : body;
	} catch {
		throw new InvalidProvisioningMessageError();
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new InvalidProvisioningMessageError();
	}
	if (JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(MESSAGE_KEYS)) {
		throw new InvalidProvisioningMessageError('UNEXPECTED_PROVISIONING_MESSAGE_FIELDS');
	}
	if (value.version !== PROVISIONING_MESSAGE_VERSION) {
		throw new InvalidProvisioningMessageError('UNSUPPORTED_PROVISIONING_MESSAGE_VERSION');
	}
	try {
		return provisioningMessage(value);
	} catch {
		throw new InvalidProvisioningMessageError();
	}
}

async function selectJobContext(db, jobId) {
	return await db.prepare(`
		SELECT
			j.job_id AS jobId,
			j.account_id AS accountId,
			j.action AS action,
			j.generation AS generation,
			j.idempotency_key AS idempotencyKey,
			j.status AS status,
			j.next_attempt_at AS nextAttemptAt,
			a.email AS email,
			a.is_del AS accountDeleted,
			p.stalwart_principal_id AS principalId,
			p.desired_state AS desiredState,
			p.actual_state AS actualState,
			p.generation AS principalGeneration
		FROM provisioning_job j
		LEFT JOIN account a ON a.account_id = j.account_id
		LEFT JOIN mail_principal_link p ON p.account_id = j.account_id
		WHERE j.job_id = ?
		LIMIT 1
	`).bind(jobId).first();
}

function validatePersistedJob(payload, row) {
	if (!row || row.idempotencyKey !== payload.idempotencyKey) {
		throw new InvalidProvisioningMessageError('PROVISIONING_JOB_MISMATCH');
	}
	if (row.principalGeneration !== row.generation) {
		throw new InvalidProvisioningMessageError('STALE_PROVISIONING_GENERATION');
	}
	const expectedDesiredState = EXPECTED_DESIRED_STATE[row.action];
	if (!expectedDesiredState || row.desiredState !== expectedDesiredState) {
		throw new InvalidProvisioningMessageError('PROVISIONING_DESIRED_STATE_MISMATCH');
	}
	if (row.action === 'CREATE' || row.action === 'RECONCILE' || row.action === 'RESUME') {
		if (!row.email || row.accountDeleted !== 0) {
			throw new InvalidProvisioningMessageError('PROVISIONING_ACCOUNT_INACTIVE');
		}
	}
	if (!row.principalId && !row.email) {
		throw new InvalidProvisioningMessageError('PROVISIONING_PRINCIPAL_MISSING');
	}
}

function bridgeInput(row) {
	return {
		action: row.action,
		email: (['CREATE', 'RECONCILE'].includes(row.action) || !row.principalId)
			? row.email.toLowerCase()
			: null,
		principalId: row.principalId || null,
		generation: row.generation,
		idempotencyKey: row.idempotencyKey,
	};
}

async function consumeOne(message, env, dependencies) {
	const payload = parseProvisioningMessage(message.body);
	let row = await selectJobContext(env.db, payload.jobId);
	if (!row || row.idempotencyKey !== payload.idempotencyKey) {
		throw new InvalidProvisioningMessageError('PROVISIONING_JOB_MISMATCH');
	}
	if (TERMINAL_JOB_STATES.has(row.status)) return { terminal: row.status };

	const claim = await dependencies.claim(env.db, { jobId: payload.jobId });
	if (!claim.claimed) return { claimed: false, reason: claim.reason };

	// Re-read all mutable data after claim. The current Task 2 state machine also
	// fences success/failure writes by generation; a later lease token will tighten
	// this boundary without changing the Queue contract.
	row = await selectJobContext(env.db, payload.jobId);
	try {
		validatePersistedJob(payload, row);
	} catch (error) {
		await dependencies.recordPermanentFailure(env.db, { jobId: payload.jobId, claimToken: claim.claimToken, error });
		return { failed: true, permanent: true };
	}

	let result;
	try {
		result = await dependencies.deliver(env, bridgeInput(row));
	} catch (error) {
		if (error?.permanent === true || error?.retryable === false) {
			await dependencies.recordPermanentFailure(env.db, { jobId: payload.jobId, claimToken: claim.claimToken, error });
			return { failed: true, permanent: true };
		}
		const failure = await dependencies.recordFailure(env.db, { jobId: payload.jobId, claimToken: claim.claimToken, error });
		return { failed: true, permanent: failure.status === 'FAILED_MANUAL' };
	}

	await dependencies.recordSuccess(env.db, {
		jobId: payload.jobId,
		claimToken: claim.claimToken,
		principalId: result?.principalId ?? null,
	});
	return {
		succeeded: true,
		credentialState: ['CREATE', 'RECONCILE'].includes(row.action) ? 'UNKNOWN' : null,
	};
}

/**
 * 业务失败在 D1 中进入 RETRY_WAIT/FAILED_MANUAL 后 ack；只有消息无法可靠
 * 落库时才使用 Queue retry，避免 Queue max_retries 与 D1 重试策略互相竞争。
 */
export async function consumeProvisioningBatch(batch, env, overrides = {}) {
	const dependencies = {
		claim: claimProvisioningJob,
		deliver: deliverProvisioningToBridge,
		recordFailure: recordProvisioningFailure,
		recordPermanentFailure: recordProvisioningPermanentFailure,
		recordSuccess: recordProvisioningSuccess,
		...overrides,
	};
	for (const message of batch.messages) {
		try {
			await consumeOne(message, env, dependencies);
			message.ack();
		} catch (error) {
			if (error instanceof InvalidProvisioningMessageError) message.ack();
			else message.retry();
		}
	}
}

/** 重新发送持久化 outbox 中 PENDING 与已到期 RETRY_WAIT job。 */
export async function dispatchDueProvisioningJobs(env, {
	now = new Date(),
	limit = 20,
	listDue = listDueProvisioningJobs,
} = {}) {
	if (!env?.PROVISIONING_QUEUE?.send) throw new Error('PROVISIONING_QUEUE_NOT_CONFIGURED');
	const jobs = await listDue(env.db, { now, limit, domains: parseManagedMailDomains(env) });
	let dispatched = 0;
	let failed = 0;
	for (const job of jobs) {
		try {
			await env.PROVISIONING_QUEUE.send(provisioningMessage(job));
			dispatched += 1;
		} catch {
			failed += 1;
		}
	}
	return { dispatched, failed };
}

export { InvalidProvisioningMessageError, parseProvisioningMessage, PROVISIONING_MESSAGE_VERSION };

export default {
	consumeProvisioningBatch,
	dispatchDueProvisioningJobs,
	provisioningMessage,
};
