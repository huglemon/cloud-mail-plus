import { createHash } from 'node:crypto';
import nodemailer from 'nodemailer';
import { describe, expect, it, vi } from 'vitest';
import {
	OutboundSubmission,
	RawSendClient,
	createOutboundServer,
} from '../src/smtp/outbound-server.js';
import { OperationLedger } from '../src/security/idempotency-store.js';
import { createHmacSignature, sha256Body } from '../src/security/hmac.js';

const RAW = Buffer.from([
	...Buffer.from('From: Owner <owner@charcoalgo.com>\r\nSubject: raw \r\n\r\n', 'utf8'),
	0x00, 0x80, 0xff, 0x0d, 0x0a,
]);

function submission(overrides = {}) {
	return new OutboundSubmission({
		rawSendClient: { send: vi.fn().mockResolvedValue({ messageId: 'cf-1' }) },
		ledger: new OperationLedger(),
		allowedSenderDomains: ['charcoalgo.com'],
		...overrides,
	});
}

describe('OutboundSubmission', () => {
	it('preserves MIME bytes and deduplicates a completed Stalwart retry', async () => {
		const rawSendClient = { send: vi.fn().mockResolvedValue({ messageId: 'cf-1' }) };
		const service = submission({ rawSendClient });
		const input = {
			authenticatedAs: 'stalwart-outbound',
			envelopeFrom: 'Owner@CharcoalGo.com',
			recipients: ['one@example.net', 'two@example.org'],
			rawMime: RAW,
		};

		const first = await service.submit(input);
		const second = await service.submit(input);

		expect(first).toMatchObject({ duplicate: false, acceptedCount: 2 });
		expect(second).toMatchObject({ duplicate: true, acceptedCount: 2 });
		expect(rawSendClient.send).toHaveBeenCalledTimes(2);
		expect(rawSendClient.send.mock.calls[0][0].rawMime).toEqual(RAW);
		expect(rawSendClient.send.mock.calls[1][0].rawMime).toEqual(RAW);
		expect(rawSendClient.send.mock.calls[0][0].idempotencyKey)
			.toMatch(/^smtp:v1:[a-f0-9]{64}$/);
		expect(rawSendClient.send.mock.calls[0][0].idempotencyKey)
			.not.toBe(rawSendClient.send.mock.calls[1][0].idempotencyKey);
	});

	it('reuses the same key after an ambiguous HTTP result so Worker can reconcile safely', async () => {
		const ambiguous = Object.assign(new Error('timeout'), { code: 'RAW_SEND_AMBIGUOUS' });
		const rawSendClient = {
			send: vi.fn()
				.mockRejectedValueOnce(ambiguous)
				.mockResolvedValueOnce({ duplicate: true, messageId: 'cf-2' }),
		};
		const service = submission({ rawSendClient });
		const input = {
			authenticatedAs: 'stalwart-outbound', envelopeFrom: 'owner@charcoalgo.com',
			recipients: ['one@example.net'], rawMime: RAW,
		};

		await expect(service.submit(input)).rejects.toMatchObject({ code: 'RAW_SEND_AMBIGUOUS' });
		await expect(service.submit(input)).resolves.toMatchObject({
			duplicate: true,
			deliveries: [{ duplicate: true, messageId: 'cf-2' }],
		});
		expect(rawSendClient.send).toHaveBeenCalledTimes(2);
		expect(rawSendClient.send.mock.calls[0][0].idempotencyKey)
			.toBe(rawSendClient.send.mock.calls[1][0].idempotencyKey);
	});

	it('retries only unfinished recipients and returns success after every recipient completes', async () => {
		const attempts = new Map();
		const rawSendClient = { send: vi.fn(async (request) => {
			const count = (attempts.get(request.recipient) || 0) + 1;
			attempts.set(request.recipient, count);
			if (request.recipient === 'two@example.org' && count === 1) {
				throw Object.assign(new Error('timeout'), {
					code: 'RAW_SEND_AMBIGUOUS', responseCode: 451,
				});
			}
			return { duplicate: count > 1, messageId: `cf-${request.recipient}` };
		}) };
		const service = submission({ rawSendClient });
		const input = {
			authenticatedAs: 'stalwart-outbound', envelopeFrom: 'owner@charcoalgo.com',
			recipients: ['one@example.net', 'two@example.org'], rawMime: RAW,
		};

		await expect(service.submit(input)).rejects.toMatchObject({ responseCode: 451 });
		await expect(service.submit(input)).resolves.toMatchObject({ acceptedCount: 2 });
		expect(rawSendClient.send.mock.calls.map(([request]) => request.recipient))
			.toEqual(['one@example.net', 'two@example.org', 'two@example.org']);
		expect(rawSendClient.send.mock.calls[1][0].idempotencyKey)
			.toBe(rawSendClient.send.mock.calls[2][0].idempotencyKey);
	});

	it('rejects disallowed or malformed envelope senders before calling Worker', async () => {
		const rawSendClient = { send: vi.fn() };
		const service = submission({ rawSendClient });
		for (const envelopeFrom of ['', 'owner@example.com', 'bad address']) {
			await expect(service.submit({
				authenticatedAs: 'stalwart-outbound', envelopeFrom,
				recipients: ['one@example.net'], rawMime: RAW,
			})).rejects.toMatchObject({ responseCode: 553 });
		}
		expect(rawSendClient.send).not.toHaveBeenCalled();
	});
});

