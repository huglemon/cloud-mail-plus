/**
 * [INPUT]: Bridge 原始 MIME、PostalMime、Cloudflare 投递与 D1/R2。
 * [OUTPUT]: 验证请求、幂等投递并归档邮件、回复引用和附件。
 * [POS]: 外部 SMTP 客户端的投递入口服务。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import PostalMime from 'postal-mime';
import { parseHTML } from 'linkedom';

import { emailConst, isDel } from '../const/entity-const';
import { attConst } from '../const/entity-const';
import constant from '../const/constant';
import cfEmailService from './cf-email-service';
import { saveOutboundMessageIds } from './outbound-message-id-service';
import { storeRawEmail } from './raw-email-service';
import attService from './att-service';
import fileUtils from '../utils/file-utils';
import { isReferencedCid, normalizeContentId, normalizeDisposition } from '../utils/mime-utils';

export const RAW_SEND_PATH = '/external/send-raw';
const MAX_CLOCK_SKEW_SECONDS = 300;
const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const encoder = new TextEncoder();

export class RawSendError extends Error {
	constructor(code, message, { status = 400, retryable = false } = {}) {
		super(message);
		this.name = 'RawSendError';
		this.code = code;
		this.status = status;
		this.retryable = retryable;
	}
}

function requiredSingleLine(value, name, maxLength = 512) {
	if (typeof value !== 'string' || !value.trim()) {
		throw new RawSendError('RAW_SEND_BAD_REQUEST', `${name} is required`);
	}
	const normalized = value.trim();
	if (normalized.length > maxLength || /[\r\n]/.test(normalized)) {
		throw new RawSendError('RAW_SEND_BAD_REQUEST', `${name} is invalid`);
	}
	return normalized;
}

function bytesView(value) {
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	throw new RawSendError('RAW_SEND_BAD_REQUEST', 'raw MIME body is required');
}

function bytesToHex(bytes) {
	return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(value) {
	const bytes = typeof value === 'string' ? encoder.encode(value) : bytesView(value);
	return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

async function hmacHex(secret, canonical) {
	const key = await crypto.subtle.importKey(
		'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
	);
	return bytesToHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(canonical))));
}

function constantTimeEqualHex(left, right) {
	if (!/^[a-f0-9]{64}$/i.test(left || '') || !/^[a-f0-9]{64}$/i.test(right || '')) return false;
	const a = left.toLowerCase();
	const b = right.toLowerCase();
	let difference = 0;
	for (let index = 0; index < a.length; index += 1) {
		difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
	}
	return difference === 0;
}

function normalizeEmail(value, name) {
	const email = requiredSingleLine(value, name, 320).toLowerCase();
	if (!/^[^\s@<>]+@[^\s@<>]+$/.test(email)) {
		throw new RawSendError('RAW_SEND_BAD_REQUEST', `${name} is invalid`);
	}
	return email;
}

export function normalizeEnvelopeRecipients(value) {
	const source = Array.isArray(value) ? value : String(value || '').split(',');
	const recipients = [...new Set(source.map(item => normalizeEmail(item, 'envelope recipient')))];
	// Cloudflare 的 Email binding 是逐收件人提交，没有跨收件人的原子事务。
	// Bridge 必须为每个 SMTP RCPT 使用独立幂等键调用，才能安全恢复失败而不重复
	// 已成功的收件人。
	if (recipients.length !== 1) {
		throw new RawSendError('RAW_SEND_SINGLE_RECIPIENT_REQUIRED', 'exactly one envelope recipient is required');
	}
	return recipients;
}

export function rawSendMaxBytes(env) {
	const configured = Number(env?.RAW_SEND_MAX_BYTES);
	return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : DEFAULT_MAX_BYTES;
}

export async function ensureRawSendSchema(db) {
	await db.batch([
		db.prepare(`CREATE TABLE IF NOT EXISTS raw_send_delivery (
			idempotency_key TEXT PRIMARY KEY,
			fingerprint TEXT NOT NULL,
			state TEXT NOT NULL,
			email_id INTEGER,
			provider_message_id TEXT,
			accepted_count INTEGER NOT NULL DEFAULT 0,
			failed_count INTEGER NOT NULL DEFAULT 0,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS raw_send_nonce (
			nonce TEXT PRIMARY KEY,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		)`),
		db.prepare(`DELETE FROM raw_send_nonce
			WHERE create_time < datetime('now', '-10 minutes')`),
	]);
}

/** 验证 Bridge 到 Worker 的原始 MIME 请求；不复用通用 External API key。 */
export async function verifyRawSendHmac({ env, headers, rawMime, now = Date.now }) {
	const secret = requiredSingleLine(env?.MAIL_BRIDGE_HMAC_KEY, 'MAIL_BRIDGE_HMAC_KEY', 4096);
	const timestamp = requiredSingleLine(headers.get('x-bridge-timestamp'), 'x-bridge-timestamp', 32);
	const nonce = requiredSingleLine(headers.get('x-bridge-nonce'), 'x-bridge-nonce', 128);
	const claimedHash = requiredSingleLine(headers.get('x-bridge-content-sha256'), 'x-bridge-content-sha256', 64);
	const signature = requiredSingleLine(headers.get('x-bridge-signature'), 'x-bridge-signature', 64);
	const envelopeFrom = normalizeEmail(headers.get('x-envelope-from'), 'envelope from');
	const recipients = normalizeEnvelopeRecipients(headers.get('x-envelope-recipient'));
	const idempotencyKey = requiredSingleLine(headers.get('x-idempotency-key'), 'idempotency key', 200);
	const epochSeconds = Number(timestamp);
	if (!/^\d+$/.test(timestamp) || Math.abs(Math.floor(Number(now()) / 1000) - epochSeconds) > MAX_CLOCK_SKEW_SECONDS) {
		throw new RawSendError('RAW_SEND_STALE_REQUEST', 'request timestamp is outside the allowed window', { status: 401 });
	}
	const bodyHash = await sha256Hex(rawMime);
	if (!constantTimeEqualHex(claimedHash, bodyHash)) {
		throw new RawSendError('RAW_SEND_BODY_HASH_MISMATCH', 'request body hash is invalid', { status: 401 });
	}
	const metadataHash = await sha256Hex([envelopeFrom, recipients[0], idempotencyKey].join('\n'));
	const expected = await hmacHex(
		secret,
		['POST', RAW_SEND_PATH, timestamp, nonce, bodyHash, metadataHash].join('\n'),
	);
	if (!constantTimeEqualHex(signature, expected)) {
		throw new RawSendError('RAW_SEND_UNAUTHORIZED', 'request signature is invalid', { status: 401 });
	}

	await ensureRawSendSchema(env.db);
	try {
		await env.db.prepare('INSERT INTO raw_send_nonce (nonce) VALUES (?)').bind(nonce).run();
	} catch {
		throw new RawSendError('RAW_SEND_REPLAY', 'request nonce was already used', { status: 409 });
	}
	return { envelopeFrom, recipients, idempotencyKey };
}

