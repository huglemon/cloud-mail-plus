import {
	BridgeRequestError,
	PermanentBridgeError,
	RetryableBridgeError,
} from './bridge-client.js';

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_PRINCIPALS = 10_000;
const encoder = new TextEncoder();
const ENSURE_ACTIONS = new Set(['CREATE', 'RECONCILE']);
const LIFECYCLE_ACTIONS = new Set(['SUSPEND', 'RESUME', 'DELETE']);

function requireString(value, name) {
	if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is required`);
	const normalized = value.trim();
	if (normalized.includes(String.fromCharCode(10)) || normalized.includes(String.fromCharCode(13))) {
		throw new TypeError(`${name} must be a single-line string`);
	}
	return normalized;
}

function normalizeBaseUrl(value) {
	const url = new URL(requireString(value, 'baseUrl'));
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
		throw new TypeError('baseUrl must be an HTTP(S) URL without credentials, query, or fragment');
	}
	if (url.pathname !== '/' && url.pathname !== '') throw new TypeError('baseUrl must not contain a path');
	url.pathname = '';
	return url.toString().replace(/\/$/, '');
}

function normalizePositiveInteger(value, name) {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1) throw new TypeError(`${name} must be a positive integer`);
	return parsed;
}

function normalizeAction(value) {
	const action = String(value || '').toUpperCase();
	if (!ENSURE_ACTIONS.has(action) && !LIFECYCLE_ACTIONS.has(action)) {
		throw new TypeError(`Unsupported provisioning action: ${value}`);
	}
	return action;
}

function normalizeTimeout(value) {
	const timeout = Number(value);
	if (!Number.isFinite(timeout) || timeout <= 0) throw new TypeError('timeoutMs must be greater than zero');
	return timeout;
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
	return bytesToHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(canonical))));
}

function safeToken(value) {
	return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : null;
}

function safePrincipalId(value) {
	if (typeof value !== 'string' || !value || value.length > 256) return null;
	if (value.includes(String.fromCharCode(10)) || value.includes(String.fromCharCode(13))) return null;
	return value;
}

function normalizeSnapshotDomain(value) {
	const domain = requireString(value, 'domain').toLowerCase().replace(/\.$/, '');
	const labels = domain.split('.');
	if (
		domain.length > 253
		|| labels.length < 2
		|| labels.some(label => (
			label.length > 63
			|| !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
		))
	) {
		throw new TypeError('domain must be a valid ASCII mail domain');
	}
	return domain;
}

function normalizeSnapshotEmail(value, domain) {
	const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
	if (
		!email || email.length > 320 || /[\r\n]/.test(email)
		|| !/^[^\s@<>]+@[^\s@<>]+$/.test(email)
		|| email.slice(email.lastIndexOf('@') + 1) !== domain
	) {
		throw new RetryableBridgeError('BRIDGE_INVALID_RESPONSE');
	}
	return email;
}

async function readBoundedJson(response, maxBytes = MAX_SNAPSHOT_BYTES) {
	const declaredLength = Number(response.headers.get('content-length'));
	if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
		throw new RetryableBridgeError('BRIDGE_RESPONSE_TOO_LARGE');
	}
	if (!response.body?.getReader) throw new RetryableBridgeError('BRIDGE_INVALID_RESPONSE');

	const reader = response.body.getReader();
	const chunks = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maxBytes) {
				await reader.cancel();
				throw new RetryableBridgeError('BRIDGE_RESPONSE_TOO_LARGE');
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
	} catch (error) {
		if (error instanceof BridgeRequestError) throw error;
		throw new RetryableBridgeError('BRIDGE_INVALID_RESPONSE');
	}
}

function validatePrincipalSnapshot(value, domain) {
	if (
		!value || typeof value !== 'object' || Array.isArray(value)
		|| Object.keys(value).length !== 1 || !Array.isArray(value.principals)
		|| value.principals.length > MAX_SNAPSHOT_PRINCIPALS
	) {
		throw new RetryableBridgeError('BRIDGE_INVALID_RESPONSE');
	}
	const seenPrincipalIds = new Set();
	return value.principals.map((principal) => {
		if (
			!principal || typeof principal !== 'object' || Array.isArray(principal)
			|| Object.keys(principal).sort().join(',') !== 'email,principalId'
		) {
			throw new RetryableBridgeError('BRIDGE_INVALID_RESPONSE');
		}
		const principalId = safePrincipalId(principal.principalId);
		if (!principalId || seenPrincipalIds.has(principalId)) {
			throw new RetryableBridgeError('BRIDGE_INVALID_RESPONSE');
		}
		seenPrincipalIds.add(principalId);
		return {
			principalId,
			email: normalizeSnapshotEmail(principal.email, domain),
		};
	});
}

function requestFor(input) {
	const action = normalizeAction(input?.action);
	const generation = normalizePositiveInteger(input?.generation, 'generation');
	const idempotencyKey = requireString(input?.idempotencyKey, 'idempotencyKey');
	if (ENSURE_ACTIONS.has(action)) {
		const email = requireString(input?.email, 'email').toLowerCase();
		return {
			action,
			method: 'POST',
			path: '/v1/principals/ensure',
			body: { email, generation, idempotencyKey },
		};
	}

	const principalId = requireString(input?.principalId, 'principalId');
	const encodedId = encodeURIComponent(principalId);
	const suffix = action === 'DELETE' ? '' : `/${action.toLowerCase()}`;
	return {
		action,
		method: action === 'DELETE' ? 'DELETE' : 'POST',
		path: `/v1/principals/${encodedId}${suffix}`,
		body: { generation, idempotencyKey },
	};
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

function validateSuccess(value, action) {
	if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.duplicate !== 'boolean') {
		throw new RetryableBridgeError('BRIDGE_INVALID_RESPONSE');
	}
	const principalId = safePrincipalId(value.principalId);
	if (!principalId) throw new RetryableBridgeError('BRIDGE_INVALID_RESPONSE');
	const result = { duplicate: value.duplicate, principalId };
	if (ENSURE_ACTIONS.has(action)) {
		// Task 6 deliberately discards the generated password. Task 7 will issue a
		// fresh credential through the rotate endpoint and provide one-time UX.
		result.credentialState = 'UNKNOWN';
	}
	return result;
}

function validateRotationSuccess(value, expectedPrincipalId) {
	if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.duplicate !== 'boolean') {
		throw new RetryableBridgeError('BRIDGE_INVALID_RESPONSE');
	}
	const principalId = safePrincipalId(value.principalId);
	if (!principalId || principalId !== expectedPrincipalId) {
		throw new RetryableBridgeError('BRIDGE_CREDENTIAL_UNKNOWN');
	}
	if (
		value.duplicate
		|| value.credentialState !== 'ISSUED'
		|| typeof value.password !== 'string'
		|| value.password.length < 20
		|| /[\r\n]/.test(value.password)
	) {
		// Bridge 重放和不确定结果都会脱敏，绝不能把它们伪装成轮换成功。
		throw new RetryableBridgeError('BRIDGE_CREDENTIAL_UNKNOWN');
	}
	return { duplicate: false, principalId, password: value.password };
}

export function createProvisioningBridgeClient({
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
		async listPrincipals({ domain } = {}) {
			const normalizedDomain = normalizeSnapshotDomain(domain);
			const method = 'GET';
			const path = `/v1/principals?domain=${encodeURIComponent(normalizedDomain)}`;
			const timestampValue = Number(now());
			if (!Number.isFinite(timestampValue)) throw new TypeError('now must return a finite timestamp');
			const timestamp = String(Math.floor(timestampValue / 1_000));
			const nonce = requireString(randomUUID(), 'nonce');
			const bodyHash = await sha256Hex(new Uint8Array());
			const canonical = [method, path, timestamp, nonce, bodyHash].join('\n');
			const signature = await hmacSha256Hex(secret, canonical);
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), requestTimeoutMs);

			try {
				const response = await fetchImpl(`${normalizedBaseUrl}${path}`, {
					method,
					redirect: 'manual',
					headers: {
						'x-bridge-timestamp': timestamp,
						'x-bridge-nonce': nonce,
						'x-bridge-content-sha256': bodyHash,
						'x-bridge-signature': signature,
					},
					signal: controller.signal,
				});
				if (!response.ok) {
					const metadata = await responseMetadata(response);
					const details = { status: response.status, requestId: metadata.requestId };
					const code = metadata.code || `BRIDGE_HTTP_${response.status}`;
					if (response.status === 408 || response.status === 429 || response.status >= 500) {
						throw new RetryableBridgeError(code, undefined, details);
					}
					throw new PermanentBridgeError(code, undefined, details);
				}
				return validatePrincipalSnapshot(await readBoundedJson(response), normalizedDomain);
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
		async execute(input) {
			const request = requestFor(input);
			const body = JSON.stringify(request.body);
			const bodyBytes = encoder.encode(body);
			const timestampValue = Number(now());
			if (!Number.isFinite(timestampValue)) throw new TypeError('now must return a finite timestamp');
			const timestamp = String(Math.floor(timestampValue / 1_000));
			const nonce = requireString(randomUUID(), 'nonce');
			const bodyHash = await sha256Hex(bodyBytes);
			const canonical = [request.method, request.path, timestamp, nonce, bodyHash].join('\n');
			const signature = await hmacSha256Hex(secret, canonical);
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), requestTimeoutMs);

			try {
				const response = await fetchImpl(`${normalizedBaseUrl}${request.path}`, {
					method: request.method,
					redirect: 'manual',
					headers: {
						'content-type': 'application/json',
						'x-bridge-timestamp': timestamp,
						'x-bridge-nonce': nonce,
						'x-bridge-content-sha256': bodyHash,
						'x-bridge-signature': signature,
					},
					body,
					signal: controller.signal,
				});

				if (!response.ok) {
					const metadata = await responseMetadata(response);
					const details = { status: response.status, requestId: metadata.requestId };
					const code = metadata.code || `BRIDGE_HTTP_${response.status}`;
					if (
						response.status === 408
						|| response.status === 429
						|| response.status >= 500
						|| (response.status === 409 && code === 'OPERATION_IN_PROGRESS')
					) {
						throw new RetryableBridgeError(code, undefined, details);
					}
					throw new PermanentBridgeError(code, undefined, details);
				}

				try {
					return validateSuccess(await response.json(), request.action);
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
		async rotatePassword(input) {
			const principalId = requireString(input?.principalId, 'principalId');
			const generation = normalizePositiveInteger(input?.generation, 'generation');
			const idempotencyKey = requireString(input?.idempotencyKey, 'idempotencyKey');
			const method = 'POST';
			const path = `/v1/principals/${encodeURIComponent(principalId)}/rotate-password`;
			const body = JSON.stringify({ generation, idempotencyKey });
			const bodyBytes = encoder.encode(body);
			const timestampValue = Number(now());
			if (!Number.isFinite(timestampValue)) throw new TypeError('now must return a finite timestamp');
			const timestamp = String(Math.floor(timestampValue / 1_000));
			const nonce = requireString(randomUUID(), 'nonce');
			const bodyHash = await sha256Hex(bodyBytes);
			const canonical = [method, path, timestamp, nonce, bodyHash].join('\n');
			const signature = await hmacSha256Hex(secret, canonical);
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), requestTimeoutMs);

			try {
				const response = await fetchImpl(`${normalizedBaseUrl}${path}`, {
					method,
					redirect: 'manual',
					headers: {
						'content-type': 'application/json',
						'x-bridge-timestamp': timestamp,
						'x-bridge-nonce': nonce,
						'x-bridge-content-sha256': bodyHash,
						'x-bridge-signature': signature,
					},
					body,
					signal: controller.signal,
				});
				if (!response.ok) {
					const metadata = await responseMetadata(response);
					const details = { status: response.status, requestId: metadata.requestId };
					const code = metadata.code || `BRIDGE_HTTP_${response.status}`;
					if (
						response.status === 408
						|| response.status === 429
						|| response.status >= 500
						|| (response.status === 409 && code === 'OPERATION_IN_PROGRESS')
					) {
						throw new RetryableBridgeError(code, undefined, details);
					}
					throw new PermanentBridgeError(code, undefined, details);
				}
				try {
					return validateRotationSuccess(await response.json(), principalId);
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

export async function deliverProvisioningToBridge(env, input) {
	const client = createProvisioningBridgeClient({
		baseUrl: env?.MAIL_BRIDGE_URL,
		hmacSecret: env?.MAIL_BRIDGE_HMAC_KEY,
		timeoutMs: env?.MAIL_BRIDGE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS,
	});
	if (LIFECYCLE_ACTIONS.has(input?.action) && !input?.principalId) {
		const resolved = await client.execute({
			action: 'RECONCILE',
			email: input.email,
			generation: input.generation,
			idempotencyKey: `${input.idempotencyKey}:resolve`,
		});
		return await client.execute({ ...input, principalId: resolved.principalId });
	}
	return await client.execute(input);
}

export async function rotateMailboxPassword(env, input) {
	const client = createProvisioningBridgeClient({
		baseUrl: env?.MAIL_BRIDGE_URL,
		hmacSecret: env?.MAIL_BRIDGE_HMAC_KEY,
		timeoutMs: env?.MAIL_BRIDGE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS,
	});
	return await client.rotatePassword(input);
}

export async function fetchProvisioningSnapshot(env, domain) {
	const client = createProvisioningBridgeClient({
		baseUrl: env?.MAIL_BRIDGE_URL,
		hmacSecret: env?.MAIL_BRIDGE_HMAC_KEY,
		timeoutMs: env?.MAIL_BRIDGE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS,
	});
	return await client.listPrincipals({ domain });
}

export { DEFAULT_TIMEOUT_MS, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_PRINCIPALS };

export default {
	createProvisioningBridgeClient,
	deliverProvisioningToBridge,
	fetchProvisioningSnapshot,
	rotateMailboxPassword,
};