describe('RawSendClient', () => {
	it('sends exact MIME bytes with epoch-second HMAC and the Worker envelope headers', async () => {
		const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({
			code: 200, message: 'success', data: { messageId: 'cf-3' },
		}), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		}));
		const secret = 'raw-send-secret-with-at-least-32-bytes';
		const client = new RawSendClient({
			url: 'https://mail.example.com/api/external/send-raw', secret, fetchImpl,
			timeoutMs: 5_000,
		});

		await client.send({
			authenticatedAs: 'stalwart-outbound', envelopeFrom: 'owner@charcoalgo.com',
			recipient: 'one@example.net', rawMime: RAW, idempotencyKey: 'smtp:v1:key',
		});

		const [url, request] = fetchImpl.mock.calls[0];
		expect(url).toBe('https://mail.example.com/api/external/send-raw');
		const body = Buffer.from(request.body);
		expect(body).toEqual(RAW);
		expect(request.headers['content-type']).toBe('message/rfc822');
		expect(request.headers['x-envelope-from']).toBe('owner@charcoalgo.com');
		expect(request.headers['x-envelope-recipient']).toBe('one@example.net');
		expect(request.headers['x-idempotency-key']).toBe('smtp:v1:key');
		expect(request.headers['x-bridge-timestamp']).toMatch(/^\d{10}$/);
		expect(request.redirect).toBe('manual');
		expect(request.headers.authorization).toBeUndefined();
		expect(request.headers['x-bridge-content-sha256']).toBe(sha256Body(body));
		const metadataHash = sha256Body(Buffer.from([
			'owner@charcoalgo.com', 'one@example.net', 'smtp:v1:key',
		].join('\n'), 'utf8'));
		expect(request.headers['x-bridge-signature']).toBe(createHmacSignature({
			secret, method: 'POST', path: '/external/send-raw',
			timestamp: request.headers['x-bridge-timestamp'],
			nonce: request.headers['x-bridge-nonce'], body, metadataHash,
		}));
	});

	it('maps an idempotency conflict to a permanent SMTP rejection', async () => {
		const client = new RawSendClient({
			url: 'https://mail.example.com/api/external/send-raw',
			secret: 'raw-send-secret-with-at-least-32-bytes',
			fetchImpl: vi.fn().mockResolvedValue(new Response(JSON.stringify({
				code: 409, error: 'RAW_SEND_IDEMPOTENCY_CONFLICT', message: 'conflict',
			}), { status: 409, headers: { 'content-type': 'application/json' } })),
		});

		await expect(client.send({
			envelopeFrom: 'owner@charcoalgo.com', recipient: 'one@example.net',
			rawMime: RAW, idempotencyKey: 'smtp:v1:conflict',
		})).rejects.toMatchObject({
			code: 'RAW_SEND_IDEMPOTENCY_CONFLICT', responseCode: 550,
		});
	});

	it('keeps an unknown 409 outcome retryable', async () => {
		const client = new RawSendClient({
			url: 'https://mail.example.com/api/external/send-raw',
			secret: 'raw-send-secret-with-at-least-32-bytes',
			fetchImpl: vi.fn().mockResolvedValue(new Response(JSON.stringify({
				code: 409, error: 'RAW_SEND_OUTCOME_UNKNOWN', message: 'unknown',
			}), { status: 409, headers: { 'content-type': 'application/json' } })),
		});

		await expect(client.send({
			envelopeFrom: 'owner@charcoalgo.com', recipient: 'one@example.net',
			rawMime: RAW, idempotencyKey: 'smtp:v1:unknown',
		})).rejects.toMatchObject({ code: 'RAW_SEND_AMBIGUOUS', responseCode: 451 });
	});
});