async function findActiveSender(db, envelopeFrom) {
	return await db.prepare(`
		SELECT a.account_id AS accountId, a.user_id AS userId, a.email AS email
		FROM account a
		JOIN user u ON u.user_id = a.user_id
		JOIN mail_principal_link p ON p.account_id = a.account_id
		WHERE lower(a.email) = ? AND a.is_del = 0 AND u.is_del = 0 AND u.status = 0
			AND p.desired_state = 'ACTIVE' AND p.actual_state = 'ACTIVE'
		LIMIT 1
	`).bind(envelopeFrom).first();
}

function changed(result) {
	return Number(result?.meta?.changes ?? result?.changes ?? 0);
}

function hasTopLevelSeparator(value, target) {
	let quoted = false;
	let escaped = false;
	let angleDepth = 0;
	let commentDepth = 0;
	for (const character of String(value || '')) {
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quoted && character === '\\') {
			escaped = true;
			continue;
		}
		if (character === '"' && commentDepth === 0) quoted = !quoted;
		if (quoted) continue;
		if (character === '(') commentDepth += 1;
		if (character === ')' && commentDepth > 0) commentDepth -= 1;
		if (commentDepth > 0) continue;
		if (character === '<') angleDepth += 1;
		if (character === '>' && angleDepth > 0) angleDepth -= 1;
		if (angleDepth === 0 && character === target) return true;
	}
	return false;
}

