import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { SMTPServer } from 'smtp-server';
import { createHmacSignature, sha256Body } from '../security/hmac.js';
import { OperationLedger } from '../security/idempotency-store.js';

const SMTP_TEMPORARY_FAILURE = 451;
const SMTP_PERMANENT_FAILURE = 550;
const SMTP_BAD_SENDER = 553;

export class RawSendClient {
	constructor({ url, secret, timeoutMs = 15_000, fetchImpl = fetch }) {
		this.url = new URL(url);
		this.secret = secret;
		this.timeoutMs = timeoutMs;
		this.fetchImpl = fetchImpl;
	}

	async send({ envelopeFrom, recipient, rawMime, idempotencyKey }) {
		const normalizedEnvelopeFrom = normalizeAddress(envelopeFrom, 'sender', SMTP_BAD_SENDER);
		const normalizedRecipient = normalizeAddress(recipient, 'recipient', 553);
		const normalizedIdempotencyKey = normalizeIdempotencyKey(idempotencyKey);
		const body = Buffer.from(rawMime);
		const timestamp = String(Math.floor(Date.now() / 1_000));
		const nonce = randomUUID();
		const requestPath = `${this.url.pathname}${this.url.search}`;
		// The public Worker route is mounted below /api, but the Worker strips
		// that prefix before Hono verifies the canonical request path.
		const canonicalPath = requestPath.startsWith('/api/') ? requestPath.slice(4) : requestPath;
		const bodyHash = sha256Body(body);
		const metadataHash = sha256Body(Buffer.from([
			normalizedEnvelopeFrom,
			normalizedRecipient,
			normalizedIdempotencyKey,
		].join('\n'), 'utf8'));
		const headers = {
			'content-type': 'message/rfc822',
			'x-bridge-timestamp': timestamp,
			'x-bridge-nonce': nonce,
			'x-bridge-content-sha256': bodyHash,
			'x-bridge-signature': createHmacSignature({
				secret: this.secret, method: 'POST', path: canonicalPath, timestamp, nonce,
				bodyHash, metadataHash,
			}),
			'x-idempotency-key': normalizedIdempotencyKey,
			'x-envelope-from': normalizedEnvelopeFrom,
			'x-envelope-recipient': normalizedRecipient,
		};

		let response;
		try {
			response = await this.fetchImpl(this.url.toString(), {
				method: 'POST', headers, body, redirect: 'manual',
				signal: AbortSignal.timeout(this.timeoutMs),
			});
		} catch (cause) {
			throw rawSendError('RAW_SEND_AMBIGUOUS', SMTP_TEMPORARY_FAILURE, cause);
		}

		if (!response.ok) {
			const errorCode = await readWorkerErrorCode(response);
			const permanentConflict = response.status === 409
				&& errorCode === 'RAW_SEND_IDEMPOTENCY_CONFLICT';
			const ambiguous = !permanentConflict && (response.status >= 500
				|| [408, 409, 425, 429].includes(response.status));
			throw rawSendError(
				ambiguous ? 'RAW_SEND_AMBIGUOUS' : (errorCode || 'RAW_SEND_REJECTED'),
				ambiguous ? SMTP_TEMPORARY_FAILURE : SMTP_PERMANENT_FAILURE,
			);
		}

		try {
			const envelope = await response.json();
			const result = envelope?.data ?? envelope;
			if (!result || typeof result !== 'object') throw new TypeError('Invalid result');
			return {
				messageId: typeof result.messageId === 'string' ? result.messageId : null,
				duplicate: result.duplicate === true,
			};
		} catch (cause) {
			throw rawSendError('RAW_SEND_AMBIGUOUS', SMTP_TEMPORARY_FAILURE, cause);
		}
	}
}

async function readWorkerErrorCode(response) {
	try {
		const contentType = response.headers.get('content-type') || '';
		if (!contentType.toLowerCase().includes('application/json')) return null;
		const body = await response.json();
		return typeof body?.error === 'string' && /^[A-Z0-9_]{1,80}$/.test(body.error)
			? body.error
			: null;
	} catch {
		return null;
	}
}

