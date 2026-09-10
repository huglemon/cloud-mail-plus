import provisioningJobService, {
	buildIdempotencyKey,
	claimProvisioningJob,
	getProvisioningJobByKey,
	recordProvisioningFailure,
	recordProvisioningPermanentFailure,
	recordProvisioningSuccess,
} from './provisioning-job-service';
import BizError from '../error/biz-error';
import { rotateMailboxPassword } from './provisioning-bridge-client';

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

const ACCESS_STATUS = {
	ACTIVE: 'AVAILABLE',
	PENDING: 'CONFIGURING',
	PROVISIONING: 'CONFIGURING',
	SUSPEND_PENDING: 'CONFIGURING',
	RESUME_PENDING: 'CONFIGURING',
	RETRY_WAIT: 'RETRYING',
	FAILED_MANUAL: 'FAILED',
	UNMANAGED: 'FAILED',
	SUSPENDED: 'DISABLED',
	DELETE_PENDING: 'DISABLED',
	DELETING: 'DISABLED',
};

function protocolSettings(env) {
	const host = String(env?.MAIL_PROTOCOL_HOST || 'mailbox.inwindoverseas.com').trim();
	const imapsPort = Number(env?.MAIL_PROTOCOL_IMAPS_PORT || 993);
	const smtpsPort = Number(env?.MAIL_PROTOCOL_SMTPS_PORT || 465);
	return {
		imap: { host, port: imapsPort, security: 'SSL_TLS' },
		smtp: { host, port: smtpsPort, security: 'SSL_TLS' },
		accountManagerUrl: String(env?.MAIL_ACCOUNT_MANAGER_URL || `https://${host}`).trim(),
	};
}

function bridgeTimeoutMs(env) {
	const configured = Number(env?.MAIL_BRIDGE_TIMEOUT_MS);
	return Number.isFinite(configured) && configured > 0 ? configured : 20_000;
}

async function selectMailAccessRow(db, accountId) {
	return await db.prepare(`
		SELECT a.account_id, a.email, a.user_id, a.is_del,
			p.stalwart_principal_id, p.desired_state, p.actual_state,
			p.generation, p.credential_version,
			p.rotation_lock_token, p.rotation_lease_until
		FROM account a
		LEFT JOIN mail_principal_link p ON p.account_id = a.account_id
		WHERE a.account_id = ?
	`).bind(accountId).first();
}

/**
 * 邮件收件路径使用的最小主体状态读取。已激活的主体可作为域名配置读取异常时的
 * 安全兜底，避免把本应同步的邮件直接标记为 SKIPPED。
 */
export async function selectPrincipalState(env, accountId) {
	const normalizedAccountId = normalizePositiveInteger(accountId, 'accountId');
	return await env.db.prepare(`
		SELECT desired_state AS desiredState, actual_state AS actualState,
			stalwart_principal_id AS principalId
		FROM mail_principal_link
		WHERE account_id = ?
		LIMIT 1
	`).bind(normalizedAccountId).first();
}

function authorizeMailAccess(c, row, userId, { rotate = false } = {}) {
	if (!row || Number(row.is_del) !== 0 || row.actual_state === 'DELETED') {
		throw new BizError('Mailbox not found', 404);
	}
	const currentUser = c.get('user');
	const isAdmin = String(currentUser?.email || '').toLowerCase()
		=== String(c.env.admin || '').toLowerCase();
	const isOwner = Number(row.user_id) === Number(userId);
	if (!isOwner && !isAdmin) throw new BizError('Mailbox access denied', 403);
	if (rotate && (!isOwner || isAdmin)) {
		throw new BizError('Administrators cannot view user mailbox passwords', 403);
	}
	return { isAdmin, isOwner };
}

function mailAccessView(c, row, auth) {
	const status = ACCESS_STATUS[row.actual_state] || 'FAILED';
	return {
		accountId: Number(row.account_id),
		email: row.email,
		status,
		canRotate: auth.isOwner && !auth.isAdmin && status === 'AVAILABLE',
		credentialVersion: Number(row.credential_version || 0),
		...protocolSettings(c.env),
	};
}