async function parseAndValidateMimeFrom(rawMime, senderEmail) {
	let parsed;
	try {
		parsed = await PostalMime.parse(rawMime);
	} catch {
		throw new RawSendError('RAW_SEND_INVALID_MIME', 'raw MIME could not be parsed');
	}
	const fromHeaders = (parsed?.headers || []).filter(header => header?.key?.toLowerCase() === 'from');
	const rawFrom = fromHeaders[0]?.value || '';
	const parsedAddress = parsed?.from?.address;
	if (
		fromHeaders.length !== 1
		|| typeof parsedAddress !== 'string'
		|| parsed?.from?.group
		|| hasTopLevelSeparator(rawFrom, ',')
		|| hasTopLevelSeparator(rawFrom, ';')
		|| hasTopLevelSeparator(rawFrom, ':')
	) {
		throw new RawSendError('RAW_SEND_INVALID_FROM', 'MIME must contain exactly one mailbox in From');
	}
	let normalized;
	try {
		normalized = normalizeEmail(parsedAddress, 'MIME From');
	} catch {
		throw new RawSendError('RAW_SEND_INVALID_FROM', 'MIME From is invalid');
	}
	if (normalized !== senderEmail) {
		throw new RawSendError('RAW_SEND_FROM_MISMATCH', 'MIME From does not match the authenticated account', { status: 403 });
	}
	return parsed;
}

