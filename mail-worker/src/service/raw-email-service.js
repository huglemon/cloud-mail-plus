const RAW_EMAIL_CONTENT_TYPE = 'message/rfc822';

export class RawEmailStorageError extends Error {
	constructor(code, message) {
		super(message);
		this.name = 'RawEmailStorageError';
		this.code = code;
	}
}

function requireAccountEmail(value) {
	if (typeof value !== 'string' || value.length === 0) {
		throw new RawEmailStorageError(
			'RAW_EMAIL_INVALID_ACCOUNT',
			'canonicalAccountEmail must be a non-empty string',
		);
	}
	const normalized = value.trim().toLowerCase();
	if (!normalized) {
		throw new RawEmailStorageError(
			'RAW_EMAIL_INVALID_ACCOUNT',
			'canonicalAccountEmail must be a non-empty string',
		);
	}
	return normalized;
}

function rawBytesView(raw) {
	if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
	if (ArrayBuffer.isView(raw)) {
		return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
	}
	throw new RawEmailStorageError(
		'RAW_EMAIL_INVALID_BODY',
		'raw must be an ArrayBuffer or an ArrayBuffer view',
	);
}

function requireReceivedAt(value) {
	const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
	if (Number.isNaN(date.getTime())) {
		throw new RawEmailStorageError('RAW_EMAIL_INVALID_DATE', 'receivedAt must be a valid date');
	}
	return date;
}

function bytesToHex(bytes) {
	return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function digestSourceKey(canonicalAccountEmail, rawBytes) {
	const emailBytes = new TextEncoder().encode(canonicalAccountEmail);
	const input = new Uint8Array(emailBytes.byteLength + 1 + rawBytes.byteLength);
	input.set(emailBytes, 0);
	input[emailBytes.byteLength] = 0;
	input.set(rawBytes, emailBytes.byteLength + 1);
	const digest = await crypto.subtle.digest('SHA-256', input);
	return bytesToHex(new Uint8Array(digest));
}

async function digestRaw(rawBytes) {
	const digest = await crypto.subtle.digest('SHA-256', rawBytes);
	return bytesToHex(new Uint8Array(digest));
}

export async function readRawMimeBytes(stream) {
	if (!stream || typeof stream.getReader !== 'function') {
		throw new RawEmailStorageError('RAW_EMAIL_INVALID_STREAM', 'raw stream is required');
	}
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * 为一封原始邮件生成跨重试稳定的 R2 身份。
 * 日期路径使用 UTC，避免 Worker 所在时区改变对象位置。
 */
export async function buildRawEmailStorageIdentity({ canonicalAccountEmail, raw, receivedAt }) {
	const accountEmail = requireAccountEmail(canonicalAccountEmail);
	const rawBytes = rawBytesView(raw);
	const date = requireReceivedAt(receivedAt);
	const sourceKey = await digestSourceKey(accountEmail, rawBytes);
	const rawSha256 = await digestRaw(rawBytes);
	const year = String(date.getUTCFullYear()).padStart(4, '0');
	const month = String(date.getUTCMonth() + 1).padStart(2, '0');

	return {
		sourceKey,
		rawSha256,
		rawKey: `raw-mail/${year}/${month}/${sourceKey}.eml`,
	};
}

function requireBucket(bucket) {
	if (!bucket || typeof bucket.head !== 'function' || typeof bucket.put !== 'function') {
		throw new RawEmailStorageError(
			'RAW_EMAIL_INVALID_BUCKET',
			'R2 bucket must provide head() and put()',
		);
	}
}

/**
 * 将 MIME 正文逐字节写入 R2。同一 sourceKey 的并发覆盖也是安全的，
 * 因为 key、正文和 metadata 都由同一不可变输入确定。
 */
export async function storeRawEmail({ bucket, canonicalAccountEmail, raw, receivedAt }) {
	requireBucket(bucket);
	const rawBytes = rawBytesView(raw);
	const identity = await buildRawEmailStorageIdentity({
		canonicalAccountEmail,
		raw: rawBytes,
		receivedAt,
	});
	const existing = await bucket.head(identity.rawKey);

	if (existing) {
		if (
			existing.customMetadata?.sha256 !== identity.rawSha256
			|| (Number.isFinite(existing.size) && existing.size !== rawBytes.byteLength)
		) {
			throw new RawEmailStorageError(
				'RAW_EMAIL_DIGEST_MISMATCH',
				'RAW_EMAIL_DIGEST_MISMATCH: existing R2 object metadata does not match source_key',
			);
		}
		return { ...identity, created: false };
	}

	await bucket.put(identity.rawKey, rawBytes, {
		httpMetadata: { contentType: RAW_EMAIL_CONTENT_TYPE },
		customMetadata: { sha256: identity.rawSha256, sourceKey: identity.sourceKey },
	});

	return { ...identity, created: true };
}

export default {
	buildRawEmailStorageIdentity,
	readRawMimeBytes,
	storeRawEmail,
};