export class OutboundSubmission {
	constructor({ rawSendClient, ledger = new OperationLedger(), allowedSenderDomains }) {
		if (!rawSendClient?.send) throw new TypeError('rawSendClient is required');
		this.rawSendClient = rawSendClient;
		this.ledger = ledger;
		this.allowedSenderDomains = new Set(
			(allowedSenderDomains || []).map((domain) => domain.trim().toLowerCase()).filter(Boolean),
		);
		if (this.allowedSenderDomains.size === 0) {
			throw new TypeError('At least one allowed sender domain is required');
		}
	}

	async submit({ authenticatedAs, envelopeFrom, recipients, rawMime }) {
		const sender = normalizeAddress(envelopeFrom, 'sender', SMTP_BAD_SENDER);
		const senderDomain = sender.slice(sender.lastIndexOf('@') + 1);
		if (!this.allowedSenderDomains.has(senderDomain)) {
			throw smtpError('Sender domain is not allowed', SMTP_BAD_SENDER, 'SENDER_DOMAIN_DENIED');
		}
		if (typeof authenticatedAs !== 'string' || !authenticatedAs) {
			throw smtpError('Relay authentication is required', 530, 'AUTH_REQUIRED');
		}
		const canonicalRecipients = [...new Set((recipients || []).map(
			(address) => normalizeAddress(address, 'recipient', 553),
		))].sort();
		if (canonicalRecipients.length === 0) {
			throw smtpError('At least one recipient is required', 554, 'RECIPIENT_REQUIRED');
		}
		const raw = Buffer.from(rawMime);
		const messageDigest = createHash('sha256').update(Buffer.concat([
			Buffer.from(`${sender}\n`, 'utf8'), raw,
		])).digest('hex');
		const outcomes = await Promise.allSettled(canonicalRecipients.map((recipient) => (
			this.#submitRecipient({ sender, recipient, raw, messageDigest })
		)));
		const failures = outcomes.filter(({ status }) => status === 'rejected');
		if (failures.length > 0) {
			const temporary = failures.find(({ reason }) => reason?.responseCode === SMTP_TEMPORARY_FAILURE);
			throw sanitizeSmtpError((temporary || failures[0]).reason);
		}
		const deliveries = outcomes.map(({ value }) => value);
		return {
			duplicate: deliveries.every(({ duplicate }) => duplicate),
			acceptedCount: deliveries.length,
			deliveries,
		};
	}

	async #submitRecipient({ sender, recipient, raw, messageDigest }) {
		const recipientDigest = createHash('sha256')
			.update(`${messageDigest}\0${recipient}`)
			.digest('hex');
		const idempotencyKey = `smtp:v1:${recipientDigest}`;
		const state = this.ledger.begin(idempotencyKey, recipientDigest);
		if (!state.fresh && state.status === 'DONE') {
			return { duplicate: true, recipient, ...state.result, idempotencyKey };
		}
		if (!state.fresh && state.status === 'PROCESSING') {
			throw smtpError('Message is already processing', SMTP_TEMPORARY_FAILURE, 'SEND_IN_PROGRESS');
		}
		try {
			const result = await this.rawSendClient.send({
				envelopeFrom: sender, recipient, rawMime: raw, idempotencyKey,
			});
			const stored = { messageId: result.messageId ?? null };
			this.ledger.markDone(idempotencyKey, stored);
			return {
				duplicate: state.status === 'UNCERTAIN' || result.duplicate === true,
				recipient, ...stored, idempotencyKey,
			};
		} catch (error) {
			if (error.code === 'RAW_SEND_AMBIGUOUS') {
				if (state.fresh) this.ledger.markUncertain(idempotencyKey);
				throw error;
			}
			if (state.fresh) this.ledger.releaseForRetry(idempotencyKey);
			throw error;
		}
	}
}