async function archiveSent({ env, stored, parsed, sender, recipients, archiveKey, messageId }) {
	const attachments = (parsed?.attachments || []).map((item, mimePartIndex) => {
		const contentId = normalizeContentId(item.contentId) || null;
		const disposition = normalizeDisposition(item.contentDisposition || item.disposition) || null;
		return {
			content: item.content,
			contentId,
			disposition,
			filename: item.filename || `attachment-${mimePartIndex + 1}`,
			mimeType: item.mimeType || 'application/octet-stream',
			mimePartIndex,
		};
	});
	const cidAttachments = attachments.filter(item => item.contentId);
	let archivedHtml = parsed?.html || '';
	if (archivedHtml && cidAttachments.length) {
		const { document } = parseHTML(archivedHtml);
		for (const image of Array.from(document.querySelectorAll('img'))) {
			const src = image.getAttribute('src');
			const attachment = cidAttachments.find(item => isReferencedCid(item.contentId, src));
			if (attachment) image.setAttribute('src', `{{domain}}${constant.ATTACHMENT_PREFIX}${await fileUtils.getBuffHash(attachment.content)}${fileUtils.getExtFileName(attachment.filename)}`);
		}
		archivedHtml = document.toString();
	}
	const parsedRecipients = [parsed?.to, parsed?.cc, parsed?.bcc]
		.flatMap(value => Array.isArray(value) ? value : [])
		.map(value => value?.address)
		.filter(Boolean);
	const archivedRecipients = [...new Set([...parsedRecipients, ...recipients]
		.map(address => String(address).trim().toLowerCase()))];
	const recipientJson = JSON.stringify(archivedRecipients.map(address => ({ address, name: '' })));
	await env.db.prepare(`
		INSERT OR IGNORE INTO email (
			send_email, name, account_id, user_id, subject, text, content,
			cc, bcc, recipient, to_email, message_id, in_reply_to, relation, envelope_from,
			type, status, raw_key, source_key, ingest_state,
			stalwart_sync_status, post_receive_state, is_del
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'COMPLETE', 'SKIPPED', 'COMPLETE', ?)
	`).bind(
		sender.email,
		parsed?.from?.name || '',
		sender.accountId,
		sender.userId,
		parsed?.subject || '',
		parsed?.text || '',
		archivedHtml,
		JSON.stringify(parsed?.cc || []),
		JSON.stringify(parsed?.bcc || []),
		recipientJson,
		recipients[0],
		messageId || parsed?.messageId || '',
		parsed?.inReplyTo || '',
		parsed?.references || '',
		sender.email,
		emailConst.status.SENT,
		stored.rawKey,
		archiveKey,
		isDel.NORMAL,
	).run();
	const row = await env.db.prepare('SELECT email_id AS emailId FROM email WHERE source_key = ?')
		.bind(archiveKey).first();
	if (!row) throw new RawSendError('RAW_SEND_ARCHIVE_FAILED', 'sent message could not be archived', { status: 503, retryable: true });
	if (attachments.length > 0) {
		const existing = await env.db.prepare('SELECT att_id AS attId FROM attachments WHERE email_id = ? LIMIT 1')
			.bind(row.emailId).first();
		if (!existing) {
			if (archivedHtml !== (parsed?.html || '')) {
				await env.db.prepare('UPDATE email SET content = ? WHERE email_id = ?')
					.bind(archivedHtml, row.emailId).run();
			}
			const attachmentRows = [];
			for (const attachment of attachments) {
				const key = constant.ATTACHMENT_PREFIX
					+ await fileUtils.getBuffHash(attachment.content)
					+ fileUtils.getExtFileName(attachment.filename);
				attachmentRows.push({
					content: attachment.content,
					accountId: sender.accountId,
					emailId: row.emailId,
					filename: attachment.filename,
					key,
					mimePartIndex: attachment.mimePartIndex,
					mimeType: attachment.mimeType,
					size: attachment.content?.length ?? attachment.content?.byteLength ?? 0,
					type: attachment.contentId ? attConst.type.EMBED : attConst.type.ATT,
					userId: sender.userId,
					contentId: attachment.contentId,
					disposition: attachment.disposition,
				});
			}
			await attService.addAtt({ env }, attachmentRows);
		}
	}
	// SMTP 的一封邮件会按信封收件人并行拆分。归档行按 message scope
	// 去重，但每个分支仍需把自己的（含 Bcc）收件人原子合并进去。
	for (const recipient of archivedRecipients) {
		await env.db.prepare(`UPDATE email
			SET recipient = CASE
				WHEN EXISTS (
					SELECT 1 FROM json_each(CASE WHEN json_valid(recipient) THEN recipient ELSE '[]' END)
					WHERE lower(json_extract(value, '$.address')) = ?
				) THEN recipient
				ELSE json_insert(
					CASE WHEN json_valid(recipient) THEN recipient ELSE '[]' END,
					'$[#]', json_object('address', ?, 'name', '')
				)
			END
			WHERE email_id = ?`).bind(recipient, recipient, row.emailId).run();
	}
	if (messageId) {
		try {
			await saveOutboundMessageIds(env, row.emailId, [{
				ok: true,
				messageId,
				rcpt: recipients[0],
			}]);
		} catch (error) {
			// Cloudflare 已接受邮件；映射失败不能让 SMTP 自动重发。
			console.warn('[raw-send] provider Message-ID mapping failed', {
				code: error?.code || 'D1_MAPPING_ERROR',
			});
		}
	}
	return row.emailId;
}

function publicDelivery(row, duplicate) {
	return {
		duplicate,
		state: row.state,
		emailId: row.emailId ?? row.email_id ?? null,
		messageId: row.providerMessageId ?? row.provider_message_id ?? null,
		acceptedCount: row.acceptedCount ?? row.accepted_count ?? 0,
		failedCount: row.failedCount ?? row.failed_count ?? 0,
	};
}

