import { deliverInboundToBridge, PermanentBridgeError } from './bridge-client';

export const INBOUND_SYNC_QUEUE_NAME = 'cloud-mail-stalwart-inbound';
export const INBOUND_SYNC_MESSAGE_VERSION = 1;

const SYNC_STATUS = Object.freeze({
	QUEUED: 'QUEUED',
	RETRYING: 'RETRYING',
	SYNCED: 'SYNCED',
	FAILED: 'FAILED',
	SKIPPED: 'SKIPPED',
	BLOCKED_PRINCIPAL: 'BLOCKED_PRINCIPAL',
});

const ALLOWED_SYNC_TRANSITIONS = Object.freeze({
	QUEUED: ['PENDING', 'BLOCKED_PRINCIPAL', 'QUEUED', 'RETRYING', 'SKIPPED', 'FAILED'],
	RETRYING: ['PENDING', 'QUEUED', 'RETRYING'],
	SYNCED: ['PENDING', 'QUEUED', 'RETRYING'],
	FAILED: ['PENDING', 'QUEUED', 'RETRYING'],
	SKIPPED: ['PENDING', 'BLOCKED_PRINCIPAL', 'QUEUED', 'RETRYING'],
	BLOCKED_PRINCIPAL: ['PENDING', 'BLOCKED_PRINCIPAL'],
});

function normalizePositiveInteger(value, name) {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1) throw new TypeError(`${name} must be a positive integer`);
	return parsed;
}

