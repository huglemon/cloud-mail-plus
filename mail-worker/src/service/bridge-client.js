const INBOUND_PATH = '/v1/inbound';
// Inbound MIME delivery can include large attachments and a post-delivery IMAP
// placement check. Keep the Worker timeout aligned with the Bridge's 60s
// request timeout so a completed delivery is not mistaken for a failure.
const DEFAULT_TIMEOUT_MS = 60_000;
const encoder = new TextEncoder();

export class BridgeRequestError extends Error {
	constructor(name, code, message, { status = null, requestId = null, retryable = false } = {}) {
		super(message);
		this.name = name;
		this.code = code;
		this.status = status;
		this.requestId = requestId;
		this.retryable = retryable;
		this.permanent = !retryable;
	}
}

export class PermanentBridgeError extends BridgeRequestError {
	constructor(code, message = 'Bridge request was permanently rejected', details = {}) {
		super('PermanentBridgeError', code, message, { ...details, retryable: false });
	}
}

export class RetryableBridgeError extends BridgeRequestError {
	constructor(code, message = 'Bridge request failed and may be retried', details = {}) {
		super('RetryableBridgeError', code, message, { ...details, retryable: true });
	}
}

function requireString(value, name) {
	if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is required`);
	const normalized = value.trim();
	if (/[\r\n]/.test(normalized)) throw new TypeError(`${name} must be a single-line string`);
	return normalized;
}

function normalizeBaseUrl(value) {
	const url = new URL(requireString(value, 'baseUrl'));
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
		throw new TypeError('baseUrl must be an HTTP(S) URL without credentials, query, or fragment');
	}
	if (url.pathname !== '/' && url.pathname !== '') {
		throw new TypeError('baseUrl must not contain a path');
	}
	url.pathname = '';
	return url.toString().replace(/\/$/, '');
}

function normalizeTimeout(value) {
	const timeout = Number(value);
	if (!Number.isFinite(timeout) || timeout <= 0) throw new TypeError('timeoutMs must be greater than zero');
	return timeout;
}

function rawBytesView(rawMime) {
	if (rawMime instanceof ArrayBuffer) return new Uint8Array(rawMime);
	if (ArrayBuffer.isView(rawMime)) {
		return new Uint8Array(rawMime.buffer, rawMime.byteOffset, rawMime.byteLength);
	}
	throw new TypeError('rawMime must be an ArrayBuffer or an ArrayBuffer view');
}

function bytesToHex(bytes) {
	return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(bytes) {
	return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

async function hmacSha256Hex(secret, canonical) {
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(canonical));
	return bytesToHex(new Uint8Array(signature));
}

function canonicalRequest({ timestamp, nonce, bodyHash }) {
	return ['POST', INBOUND_PATH, timestamp, nonce, bodyHash.toLowerCase()].join('\n');
}

function safeToken(value) {
	return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : null;
}

async function responseMetadata(response) {
	try {
		const body = await response.json();
		return {
			code: safeToken(body?.error),
			requestId: safeToken(body?.requestId) || safeToken(response.headers.get('x-request-id')),
		};
	} catch {
		return { code: null, requestId: safeToken(response.headers.get('x-request-id')) };
	}
}

function validateSuccess(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.duplicate !== 'boolean') {
		throw new RetryableBridgeError('BRIDGE_INVALID_RESPONSE');
	}
	if (value.messageId !== null && value.messageId !== undefined && typeof value.messageId !== 'string') {
		throw new RetryableBridgeError('BRIDGE_INVALID_RESPONSE');
	}
	return {
		duplicate: value.duplicate,
		messageId: value.messageId ?? null,
		requestId: safeToken(value.requestId),
	};
}

export function createBridgeClient({
	baseUrl,
	hmacSecret,
	timeoutMs = DEFAULT_TIMEOUT_MS,
	fetchImpl = globalThis.fetch,
	now = Date.now,
	randomUUID = crypto.randomUUID.bind(crypto),
} = {}) {
	const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
	const secret = requireString(hmacSecret, 'hmacSecret');
	const requestTimeoutMs = normalizeTimeout(timeoutMs);
	if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
	if (typeof now !== 'function') throw new TypeError('now must be a function');
	if (typeof randomUUID !== 'function') throw new TypeError('randomUUID must be a function');

	return Object.freeze({
		async deliverInbound({ rawMime, recipient, envelopeFrom = '', idempotencyKey }) {
			const body = rawBytesView(rawMime);
			const normalizedRecipient = requireString(recipient, 'recipient').toLowerCase();
			const normalizedIdempotencyKey = requireString(idempotencyKey, 'idempotencyKey');
			if (typeof envelopeFrom !== 'string') throw new TypeError('envelopeFrom must be a string');
			const normalizedEnvelopeFrom = envelopeFrom.trim();
			if (/[\r\n]/.test(normalizedEnvelopeFrom)) {
				throw new TypeError('envelopeFrom must be a single-line string');
			}

			const timestamp = String(Math.floor(Number(now()) / 1_000));
			if (!/^\d+$/.test(timestamp)) throw new TypeError('now must return a finite timestamp');
			const nonce = requireString(randomUUID(), 'nonce');
			const bodyHash = await sha256Hex(body);
			const signature = await hmacSha256Hex(
				secret,
				canonicalRequest({ timestamp, nonce, bodyHash }),
			);
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), requestTimeoutMs);

			try {
				const response = await fetchImpl(`${normalizedBaseUrl}${INBOUND_PATH}`, {
					method: 'POST',
					redirect: 'manual',
					headers: {
						'content-type': 'message/rfc822',
						'x-bridge-timestamp': timestamp,
						'x-bridge-nonce': nonce,
						'x-bridge-content-sha256': bodyHash,
						'x-bridge-signature': signature,
						'x-idempotency-key': normalizedIdempotencyKey,
						'x-envelope-recipient': normalizedRecipient,
						'x-envelope-from': normalizedEnvelopeFrom,
					},
					body,
					signal: controller.signal,
				});

				if (!response.ok) {
					const metadata = await responseMetadata(response);
					const details = { status: response.status, requestId: metadata.requestId };
					const code = metadata.code || `BRIDGE_HTTP_${response.status}`;
					if (
						code === 'DELIVERY_IN_PROGRESS'
						|| code === 'DELIVERY_UNCERTAIN'
						|| response.status === 408
						|| response.status === 429
						|| response.status >= 500
					) {
						throw new RetryableBridgeError(code, undefined, details);
					}
					throw new PermanentBridgeError(code, undefined, details);
				}

				try {
					return validateSuccess(await response.json());
				} catch (error) {
					if (error instanceof BridgeRequestError) throw error;
					if (controller.signal.aborted || error?.name === 'AbortError') {
						throw new RetryableBridgeError('BRIDGE_TIMEOUT');
					}
					throw new RetryableBridgeError('BRIDGE_INVALID_RESPONSE');
				}
			} catch (error) {
				if (error instanceof BridgeRequestError) throw error;
				if (controller.signal.aborted || error?.name === 'AbortError') {
					throw new RetryableBridgeError('BRIDGE_TIMEOUT');
				}
				throw new RetryableBridgeError('BRIDGE_NETWORK_ERROR');
			} finally {
				clearTimeout(timer);
			}
		},
	});
}

export async function deliverInboundToBridge(env, input) {
	const client = createBridgeClient({
		baseUrl: env?.MAIL_BRIDGE_URL,
		hmacSecret: env?.MAIL_BRIDGE_HMAC_KEY,
		timeoutMs: env?.MAIL_BRIDGE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS,
	});
	return await client.deliverInbound(input);
}

export { DEFAULT_TIMEOUT_MS, INBOUND_PATH };

export default {
	createBridgeClient,
	deliverInboundToBridge,
};
