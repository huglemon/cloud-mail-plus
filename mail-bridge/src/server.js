/**
 * [INPUT]: 依赖 Fastify、HMAC 验证、操作账本和 Stalwart 客户端。
 * [OUTPUT]: 导出 Bridge 服务工厂、启动入口和认证头约定。
 * [POS]: Bridge HTTP 边界；验证请求并仅公开白名单内的服务端错误码。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import nodemailer from 'nodemailer';
import { loadConfig } from './config.js';
import { verifyHmacRequest } from './security/hmac.js';
import { IdempotencyStore, OperationLedger } from './security/idempotency-store.js';
import { FileOperationLedger } from './security/file-operation-ledger.js';
import { FileNonceStore } from './security/file-nonce-store.js';
import { operationFingerprint, runIdempotentOperation } from './security/idempotent-operation.js';
import { PrincipalClient, normalizeDomain } from './stalwart/principal-client.js';
import { InboundClient } from './stalwart/inbound-client.js';
import { SentClient } from './stalwart/sent-client.js';
import {
	OutboundSubmission, RawSendClient, createOutboundServer,
} from './smtp/outbound-server.js';

const AUTH_HEADERS = Object.freeze({
	timestamp: 'x-bridge-timestamp',
	nonce: 'x-bridge-nonce',
	bodyHash: 'x-bridge-content-sha256',
	signature: 'x-bridge-signature',
});

function requiredHeader(request, name) {
	const value = request.headers[name];
	if (typeof value !== 'string' || !value) {
		const error = new Error(`Missing required header: ${name}`);
		error.statusCode = 400;
		throw error;
	}
	return value;
}

function jsonBody(request) {
	try {
		return JSON.parse(request.body.toString('utf8'));
	} catch {
		const error = new Error('Request body must be valid JSON');
		error.statusCode = 400;
		throw error;
	}
}

function requestMetadata(request) {
	return {
		idempotencyKey: requiredHeader(request, 'x-idempotency-key'),
		account: request.headers['x-mail-account'],
		envelopeFrom: request.headers['x-envelope-from'] || '',
		recipient: request.headers['x-envelope-recipient'],
	};
}

function lifecycleInput(request) {
	const body = jsonBody(request);
	if (!body.idempotencyKey || !Number.isInteger(body.generation) || body.generation < 1) {
		const error = new Error('idempotencyKey and positive generation are required');
		error.statusCode = 400;
		throw error;
	}
	return body;
}

export function createServer({
	config,
	principalClient,
	inboundClient,
	sentClient,
	nonceStore,
	principalLedger = new OperationLedger(),
} = {}) {
	if (!config?.hmacSecret) throw new TypeError('Bridge config is required');
	const app = Fastify({
		logger: {
			level: process.env.LOG_LEVEL || 'info',
			redact: [
				'req.headers.authorization',
				'req.headers.x-bridge-signature',
				'req.headers.x-bridge-content-sha256',
				'req.headers.x-bridge-nonce',
				'req.headers.x-idempotency-key',
				'req.headers.x-mail-account',
				'req.headers.x-envelope-from',
				'req.headers.x-envelope-recipient',
			],
		},
		bodyLimit: 30 * 1024 * 1024,
		requestTimeout: config.requestTimeoutMs,
	});
	const replayStore = nonceStore ?? new IdempotencyStore();

	app.addContentTypeParser(
		['application/json', 'application/octet-stream', 'message/rfc822'],
		{ parseAs: 'buffer' },
		(_request, body, done) => done(null, body),
	);

	app.addHook('preHandler', async (request) => {
		if (!request.url.startsWith('/v1/')) return;
		verifyHmacRequest({
			secret: config.hmacSecret,
			method: request.method,
			path: request.raw.url,
			timestamp: requiredHeader(request, AUTH_HEADERS.timestamp),
			nonce: requiredHeader(request, AUTH_HEADERS.nonce),
			bodyHash: requiredHeader(request, AUTH_HEADERS.bodyHash),
			signature: requiredHeader(request, AUTH_HEADERS.signature),
			body: request.body ?? Buffer.alloc(0),
			nonceStore: replayStore,
		});
	});

	app.get('/health/live', async () => ({ status: 'ok' }));
	app.get('/health/ready', async (request, reply) => {
		const dependencies = [
			['stalwart-api', () => principalClient.ready?.()],
			['stalwart-smtp', () => inboundClient.ready?.()],
			['stalwart-imap', () => sentClient.ready?.()],
		];
		for (const [dependency, check] of dependencies) {
			try {
				await check();
			} catch (error) {
				request.log.warn({
					dependency,
					code: error?.code,
					statusCode: error?.statusCode,
				}, 'Bridge dependency is not ready');
				return reply.code(503).send({ status: 'not-ready' });
			}
		}
		return { status: 'ready' };
	});

	app.post('/v1/principals/ensure', async (request) => {
		const body = jsonBody(request);
		if (!body.idempotencyKey) {
			const error = new Error('idempotencyKey is required');
			error.statusCode = 400;
			throw error;
		}
		return runIdempotentOperation({
			ledger: principalLedger,
			key: body.idempotencyKey,
			fingerprint: operationFingerprint({ action: 'ensure', email: body.email }),
			operation: () => principalClient.ensure(body),
			reconcile: () => principalClient.ensure(body),
			redactResult: (result, reconciled) => ({
				...result,
				password: null,
				credentialState: result.password || reconciled ? 'UNKNOWN' : result.credentialState,
			}),
		});
	});
	app.get('/v1/principals', async (request, reply) => {
		reply.header('Cache-Control', 'no-store');
		let domain;
		try {
			if (typeof request.query?.domain !== 'string') throw new TypeError('domain is required');
			domain = normalizeDomain(request.query.domain);
		} catch {
			const error = new Error('domain must be a valid mail domain');
			error.code = 'INVALID_DOMAIN';
			error.statusCode = 400;
			throw error;
		}
		const snapshot = await principalClient.listDomainPrincipals(domain);
		return {
			principals: snapshot.map((principal) => ({
				principalId: principal.principalId,
				email: principal.email,
			})),
		};
	});
	app.post('/v1/principals/:id/rotate-password', async (request) => {
		const body = jsonBody(request);
		if (!body.idempotencyKey) {
			const error = new Error('idempotencyKey is required');
			error.statusCode = 400;
			throw error;
		}
		const principalId = request.params.id;
		return runIdempotentOperation({
			ledger: principalLedger,
			key: body.idempotencyKey,
			fingerprint: operationFingerprint({ action: 'rotate-password', principalId }),
			operation: () => principalClient.rotatePassword(principalId),
			redactResult: (result) => ({ ...result, password: null, credentialState: 'UNKNOWN' }),
			uncertainResult: { principalId, password: null, credentialState: 'UNKNOWN' },
		});
	});
	for (const action of ['suspend', 'resume', 'delete']) {
		const method = action === 'delete' ? 'delete' : 'post';
		app[method](`/v1/principals/:id${action === 'delete' ? '' : `/${action}`}`, async (request) => {
			const body = lifecycleInput(request);
			const principalId = request.params.id;
			const invoke = () => principalClient[action](principalId);
			return runIdempotentOperation({
				ledger: principalLedger,
				key: body.idempotencyKey,
				fingerprint: operationFingerprint({ action, principalId, generation: body.generation }),
				operation: invoke,
				reconcile: invoke,
			});
		});
	}

	app.post('/v1/inbound', async (request) => {
		const metadata = requestMetadata(request);
		if (!metadata.recipient) {
			const error = new Error('Missing required header: x-envelope-recipient');
			error.statusCode = 400;
			throw error;
		}
		return inboundClient.deliver({ ...metadata, rawMime: request.body });
	});
	app.post('/v1/sent-append', async (request) => {
		const metadata = requestMetadata(request);
		if (!metadata.account) {
			const error = new Error('Missing required header: x-mail-account');
			error.statusCode = 400;
			throw error;
		}
		return sentClient.append({ ...metadata, rawMime: request.body });
	});

	app.setErrorHandler((error, request, reply) => {
		request.log.warn({ err: { name: error.name, code: error.code } }, 'Bridge request rejected');
		const statusCode = Number(error.statusCode) || 500;
		const safeServerError = [
			'INBOUND_PLACEMENT_PENDING',
			'DELIVERY_UNCERTAIN',
			'DELIVERY_IN_PROGRESS',
		].includes(error.code);
		reply.code(statusCode).send({
			error: statusCode >= 500 && !safeServerError ? 'INTERNAL_ERROR' : (error.code || 'BAD_REQUEST'),
			requestId: request.id,
		});
	});

	return app;
}

export function createDefaultServer(env = process.env) {
	const config = loadConfig(env);
	const principalClient = new PrincipalClient({
		baseUrl: config.stalwartBaseUrl,
		token: config.stalwartApiToken,
		requestTimeoutMs: config.requestTimeoutMs,
	});
	const inboundClient = new InboundClient({
		transporter: nodemailer.createTransport({
			host: config.stalwartSmtpHost,
			port: config.stalwartSmtpPort,
			secure: false,
			ignoreTLS: true,
			connectionTimeout: config.requestTimeoutMs,
			socketTimeout: config.requestTimeoutMs,
		}),
		ledger: new FileOperationLedger({ path: `${config.bridgeStateDir}/inbound-ledger.json` }),
	});
	const sentClient = new SentClient({
		host: config.stalwartImapHost,
		port: config.stalwartImapPort,
		impersonator: config.stalwartImapUser,
		password: config.stalwartImapPassword,
		ledger: new FileOperationLedger({ path: `${config.bridgeStateDir}/sent-ledger.json` }),
	});
	inboundClient.reconcile = ({ recipient, idempotencyKey, rawMime }) => sentClient.ensureInInbox({
		account: recipient,
		idempotencyKey,
		rawMime,
	});
	inboundClient.postDeliver = ({ recipient, idempotencyKey, rawMime }) => sentClient.ensureInInbox({
		account: recipient,
		idempotencyKey,
		rawMime,
	});
	const principalLedger = new FileOperationLedger({
		path: `${config.bridgeStateDir}/principal-ledger.json`,
	});
	const nonceStore = new FileNonceStore({ path: `${config.bridgeStateDir}/nonce-store.json` });
	const outboundServer = createOutboundServer({
		config,
		submission: new OutboundSubmission({
			rawSendClient: new RawSendClient({
				url: config.cloudMailRawSendUrl,
				secret: config.hmacSecret,
				timeoutMs: config.requestTimeoutMs,
			}),
			ledger: new FileOperationLedger({ path: `${config.bridgeStateDir}/outbound-ledger.json` }),
			allowedSenderDomains: config.outboundAllowedSenderDomains,
		}),
	});
	return {
		app: createServer({
			config, principalClient, inboundClient, sentClient, principalLedger, nonceStore,
		}),
		config,
		outboundServer,
	};
}

export async function startServer(env = process.env) {
	const { app, config, outboundServer } = createDefaultServer(env);
	app.addHook('onClose', async () => closeSmtpServer(outboundServer));
	await listenSmtpServer(outboundServer, config.outboundSmtpPort, config.outboundSmtpHost);
	try {
		await app.listen({ host: config.host, port: config.port });
	} catch (error) {
		await closeSmtpServer(outboundServer);
		throw error;
	}
	return app;
}

function listenSmtpServer(server, port, host) {
	return new Promise((resolve, reject) => {
		const onError = (error) => reject(error);
		server.once('error', onError);
		server.listen(port, host, () => {
			server.off('error', onError);
			resolve();
		});
	});
}

function closeSmtpServer(server) {
	if (!server?.server?.listening) return Promise.resolve();
	return new Promise((resolve) => server.close(resolve));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	startServer().catch((error) => {
		console.error(`Mail Bridge failed to start: ${error.message}`);
		process.exitCode = 1;
	});
}

export { AUTH_HEADERS };