export function createOutboundServer({ config, submission, logger = false }) {
	if (!config?.outboundSmtpUsername || !config?.outboundSmtpPassword) {
		throw new TypeError('Outbound SMTP relay credentials are required');
	}
	if (!submission?.submit) throw new TypeError('Outbound submission service is required');

	return new SMTPServer({
		name: 'mail-bridge.internal',
		secure: false,
		allowInsecureAuth: true,
		authOptional: false,
		disabledCommands: ['STARTTLS'],
		size: config.outboundMaxBytes,
		logger,
		onAuth(auth, session, callback) {
			if (auth.method !== 'PLAIN' && auth.method !== 'LOGIN') {
				return callback(smtpError('Unsupported authentication method', 504, 'AUTH_METHOD_DENIED'));
			}
			if (!secretEquals(auth.username, config.outboundSmtpUsername)
				|| !secretEquals(auth.password, config.outboundSmtpPassword)) {
				return callback(smtpError('Invalid relay credentials', 535, 'AUTH_FAILED'));
			}
			session.authenticatedAs = config.outboundSmtpUsername;
			return callback(null, { user: config.outboundSmtpUsername });
		},
		onMailFrom(address, session, callback) {
			if (!session.authenticatedAs) return callback(smtpError('Authentication required', 530, 'AUTH_REQUIRED'));
			try {
				normalizeAddress(address.address, 'sender', SMTP_BAD_SENDER);
				callback();
			} catch (error) {
				callback(error);
			}
		},
		onRcptTo(_address, session, callback) {
			if (session.envelope.rcptTo.length >= config.outboundMaxRecipients) {
				return callback(smtpError('Too many recipients', 452, 'TOO_MANY_RECIPIENTS'));
			}
			return callback();
		},
		onData(stream, session, callback) {
			const chunks = [];
			let completed = false;
			const finish = (...args) => {
				if (completed) return;
				completed = true;
				callback(...args);
			};
			stream.on('data', (chunk) => {
				if (!stream.sizeExceeded) chunks.push(Buffer.from(chunk));
			});
			stream.on('error', () => finish(smtpError('Unable to read message', 451, 'MESSAGE_READ_FAILED')));
			stream.on('end', async () => {
				if (stream.sizeExceeded) {
					return finish(smtpError('Message exceeds size limit', 552, 'MESSAGE_TOO_LARGE'));
				}
				try {
					const result = await submission.submit({
						authenticatedAs: session.authenticatedAs,
						envelopeFrom: session.envelope.mailFrom.address,
						recipients: session.envelope.rcptTo.map(({ address }) => address),
						rawMime: Buffer.concat(chunks),
					});
					finish(null, result.duplicate ? 'Message already accepted' : 'Message accepted');
				} catch (error) {
					finish(sanitizeSmtpError(error));
				}
			});
		},
	});
}

function normalizeAddress(value, label, responseCode) {
	const address = typeof value === 'string' ? value.trim().toLowerCase() : '';
	if (!/^[^\s@<>]+@[^\s@<>]+$/.test(address)) {
		throw smtpError(`Invalid envelope ${label}`, responseCode, `INVALID_${label.toUpperCase()}`);
	}
	return address;
}

function normalizeIdempotencyKey(value) {
	const key = typeof value === 'string' ? value.trim() : '';
	if (!key || key.length > 200 || /[\r\n]/.test(key)) {
		throw smtpError('Invalid idempotency key', 550, 'INVALID_IDEMPOTENCY_KEY');
	}
	return key;
}

function secretEquals(actual, expected) {
	const left = Buffer.from(typeof actual === 'string' ? actual : '');
	const right = Buffer.from(typeof expected === 'string' ? expected : '');
	return left.length === right.length && timingSafeEqual(left, right);
}

function rawSendError(code, responseCode, cause) {
	const error = smtpError('Cloud Mail raw send did not complete', responseCode, code);
	if (cause) error.cause = cause;
	return error;
}

function smtpError(message, responseCode, code) {
	const error = new Error(message);
	error.responseCode = responseCode;
	error.code = code;
	return error;
}

function sanitizeSmtpError(error) {
	if (Number.isInteger(error?.responseCode)) return error;
	if (error?.code === 'RAW_SEND_AMBIGUOUS' || error?.code === 'SEND_IN_PROGRESS') {
		return smtpError('Outbound delivery is pending', SMTP_TEMPORARY_FAILURE, error.code);
	}
	return smtpError('Outbound delivery failed', SMTP_TEMPORARY_FAILURE, 'OUTBOUND_FAILED');
}

export default createOutboundServer;