describe('internal SMTP listener', () => {
	it('passes the exact SMTP DATA bytes and all normalized recipients to submission', async () => {
		const submit = vi.fn().mockResolvedValue({ duplicate: false, acceptedCount: 2 });
		const server = createOutboundServer({
			config: {
				outboundSmtpUsername: 'stalwart-outbound', outboundSmtpPassword: 'relay-secret',
				outboundMaxBytes: 1_024, outboundMaxRecipients: 2,
			},
			submission: { submit },
		});
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		const transporter = nodemailer.createTransport({
			host: '127.0.0.1', port: server.server.address().port,
			secure: false, ignoreTLS: true,
			auth: { user: 'stalwart-outbound', pass: 'relay-secret' },
		});

		await transporter.sendMail({
			envelope: {
				from: 'Owner@CharcoalGo.com',
				to: ['Two@Example.org', 'one@example.net'],
			},
			raw: RAW,
		});

		expect(submit).toHaveBeenCalledOnce();
		expect(submit.mock.calls[0][0]).toMatchObject({
			authenticatedAs: 'stalwart-outbound',
			envelopeFrom: 'Owner@charcoalgo.com',
			recipients: ['Two@example.org', 'one@example.net'],
		});
		expect(submit.mock.calls[0][0].rawMime).toEqual(RAW);
		transporter.close();
		await new Promise((resolve) => server.close(resolve));
	});

	it('requires the private relay credential and enforces the configured size', async () => {
		const service = submission();
		const server = createOutboundServer({
			config: {
				outboundSmtpUsername: 'stalwart-outbound', outboundSmtpPassword: 'relay-secret',
				outboundMaxBytes: 32, outboundMaxRecipients: 2,
			},
			submission: service,
		});
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		const port = server.server.address().port;

		const unauthenticated = nodemailer.createTransport({
			host: '127.0.0.1', port, secure: false, ignoreTLS: true,
			connectionTimeout: 1_000, greetingTimeout: 1_000, socketTimeout: 1_000,
		});
		await expect(unauthenticated.sendMail({
			envelope: { from: 'owner@charcoalgo.com', to: ['one@example.net'] }, raw: RAW,
		})).rejects.toMatchObject({ responseCode: 530 });
		unauthenticated.close();

		const wrongCredential = nodemailer.createTransport({
			host: '127.0.0.1', port, secure: false, ignoreTLS: true,
			auth: { user: 'stalwart-outbound', pass: 'wrong-secret' },
		});
		await expect(wrongCredential.sendMail({
			envelope: { from: 'owner@charcoalgo.com', to: ['one@example.net'] }, raw: RAW,
		})).rejects.toMatchObject({ responseCode: 535 });
		wrongCredential.close();

		const authenticated = nodemailer.createTransport({
			host: '127.0.0.1', port, secure: false, ignoreTLS: true,
			auth: { user: 'stalwart-outbound', pass: 'relay-secret' },
			connectionTimeout: 1_000, greetingTimeout: 1_000, socketTimeout: 1_000,
		});
		await expect(authenticated.sendMail({
			envelope: { from: 'owner@charcoalgo.com', to: ['one@example.net'] }, raw: RAW,
		})).rejects.toMatchObject({ responseCode: 552 });
		authenticated.close();

		await new Promise((resolve) => server.close(resolve));
	});
});

describe('idempotency key', () => {
	it('is deterministic over exact MIME and canonical envelope', async () => {
		const rawSendClient = { send: vi.fn().mockResolvedValue({}) };
		const service = submission({ rawSendClient });
		await service.submit({ authenticatedAs: 'stalwart-outbound', envelopeFrom: 'OWNER@CHARCOALGO.COM', recipients: ['B@EXAMPLE.COM', 'a@example.com'], rawMime: RAW });
		const messageDigest = createHash('sha256').update(Buffer.concat([
			Buffer.from('owner@charcoalgo.com\n', 'utf8'), RAW,
		])).digest('hex');
		const expected = createHash('sha256').update(`${messageDigest}\0a@example.com`).digest('hex');
		expect(rawSendClient.send.mock.calls[0][0].idempotencyKey).toBe(`smtp:v1:${expected}`);
	});
});