export async function sendRawMime({
	env,
	rawMime,
	envelopeFrom,
	recipients,
	idempotencyKey,
	send = cfEmailService.sendRaw,
}) {
	const body = bytesView(rawMime);
	if (body.byteLength === 0 || body.byteLength > rawSendMaxBytes(env)) {
		throw new RawSendError('RAW_SEND_BODY_SIZE', 'raw MIME body size is invalid', { status: 413 });
	}
	const senderEmail = normalizeEmail(envelopeFrom, 'envelope from');
	const normalizedRecipients = normalizeEnvelopeRecipients(recipients);
	const key = requiredSingleLine(idempotencyKey, 'idempotency key', 200);
	await ensureRawSendSchema(env.db);
	const sender = await findActiveSender(env.db, senderEmail);
	if (!sender) throw new RawSendError('RAW_SEND_SENDER_FORBIDDEN', 'sender is not an active mailbox', { status: 403 });
	// 所有可控副作用之前先验证顶层 From。解析失败、多 From、组地址或与
	// 已认证 envelope sender 不一致时，不写 R2、不建 SENDING、不调用发送。
	const parsed = await parseAndValidateMimeFrom(body, senderEmail);
	const bodyHash = await sha256Hex(body);
	const fingerprint = await sha256Hex(`${senderEmail}\0${normalizedRecipients.join(',')}\0${bodyHash}`);
	// Bridge splits one SMTP transaction into recipient-specific delivery calls so
	// each RCPT can be retried independently. Sent archival must instead stay at
	// message scope: sender + exact MIME bytes are identical for every split call.
	const archiveKey = `outbound:${await sha256Hex(`${senderEmail}\0${bodyHash}`)}`;
	const inserted = await env.db.prepare(`
		INSERT OR IGNORE INTO raw_send_delivery (idempotency_key, fingerprint, state)
		VALUES (?, ?, 'PREPARING')
	`).bind(key, fingerprint).run();
	let row = await env.db.prepare('SELECT * FROM raw_send_delivery WHERE idempotency_key = ?').bind(key).first();
	if (!row || row.fingerprint !== fingerprint) {
		throw new RawSendError('RAW_SEND_IDEMPOTENCY_CONFLICT', 'idempotency key belongs to a different request', { status: 409 });
	}

	let ownsPreparation = changed(inserted) === 1;
	if (!ownsPreparation && !['SENT', 'PARTIAL'].includes(row.state)) {
		// PREPARING has not crossed the external-send boundary, so a failed or
		// abandoned storage phase can be reclaimed safely. A generous expiry
		// prevents a live request from being raced by an ordinary retry.
		const reclaimed = await env.db.prepare(`UPDATE raw_send_delivery
			SET state = 'PREPARING', update_time = CURRENT_TIMESTAMP
			WHERE idempotency_key = ? AND fingerprint = ?
			  AND (state = 'PREPARE_FAILED'
				OR (state = 'PREPARING' AND update_time <= datetime('now', '-5 minutes')))`)
			.bind(key, fingerprint).run();
		ownsPreparation = changed(reclaimed) === 1;
		if (!ownsPreparation) {
			throw new RawSendError('RAW_SEND_OUTCOME_UNKNOWN', 'previous delivery outcome is not safe to retry', {
				status: 409,
				retryable: false,
			});
		}
	}

	if (!ownsPreparation) {
		if (row.email_id) return publicDelivery(row, true);
		const stored = await storeRawEmail({
			bucket: env.r2,
			canonicalAccountEmail: sender.email,
			raw: body,
			receivedAt: new Date(),
		});
		if (!row.email_id) {
			const emailId = await archiveSent({
				env, stored, parsed, sender, recipients: normalizedRecipients,
				archiveKey, messageId: row.provider_message_id,
			});
			await env.db.prepare(`UPDATE raw_send_delivery SET email_id = ?, update_time = CURRENT_TIMESTAMP
				WHERE idempotency_key = ? AND email_id IS NULL`).bind(emailId, key).run();
			row = await env.db.prepare('SELECT * FROM raw_send_delivery WHERE idempotency_key = ?').bind(key).first();
		}
		return publicDelivery(row, true);
	}
	// 幂等键与 fingerprint 已经绑定后才允许落 R2，避免冲突请求制造
	// 无引用对象；同时原始字节必须在任何外发尝试之前持久化。
	let stored;
	try {
		stored = await storeRawEmail({
			bucket: env.r2,
			canonicalAccountEmail: sender.email,
			raw: body,
			receivedAt: new Date(),
		});
	} catch {
		try {
			await env.db.prepare(`UPDATE raw_send_delivery
				SET state = 'PREPARE_FAILED', update_time = CURRENT_TIMESTAMP
				WHERE idempotency_key = ? AND fingerprint = ? AND state = 'PREPARING'`)
				.bind(key, fingerprint).run();
		} catch {
			// 旧 PREPARING 记录仍可在租约窗口后被安全接管。
		}
		throw new RawSendError(
			'RAW_SEND_STORAGE_UNAVAILABLE',
			'raw MIME could not be persisted before delivery',
			{ status: 503, retryable: true },
		);
	}
	const sending = await env.db.prepare(`UPDATE raw_send_delivery
		SET state = 'SENDING', update_time = CURRENT_TIMESTAMP
		WHERE idempotency_key = ? AND fingerprint = ? AND state = 'PREPARING'`)
		.bind(key, fingerprint).run();
	if (changed(sending) !== 1) {
		throw new RawSendError('RAW_SEND_OUTCOME_UNKNOWN', 'delivery claim changed before send', { status: 409 });
	}

	let delivery;
	try {
		delivery = await send(env, { from: senderEmail, to: normalizedRecipients, rawMime: body });
	} catch {
		try {
			await env.db.prepare(`UPDATE raw_send_delivery SET state = 'UNKNOWN', update_time = CURRENT_TIMESTAMP
				WHERE idempotency_key = ? AND state = 'SENDING'`).bind(key).run();
		} catch {
			// 不允许清理失败覆盖原始的脱敏投递错误。
		}
		throw new RawSendError('RAW_SEND_DELIVERY_UNKNOWN', 'delivery outcome is unknown and will not be retried automatically', {
			status: 502,
			retryable: false,
		});
	}
	const results = Array.isArray(delivery?.results) ? delivery.results : [];
	const accepted = results.filter(item => item?.ok);
	const failedCount = Math.max(0, normalizedRecipients.length - accepted.length);
	if (accepted.length === 0) {
		await env.db.prepare(`UPDATE raw_send_delivery SET state = 'UNKNOWN', update_time = CURRENT_TIMESTAMP
			WHERE idempotency_key = ?`).bind(key).run();
		throw new RawSendError('RAW_SEND_DELIVERY_UNKNOWN', 'delivery outcome is unknown and will not be retried automatically', {
			status: 502,
			retryable: false,
		});
	}
	const state = failedCount === 0 ? 'SENT' : 'PARTIAL';
	const messageId = accepted.find(item => item.messageId)?.messageId || null;
	await env.db.prepare(`UPDATE raw_send_delivery
		SET state = ?, provider_message_id = ?, accepted_count = ?, failed_count = ?, update_time = CURRENT_TIMESTAMP
		WHERE idempotency_key = ? AND state = 'SENDING'`)
		.bind(state, messageId, accepted.length, failedCount, key).run();

	const emailId = await archiveSent({
		env, stored, parsed, sender, recipients: normalizedRecipients,
		archiveKey, messageId,
	});
	await env.db.prepare(`UPDATE raw_send_delivery SET email_id = ?, update_time = CURRENT_TIMESTAMP
		WHERE idempotency_key = ?`).bind(emailId, key).run();
	row = await env.db.prepare('SELECT * FROM raw_send_delivery WHERE idempotency_key = ?').bind(key).first();
	return publicDelivery(row, false);
}

export default {
	ensureRawSendSchema,
	normalizeEnvelopeRecipients,
	sendRawMime,
	verifyRawSendHmac,
};