function normalizeRequiredString(value, name) {
	if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is required`);
	return value.trim();
}

function inboundMessage({ accountId, recipient, rawKey, sourceKey }) {
	const normalizedSourceKey = normalizeRequiredString(sourceKey, 'sourceKey');
	return {
		version: INBOUND_SYNC_MESSAGE_VERSION,
		accountId: normalizePositiveInteger(accountId, 'accountId'),
		recipient: normalizeRequiredString(recipient, 'recipient').toLowerCase(),
		rawKey: normalizeRequiredString(rawKey, 'rawKey'),
		sourceKey: normalizedSourceKey,
		idempotencyKey: `inbound:${normalizedSourceKey}`,
	};
}

function parseInboundMessage(body) {
	let value;
	try {
		value = typeof body === 'string' ? JSON.parse(body) : body;
	} catch {
		throw new PermanentBridgeError('INVALID_QUEUE_MESSAGE', 'Queue body must be valid JSON');
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new PermanentBridgeError('INVALID_QUEUE_MESSAGE', 'Queue body must be an object');
	}
	if (value.version !== INBOUND_SYNC_MESSAGE_VERSION) {
		throw new PermanentBridgeError('INVALID_QUEUE_MESSAGE', 'Unsupported inbound queue message version');
	}
	let message;
	try {
		message = inboundMessage(value);
	} catch {
		throw new PermanentBridgeError('INVALID_QUEUE_MESSAGE', 'Queue body fields are invalid');
	}
	if (value.idempotencyKey !== message.idempotencyKey) {
		throw new PermanentBridgeError('INVALID_QUEUE_MESSAGE', 'Invalid inbound queue idempotency key');
	}
	return message;
}

async function setSyncState(env, emailId, status, errorCode = '') {
	const allowedFrom = ALLOWED_SYNC_TRANSITIONS[status];
	if (!allowedFrom) throw new TypeError(`Unsupported sync status: ${status}`);
	const result = await env.db.prepare(`
		UPDATE email
		SET stalwart_sync_status = ?, stalwart_sync_error = ?,
			stalwart_sync_updated_at = CURRENT_TIMESTAMP
		WHERE email_id = ?
		  AND stalwart_sync_status IN (${allowedFrom.map(() => '?').join(', ')})
	`).bind(status, errorCode, emailId, ...allowedFrom).run();
	return (result?.meta?.changes ?? result?.changes ?? 0) === 1;
}

async function selectEligibleEmail(env, { emailId = null, sourceKey = null } = {}) {
	const selector = emailId == null ? 'e.source_key = ?' : 'e.email_id = ?';
	const value = emailId == null ? sourceKey : emailId;
	return await env.db.prepare(`
		SELECT
			e.email_id AS emailId,
			e.account_id AS accountId,
			e.raw_key AS rawKey,
			e.source_key AS sourceKey,
			e.envelope_from AS envelopeFrom,
			e.ingest_state AS ingestState,
			e.stalwart_sync_status AS syncStatus,
			e.is_del AS emailDeleted,
			a.email AS recipient,
			a.is_del AS accountDeleted,
			u.status AS userStatus,
			u.is_del AS userDeleted,
			p.actual_state AS principalState,
			p.desired_state AS principalDesiredState,
			p.stalwart_principal_id AS principalId
		FROM email e
		LEFT JOIN account a ON a.account_id = e.account_id
		LEFT JOIN user u ON u.user_id = a.user_id
		LEFT JOIN mail_principal_link p ON p.account_id = a.account_id
		WHERE ${selector}
		LIMIT 1
	`).bind(value).first();
}

function skipReason(row) {
	if (!row?.accountId || !row.recipient) return 'ACCOUNT_NOT_FOUND';
	if (row.ingestState !== 'COMPLETE') return 'EMAIL_NOT_COMPLETE';
	if (row.emailDeleted !== 0) return 'EMAIL_INACTIVE';
	if (row.accountDeleted !== 0) return 'ACCOUNT_INACTIVE';
	if (row.userDeleted !== 0 || row.userStatus !== 0) return 'USER_INACTIVE';
	if (row.principalState !== 'ACTIVE' || row.principalDesiredState !== 'ACTIVE' || !row.principalId) {
		return 'PRINCIPAL_NOT_ACTIVE';
	}
	if (!row.rawKey || !row.sourceKey) return 'RAW_MIME_MISSING';
	return '';
}

/** D1、附件和原始 MIME 全部完成后，才允许产生最小化 Queue 消息。 */
export async function enqueueInboundSync(env, emailRow) {
	return enqueueInboundSyncInternal(env, emailRow, false);
}

async function enqueueInboundSyncInternal(env, emailRow, force) {
	if (!emailRow?.emailId) throw new TypeError('Completed email row is required');
	const row = await selectEligibleEmail(env, { emailId: emailRow.emailId });
	if (!force && ['QUEUED', 'RETRYING', 'SYNCED', 'FAILED', 'SKIPPED', 'BLOCKED_PRINCIPAL'].includes(row?.syncStatus)) {
		return { enqueued: false, reason: `ALREADY_${row.syncStatus}` };
	}
	if (force && ['SYNCED', 'FAILED'].includes(row?.syncStatus)) {
		return { enqueued: false, reason: `ALREADY_${row.syncStatus}` };
	}
	const reason = skipReason(row);
	if (reason) {
		const status = reason === 'PRINCIPAL_NOT_ACTIVE' ? SYNC_STATUS.BLOCKED_PRINCIPAL : SYNC_STATUS.SKIPPED;
		await setSyncState(env, emailRow.emailId, status, reason);
		return { enqueued: false, reason };
	}
	if (!env.INBOUND_SYNC_QUEUE?.send) throw new Error('INBOUND_SYNC_QUEUE_NOT_CONFIGURED');

	const message = inboundMessage(row);
	await env.INBOUND_SYNC_QUEUE.send(message);
	await setSyncState(env, row.emailId, SYNC_STATUS.QUEUED);
	return { enqueued: true, message };
}

/**
 * 修复 D1 与 Queue 之间无法事务提交留下的中间状态。相同 sourceKey 始终
 * 复用同一幂等键，因此重复 Queue 消息不会在 Stalwart 生成重复邮件。
 */
export async function recoverInboundSync(env, { limit = 100 } = {}) {
	if (!env.INBOUND_SYNC_QUEUE?.send) return { recovered: 0, failed: 0 };
	const batchLimit = normalizePositiveInteger(limit, 'limit');
	const { results = [] } = await env.db.prepare(`
		SELECT e.email_id AS emailId
		FROM email e
		LEFT JOIN mail_principal_link p ON p.account_id = e.account_id
		WHERE e.ingest_state = 'COMPLETE'
		  AND (
			e.stalwart_sync_status = 'PENDING'
			OR (e.stalwart_sync_status = 'BLOCKED_PRINCIPAL'
				AND p.actual_state = 'ACTIVE' AND p.desired_state = 'ACTIVE'
				AND p.stalwart_principal_id IS NOT NULL)
			OR (e.stalwart_sync_status = 'QUEUED'
				AND e.stalwart_sync_updated_at <= datetime('now', '-15 minutes'))
			OR (e.stalwart_sync_status = 'SKIPPED'
				AND e.stalwart_sync_error = 'UNMANAGED_DOMAIN'
				AND p.actual_state = 'ACTIVE' AND p.desired_state = 'ACTIVE'
				AND p.stalwart_principal_id IS NOT NULL)
		  )
		ORDER BY e.email_id
		LIMIT ?
	`).bind(batchLimit).all();
	let recovered = 0;
	let failed = 0;
	for (const row of results) {
		try {
			const result = await enqueueInboundSyncInternal(env, row, true);
			if (result.enqueued) recovered += 1;
		} catch (error) {
			failed += 1;
			const code = typeof error?.code === 'string' ? error.code : 'RECOVERY_FAILED';
			console.error(`[inbound-sync] recovery emailId=${row.emailId} code=${code}`);
		}
	}
	return { recovered, failed };
}

async function consumeOne(message, env, deliver) {
	const payload = parseInboundMessage(message.body);
	const row = await selectEligibleEmail(env, { sourceKey: payload.sourceKey });
	if (!row || row.accountId !== payload.accountId || row.rawKey !== payload.rawKey
		|| row.recipient?.toLowerCase() !== payload.recipient) {
		throw new PermanentBridgeError('QUEUE_MESSAGE_MISMATCH', 'Queue message does not match persisted email');
	}
	if ([SYNC_STATUS.SYNCED, SYNC_STATUS.FAILED, SYNC_STATUS.SKIPPED].includes(row.syncStatus)) {
		return { duplicate: true, terminalStatus: row.syncStatus };
	}
	const reason = skipReason(row);
	if (reason) {
		await setSyncState(env, row.emailId, SYNC_STATUS.SKIPPED, reason);
		return { skipped: true, reason };
	}

	const object = await env.r2.get(payload.rawKey);
	if (!object) throw new Error('RAW_MIME_NOT_FOUND');
	if (object.customMetadata?.sourceKey !== payload.sourceKey) {
		throw new PermanentBridgeError(
			'RAW_MIME_METADATA_MISMATCH',
			'Raw MIME metadata does not match queue message',
		);
	}
	const rawMime = await object.arrayBuffer();
	await deliver(env, {
		rawMime,
		recipient: payload.recipient,
		envelopeFrom: row.envelopeFrom || '',
		idempotencyKey: payload.idempotencyKey,
	});
	await setSyncState(env, row.emailId, SYNC_STATUS.SYNCED);
	return { synced: true };
}

/** 每条消息独立 ack/retry，避免一封坏邮件阻塞整个批次。 */
export async function consumeInboundBatch(batch, env, { deliver = deliverInboundToBridge } = {}) {
	for (const message of batch.messages) {
		try {
			await consumeOne(message, env, deliver);
			message.ack();
		} catch (error) {
			const sourceKey = typeof message.body === 'object' ? message.body?.sourceKey : null;
			const row = sourceKey ? await selectEligibleEmail(env, { sourceKey }).catch(() => null) : null;
			if (error instanceof PermanentBridgeError || error?.permanent === true) {
				// 畸形消息不得借一个真实 sourceKey 污染对应邮件的同步状态。
				if (row && error.code !== 'QUEUE_MESSAGE_MISMATCH') {
					await setSyncState(env, row.emailId, SYNC_STATUS.FAILED, error.code || 'PERMANENT_FAILURE');
				}
				message.ack();
			} else {
				if (row) await setSyncState(env, row.emailId, SYNC_STATUS.RETRYING, error.code || 'TRANSIENT_FAILURE');
				message.retry();
			}
		}
	}
}

/** 管理员显式触发单封异常邮件重新入队；绝不直接写 SYNCED，仍由 Bridge 核验后更新。 */
export async function replayInboundSync(env, emailId) {
	const normalizedId = normalizePositiveInteger(emailId, 'emailId');
	const row = await selectEligibleEmail(env, { emailId: normalizedId });
	if (!row) return { replayed: false, reason: 'EMAIL_NOT_FOUND', status: 404 };
	if (row.syncStatus === SYNC_STATUS.SYNCED) {
		return { replayed: false, reason: 'ALREADY_SYNCED', status: 409 };
	}
	const reason = skipReason(row);
	if (reason) return { replayed: false, reason, status: 409 };
	if (!env.INBOUND_SYNC_QUEUE?.send) {
		return { replayed: false, reason: 'INBOUND_SYNC_QUEUE_NOT_CONFIGURED', status: 503 };
	}
	const message = inboundMessage(row);
	await env.INBOUND_SYNC_QUEUE.send(message);
	const updated = await setSyncState(env, row.emailId, SYNC_STATUS.QUEUED, '');
	if (!updated) return { replayed: false, reason: 'STATE_TRANSITION_REJECTED', status: 409 };
	return { replayed: true, emailId: row.emailId, status: SYNC_STATUS.QUEUED };
}

export { inboundMessage, parseInboundMessage, skipReason };

export default {
	consumeInboundBatch,
	enqueueInboundSync,
	recoverInboundSync,
	replayInboundSync,
};
