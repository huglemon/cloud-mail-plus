import { storeRawEmail } from './raw-email-service';

export const SENT_SYNC_QUEUE_NAME = 'cloud-mail-stalwart-sent';
export const SENT_SYNC_MESSAGE_VERSION = 1;
const SENT_SYNC_LEASE_MS = 60_000;

function required(value, name) {
	if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) throw new TypeError(`${name} is required`);
	return value.trim();
}

function messageFor(row) {
	return {
		version: SENT_SYNC_MESSAGE_VERSION,
		idempotencyKey: required(row.idempotencyKey, 'idempotencyKey'),
		account: required(row.account, 'account').toLowerCase(),
		rawKey: required(row.rawKey, 'rawKey'),
		sourceKey: required(row.sourceKey, 'sourceKey'),
	};
}

function parseMessage(body) {
	let value;
	try {
		value = typeof body === 'string' ? JSON.parse(body) : body;
	} catch {
		throw Object.assign(new Error('Invalid Sent sync queue message'), { permanent: true, code: 'INVALID_QUEUE_MESSAGE' });
	}
	if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== SENT_SYNC_MESSAGE_VERSION) {
		throw Object.assign(new Error('Invalid Sent sync queue message'), { permanent: true, code: 'INVALID_QUEUE_MESSAGE' });
	}
	let normalized;
	try {
		normalized = messageFor(value);
	} catch {
		throw Object.assign(new Error('Invalid Sent sync queue message'), { permanent: true, code: 'INVALID_QUEUE_MESSAGE' });
	}
	if (Object.keys(value).sort().join(',') !== Object.keys(normalized).sort().join(',')) {
		throw Object.assign(new Error('Invalid Sent sync queue message'), { permanent: true, code: 'INVALID_QUEUE_MESSAGE' });
	}
	return normalized;
}

export async function ensureSentSyncSchema(db) {
	await db.prepare(`CREATE TABLE IF NOT EXISTS sent_sync_outbox (
		idempotency_key TEXT PRIMARY KEY,
		account_email TEXT NOT NULL,
		raw_key TEXT NOT NULL,
		source_key TEXT NOT NULL,
		status TEXT NOT NULL,
		attempts INTEGER NOT NULL DEFAULT 0,
		last_error TEXT NOT NULL DEFAULT '',
		lease_token TEXT,
		lease_until INTEGER,
		create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`).run();
	const { results = [] } = await db.prepare('PRAGMA table_info(sent_sync_outbox)').all();
	for (const [name, definition] of [
		['lease_token', 'TEXT'],
		['lease_until', 'INTEGER'],
	]) {
		if (results.some(column => column.name === name)) continue;
		try {
			await db.prepare(`ALTER TABLE sent_sync_outbox ADD COLUMN ${name} ${definition}`).run();
		} catch (error) {
			// 多个实例同时执行兼容迁移时，另一个实例可能已先添加该列。
			const refreshed = await db.prepare('PRAGMA table_info(sent_sync_outbox)').all();
			if (!refreshed.results?.some(column => column.name === name)) throw error;
		}
	}
}

async function markQueued(env, key, now = Date.now()) {
	await env.db.prepare(`UPDATE sent_sync_outbox
		SET status = 'QUEUED', lease_token = NULL, lease_until = NULL,
			update_time = CURRENT_TIMESTAMP
		WHERE idempotency_key = ?
			AND (
				status IN ('PENDING', 'QUEUED', 'RETRYING')
				OR (status = 'PROCESSING' AND COALESCE(lease_until, 0) <= ?)
			)`)
		.bind(key, now).run();
}

async function selectRow(env, key) {
	return await env.db.prepare(`SELECT
		idempotency_key AS idempotencyKey, account_email AS account,
		raw_key AS rawKey, source_key AS sourceKey, status, attempts,
		lease_token AS leaseToken, lease_until AS leaseUntil
		FROM sent_sync_outbox WHERE idempotency_key = ?`).bind(key).first();
}