export async function getMailAccess(c, { accountId, userId }) {
	const normalizedAccountId = normalizePositiveInteger(accountId, 'accountId');
	const row = await selectMailAccessRow(c.env.db, normalizedAccountId);
	const auth = authorizeMailAccess(c, row, userId);
	return mailAccessView(c, row, auth);
}

export async function rotateMailPassword(c, {
	accountId,
	userId,
	deliver = rotateMailboxPassword,
	randomUUID = crypto.randomUUID.bind(crypto),
} = {}) {
	const normalizedAccountId = normalizePositiveInteger(accountId, 'accountId');
	let row = await selectMailAccessRow(c.env.db, normalizedAccountId);
	const auth = authorizeMailAccess(c, row, userId, { rotate: true });
	if (
		row.actual_state !== 'ACTIVE'
		|| row.desired_state !== 'ACTIVE'
		|| !row.stalwart_principal_id
	) {
		throw new BizError('Mailbox is not ready for password rotation', 409);
	}

	const lockToken = String(randomUUID());
	const timeoutMs = bridgeTimeoutMs(c.env);
	const leaseSeconds = Math.max(45, Math.ceil(timeoutMs / 1_000) + 15);
	await c.env.db.prepare(`
		UPDATE mail_principal_link
		SET rotation_lock_token = ?,
			rotation_lease_until = datetime('now', ?),
			update_time = CURRENT_TIMESTAMP
		WHERE account_id = ? AND generation = ?
		  AND actual_state = 'ACTIVE' AND desired_state = 'ACTIVE'
		  AND stalwart_principal_id = ?
		  AND (
			rotation_lock_token IS NULL
			OR rotation_lease_until IS NULL
			OR datetime(rotation_lease_until) <= datetime('now')
		  )
	`).bind(
		lockToken,
		`+${leaseSeconds} seconds`,
		normalizedAccountId,
		row.generation,
		row.stalwart_principal_id,
	).run();

	row = await selectMailAccessRow(c.env.db, normalizedAccountId);
	if (row?.rotation_lock_token !== lockToken) {
		throw new BizError('Mailbox password rotation is already in progress', 409);
	}

	try {
		const rotated = await deliver(c.env, {
			principalId: row.stalwart_principal_id,
			generation: Number(row.generation),
			idempotencyKey: `credential:${normalizedAccountId}:${row.generation}:${lockToken}`,
		});
		if (!rotated || typeof rotated.password !== 'string' || !rotated.password) {
			throw new BizError('Mailbox password result is unavailable; generate a new password', 502);
		}

		await c.env.db.prepare(`
			UPDATE mail_principal_link
			SET credential_version = credential_version + 1,
				rotation_lock_token = NULL,
				rotation_lease_until = NULL,
				update_time = CURRENT_TIMESTAMP
			WHERE account_id = ? AND generation = ?
			  AND actual_state = 'ACTIVE' AND desired_state = 'ACTIVE'
			  AND rotation_lock_token = ?
		`).bind(normalizedAccountId, row.generation, lockToken).run();
		const committed = await selectMailAccessRow(c.env.db, normalizedAccountId);
		if (
			committed?.rotation_lock_token !== null
			|| Number(committed?.credential_version) !== Number(row.credential_version) + 1
		) {
			throw new BizError('Mailbox password state could not be confirmed', 502);
		}

		return {
			...mailAccessView(c, committed, auth),
			password: rotated.password,
		};
	} catch (error) {
		if (error instanceof BizError) throw error;
		// Bridge 超时或未知结果不能在同一次请求里自动重试。
		throw new BizError('Mailbox password rotation result is unknown; generate a new password', 502);
	} finally {
		try {
			await c.env.db.prepare(`
				UPDATE mail_principal_link
				SET rotation_lock_token = NULL, rotation_lease_until = NULL,
					update_time = CURRENT_TIMESTAMP
				WHERE account_id = ? AND rotation_lock_token = ?
			`).bind(normalizedAccountId, lockToken).run();
		} catch {
			// 租约会自动过期；清理失败不能覆盖原始的脱敏响应语义。
			console.error('[mail-access] rotation lease cleanup failed');
		}
	}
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
	getMailAccess,
	rotateMailPassword,
};

export {
	claimProvisioningJob,
	recordProvisioningFailure,
	recordProvisioningPermanentFailure,
	recordProvisioningSuccess,
};

export default accountProvisioningService;
