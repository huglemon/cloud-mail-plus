import {
	createHash,
	createHmac,
	timingSafeEqual as nodeTimingSafeEqual,
} from 'node:crypto';

export const DEFAULT_HMAC_WINDOW_MS = 5 * 60 * 1_000;

export class HmacVerificationError extends Error {
	constructor(code, message, statusCode = 401) {
		super(message);
		this.name = 'HmacVerificationError';
		this.code = code;
		this.statusCode = statusCode;
	}
}

export function sha256Body(body) {
	return createHash('sha256').update(toBodyBuffer(body)).digest('hex');
}

export function buildCanonicalRequest({ method, path, timestamp, nonce, bodyHash, metadataHash }) {
	const values = { method, path, timestamp, nonce, bodyHash };
	for (const [name, value] of Object.entries(values)) {
		if (typeof value !== 'string' || value.length === 0 || value.includes('\n')) {
			throw new TypeError(`${name} must be a non-empty single-line string`);
		}
	}
	if (!/^[a-f0-9]{64}$/i.test(bodyHash)) {
		throw new TypeError('bodyHash must be a SHA-256 hex digest');
	}
	if (metadataHash !== undefined && !/^[a-f0-9]{64}$/i.test(metadataHash)) {
		throw new TypeError('metadataHash must be a SHA-256 hex digest');
	}

	return [
		method.toUpperCase(), path, timestamp, nonce, bodyHash.toLowerCase(),
		...(metadataHash === undefined ? [] : [metadataHash.toLowerCase()]),
	].join('\n');
}

export function createHmacSignature({
	secret, method, path, timestamp, nonce, body, bodyHash, metadataHash,
}) {
	assertSecret(secret);
	const digest = bodyHash ?? sha256Body(body);
	const canonicalRequest = buildCanonicalRequest({
		method, path, timestamp, nonce, bodyHash: digest, metadataHash,
	});
	return createHmac('sha256', secret).update(canonicalRequest).digest('hex');
}

/**
 * 校验成功后才占用 nonce。调用方应传入未经解析的原始请求正文，避免 JSON
 * 重新序列化导致签名正文与实际收到的字节不一致。
 */
export function verifyHmacRequest({
	secret,
	method,
	path,
	timestamp,
	nonce,
	body,
	bodyHash,
	signature,
	nonceStore,
	now = Date.now(),
	windowMs = DEFAULT_HMAC_WINDOW_MS,
	timingSafeEqual = nodeTimingSafeEqual,
}) {
	assertSecret(secret);
	if (!nonceStore || typeof nonceStore.claim !== 'function') {
		throw new TypeError('nonceStore with a synchronous claim method is required');
	}
	if (!Number.isFinite(now)) throw new TypeError('now must be a finite millisecond timestamp');
	if (!Number.isFinite(windowMs) || windowMs <= 0) throw new RangeError('windowMs must be greater than zero');

	const requestTime = parseTimestamp(timestamp);
	if (Math.abs(now - requestTime) > windowMs) {
		throw new HmacVerificationError('TIMESTAMP_OUT_OF_WINDOW', 'Request timestamp is outside the allowed window');
	}

	const computedBodyHash = sha256Body(body);
	if (!isHexDigest(bodyHash) || !constantTimeHexEqual(computedBodyHash, bodyHash, timingSafeEqual)) {
		throw new HmacVerificationError('BODY_HASH_MISMATCH', 'Request body hash is invalid');
	}

	const expectedSignature = createHmacSignature({
		secret,
		method,
		path,
		timestamp,
		nonce,
		bodyHash: computedBodyHash,
	});
	if (!isHexDigest(signature) || !constantTimeHexEqual(expectedSignature, signature, timingSafeEqual)) {
		throw new HmacVerificationError('INVALID_SIGNATURE', 'Request signature is invalid');
	}

	if (!nonceStore.claim(nonce, { now, ttlMs: windowMs })) {
		throw new HmacVerificationError('NONCE_REPLAY', 'Request nonce has already been used');
	}

	return { ok: true, bodyHash: computedBodyHash, timestampMs: requestTime };
}

function parseTimestamp(timestamp) {
	if (typeof timestamp !== 'string' || timestamp.length === 0 || timestamp.includes('\n')) {
		throw new HmacVerificationError('INVALID_TIMESTAMP', 'Request timestamp is invalid');
	}

	let parsed;
	if (/^\d+$/.test(timestamp)) {
		const numeric = Number(timestamp);
		parsed = numeric >= 1_000_000_000_000 ? numeric : numeric * 1_000;
	} else {
		parsed = Date.parse(timestamp);
	}
	if (!Number.isFinite(parsed)) {
		throw new HmacVerificationError('INVALID_TIMESTAMP', 'Request timestamp is invalid');
	}
	return parsed;
}

function constantTimeHexEqual(expected, actual, timingSafeEqual) {
	const expectedBuffer = Buffer.from(expected, 'hex');
	const actualBuffer = Buffer.from(actual, 'hex');
	if (expectedBuffer.length !== actualBuffer.length) return false;
	return timingSafeEqual(expectedBuffer, actualBuffer);
}

function isHexDigest(value) {
	return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

function assertSecret(secret) {
	if ((typeof secret !== 'string' && !Buffer.isBuffer(secret)) || secret.length === 0) {
		throw new TypeError('secret must be a non-empty string or Buffer');
	}
}

function toBodyBuffer(body) {
	if (Buffer.isBuffer(body)) return body;
	if (typeof body === 'string' || body instanceof Uint8Array) return Buffer.from(body);
	if (body instanceof ArrayBuffer) return Buffer.from(body);
	throw new TypeError('body must be a string, Buffer, Uint8Array or ArrayBuffer');
}

export default {
	DEFAULT_HMAC_WINDOW_MS,
	HmacVerificationError,
	buildCanonicalRequest,
	createHmacSignature,
	sha256Body,
	verifyHmacRequest,
};