function leaseToken() {
	return globalThis.crypto?.randomUUID?.()
		|| `sent-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function claimRow(env, key, now = Date.now()) {
	const token = leaseToken();
	const result = await env.db.prepare(`UPDATE sent_sync_outbox
		SET status = 'PROCESSING', lease_token = ?, lease_until = ?, update_time = CURRENT_TIMESTAMP
		WHERE idempotency_key = ?
			AND (
				status IN ('PENDING', 'QUEUED', 'RETRYING')
				OR (status = 'PROCESSING' AND COALESCE(lease_until, 0) <= ?)
			)`)
		.bind(token, now + SENT_SYNC_LEASE_MS, key, now).run();
	const changes = result?.meta?.changes ?? result?.changes ?? 0;
	if (changes !== 1) return null;
	const row = await selectRow(env, key);
	return row?.status === 'PROCESSING' && row.leaseToken === token ? { row, token } : null;
}

async function finishClaim(env, key, token, status, errorCode = '') {
	const result = await env.db.prepare(`UPDATE sent_sync_outbox
		SET status = ?, last_error = ?, attempts = attempts + 1,
			lease_token = NULL, lease_until = NULL, update_time = CURRENT_TIMESTAMP
		WHERE idempotency_key = ? AND status = 'PROCESSING' AND lease_token = ?`)
		.bind(status, errorCode, key, token).run();
	return (result?.meta?.changes ?? result?.changes ?? 0) === 1;
}

async function deliverStored(env, row, token, deliver) {
	const object = await env.r2.get(row.rawKey);
	if (!object) throw Object.assign(new Error('Sent MIME object is missing'), { code: 'RAW_MIME_NOT_FOUND' });
	if (object.customMetadata?.sourceKey !== row.sourceKey) {
		throw Object.assign(new Error('Sent MIME metadata mismatch'), { permanent: true, code: 'RAW_MIME_METADATA_MISMATCH' });
	}
	const rawMime = await object.arrayBuffer();
	await deliver(env, row.account, rawMime, { idempotencyKey: row.idempotencyKey });
	if (!await finishClaim(env, row.idempotencyKey, token, 'SYNCED')) {
		throw Object.assign(new Error('Sent sync lease was lost'), { code: 'SYNC_LEASE_LOST' });
	}
}

/** 持久化 raw MIME 后仅将最小元数据放入 Queue。 */
export async function enqueueSentSync(env, { account, rawMime }, { deliver }) {
	const normalizedAccount = required(account, 'account').toLowerCase();
	if (!env?.db || !env?.r2) throw new Error('Sent sync requires D1 and R2 bindings');
	await ensureSentSyncSchema(env.db);
	const stored = await storeRawEmail({
		bucket: env.r2,
		canonicalAccountEmail: normalizedAccount,
		raw: rawMime,
		receivedAt: new Date(),
	});
	const rowInput = {
		idempotencyKey: `sent:${stored.sourceKey}`,
		account: normalizedAccount,
		rawKey: stored.rawKey,
		sourceKey: stored.sourceKey,
	};
	await env.db.prepare(`INSERT OR IGNORE INTO sent_sync_outbox (
		idempotency_key, account_email, raw_key, source_key, status
	) VALUES (?, ?, ?, ?, 'PENDING')`).bind(
		rowInput.idempotencyKey, rowInput.account, rowInput.rawKey, rowInput.sourceKey,
	).run();
	const row = await selectRow(env, rowInput.idempotencyKey);
	if (!row || row.account !== rowInput.account || row.rawKey !== rowInput.rawKey || row.sourceKey !== rowInput.sourceKey) {
		throw new Error('Sent sync outbox fingerprint mismatch');
	}
	if (row.status === 'SYNCED') return { enqueued: false, duplicate: true, message: messageFor(row) };
	if (env.SENT_SYNC_QUEUE?.send) {
		const message = messageFor(row);
		await env.SENT_SYNC_QUEUE.send(message);
		await markQueued(env, row.idempotencyKey);
		return { enqueued: true, message };
	}
	if (typeof deliver !== 'function') throw new Error('Sent sync deliver function is required');
	const claim = await claimRow(env, row.idempotencyKey);
	if (!claim) {
		const current = await selectRow(env, row.idempotencyKey);
		if (current?.status === 'SYNCED') return { enqueued: false, duplicate: true, message: messageFor(current) };
		throw Object.assign(new Error('Sent sync is already processing'), { code: 'SYNC_ALREADY_PROCESSING' });
	}
	try {
		await deliverStored(env, claim.row, claim.token, deliver);
		return { enqueued: false, synced: true, message: messageFor(claim.row) };
	} catch (error) {
		await finishClaim(
			env, claim.row.idempotencyKey, claim.token,
			error?.permanent ? 'FAILED' : 'RETRYING', error?.code || 'SYNC_FAILED',
		);
		throw error;
	}
}

export async function consumeSentSyncBatch(batch, env, { deliver }) {
	await ensureSentSyncSchema(env.db);
	for (const queueMessage of batch.messages) {
		let payload;
		let claim;
		try {
			payload = parseMessage(queueMessage.body);
			const row = await selectRow(env, payload.idempotencyKey);
			if (!row || row.account !== payload.account || row.rawKey !== payload.rawKey || row.sourceKey !== payload.sourceKey) {
				throw Object.assign(new Error('Sent sync queue message mismatch'), { permanent: true, code: 'QUEUE_MESSAGE_MISMATCH' });
			}
			if (row.status === 'SYNCED' || row.status === 'FAILED') {
				queueMessage.ack();
				continue;
			}
			claim = await claimRow(env, payload.idempotencyKey);
			if (!claim) {
				const current = await selectRow(env, payload.idempotencyKey);
				if (current?.status === 'SYNCED' || current?.status === 'FAILED') queueMessage.ack();
				else queueMessage.retry();
				continue;
			}
			await deliverStored(env, claim.row, claim.token, deliver);
			queueMessage.ack();
		} catch (error) {
			if (claim) {
				await finishClaim(
					env, claim.row.idempotencyKey, claim.token,
					error?.permanent ? 'FAILED' : 'RETRYING', error?.code || 'SYNC_FAILED',
				)
					.catch(() => {});
			}
			if (error?.permanent) queueMessage.ack();
			else queueMessage.retry();
		}
	}
}

export async function recoverSentSync(env, { limit = 100 } = {}) {
	if (!env?.SENT_SYNC_QUEUE?.send || !env?.db) return { recovered: 0, failed: 0 };
	await ensureSentSyncSchema(env.db);
	const safeLimit = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Math.min(500, Number(limit)) : 100;
	const { results = [] } = await env.db.prepare(`SELECT
		idempotency_key AS idempotencyKey, account_email AS account,
		raw_key AS rawKey, source_key AS sourceKey
		FROM sent_sync_outbox
		WHERE status IN ('PENDING', 'RETRYING')
			OR (status = 'QUEUED' AND update_time <= datetime('now', '-15 minutes'))
			OR (status = 'PROCESSING' AND COALESCE(lease_until, 0) <= ?)
		ORDER BY create_time LIMIT ?`).bind(Date.now(), safeLimit).all();
	let recovered = 0;
	let failed = 0;
	for (const row of results) {
		try {
			await env.SENT_SYNC_QUEUE.send(messageFor(row));
			await markQueued(env, row.idempotencyKey);
			recovered += 1;
		} catch {
			failed += 1;
		}
	}
	return { recovered, failed };
}

export async function replaySentSync(env, idempotencyKey) {
	const key = required(idempotencyKey, 'idempotencyKey');
	if (!env?.db) return { replayed: false, reason: 'DB_NOT_CONFIGURED', status: 503 };
	if (!env?.SENT_SYNC_QUEUE?.send) return { replayed: false, reason: 'SENT_SYNC_QUEUE_NOT_CONFIGURED', status: 503 };
	await ensureSentSyncSchema(env.db);
	const row = await selectRow(env, key);
	if (!row) return { replayed: false, reason: 'SENT_SYNC_NOT_FOUND', status: 404 };
	if (row.status === 'SYNCED') return { replayed: false, reason: 'ALREADY_SYNCED', status: 409 };
	const message = messageFor(row);
	await env.SENT_SYNC_QUEUE.send(message);
	const result = await env.db.prepare(`UPDATE sent_sync_outbox
		SET status = 'QUEUED', last_error = '', lease_token = NULL, lease_until = NULL,
			update_time = CURRENT_TIMESTAMP
		WHERE idempotency_key = ?
			AND status IN ('PENDING', 'QUEUED', 'RETRYING', 'FAILED')`)
		.bind(key).run();
	if ((result?.meta?.changes ?? result?.changes ?? 0) !== 1) {
		return { replayed: false, reason: 'STATE_TRANSITION_REJECTED', status: 409 };
	}
	return { replayed: true, idempotencyKey: key, status: 'QUEUED' };
}

export { messageFor as sentSyncMessage, parseMessage as parseSentSyncMessage };
