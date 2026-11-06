/**
 * [INPUT]: 依赖 Hono、aiAccessService 的 Bearer 认证/审计、aiMailboxService 的邮件读写、aiSendService 的草稿发送。
 * [OUTPUT]: 注册 /external/ai/v1 下的身份、邮件、附件、草稿与发送端点，并输出稳定 HTTP 状态与机器可读错误码。
 * [POS]: 外部 AI 的 HTTP 边界。自身不碰数据库细节；认证失败、越权、限流和发送结果全部经过审计。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import app from '../hono/hono';
import result from '../model/result';
import AiAccessError from '../error/ai-access-error';
import { aiAccessConst } from '../const/ai-access-const';
import aiAccessService from '../service/ai-access-service';
import aiMailboxService from '../service/ai-mailbox-service';
import aiSendService from '../service/ai-send-service';
import fileUtils from '../utils/file-utils';

const BASE = '/external/ai/v1';

const ACTIVE_CONTENT_TYPE = /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|application\/javascript|text\/javascript|application\/x-shockwave-flash|application\/xml|text\/xml)/i;

function safeContentType(value) {
	const type = String(value || 'application/octet-stream').trim();
	if (!/^[\w.+-]+\/[\w.+-]+$/.test(type)) return 'application/octet-stream';
	return ACTIVE_CONTENT_TYPE.test(type) ? 'application/octet-stream' : type;
}

async function readJson(c) {
	let body;
	try {
		body = await c.req.json();
	} catch {
		throw new AiAccessError('invalid_json', 'Request body must be valid JSON', 400);
	}
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		throw new AiAccessError('invalid_request', 'Request body must be a JSON object', 400);
	}
	return body;
}

function positiveInt(value, field) {
	const number = Number(value);
	if (!Number.isInteger(number) || number <= 0) {
		throw new AiAccessError('invalid_request', `${field} must be a positive integer`, 400);
	}
	return number;
}

function errorResponse(c, error) {
	if (error instanceof AiAccessError) {
		if (error.retryAfter) c.header('Retry-After', String(error.retryAfter));
		return c.json({
			code: error.status,
			error: error.error,
			message: error.message,
			...(error.details ? { details: error.details } : {}),
		}, error.status);
	}
	if (error?.name === 'BizError') {
		const status = Number.isInteger(error.code) && error.code >= 400 && error.code <= 599
			? error.code
			: 400;
		return c.json({
			code: status,
			error: 'mail_operation_failed',
			message: error.message,
		}, status);
	}
	console.error('[ai-mailbox-api] unhandled error', {
		name: error?.name || 'Error',
		code: error?.code || 'UNKNOWN',
	});
	return c.json({
		code: 500,
		error: 'internal_error',
		message: 'Internal server error',
	}, 500);
}

app.use(`${BASE}/*`, async (c, next) => {
	const requestId = crypto.randomUUID();
	c.set('aiRequestId', requestId);
	c.header('X-Request-Id', requestId);
	c.header('Cache-Control', 'no-store, private');
	c.header('Pragma', 'no-cache');
	c.header('X-Content-Type-Options', 'nosniff');
	await next();
});

async function authorized(c, { action, permission = null, touch = true }, handler) {
	let auth;
	try {
		auth = await aiAccessService.authenticate(c, { action, permission, touch });
	} catch (error) {
		return errorResponse(c, error);
	}

	const audit = {};
	const record = fields => Object.assign(audit, fields || {});

	try {
		const data = await handler(c, auth, record);
		await aiAccessService.audit(c, auth, {
			action,
			result: aiAccessConst.auditResult.OK,
			...audit,
		});
		return c.json(result.ok(data));
	} catch (error) {
		await aiAccessService.audit(c, auth, {
			action,
			result: aiAccessConst.auditResult.ERROR,
			errorCode: error instanceof AiAccessError ? error.error : 'mail_operation_failed',
			...audit,
		});
		return errorResponse(c, error);
	}
}

async function authorizedRaw(c, { action, permission = null }, handler) {
	let auth;
	try {
		auth = await aiAccessService.authenticate(c, { action, permission });
	} catch (error) {
		return errorResponse(c, error);
	}

	const audit = {};
	const record = fields => Object.assign(audit, fields || {});

	try {
		const response = await handler(c, auth, record);
		await aiAccessService.audit(c, auth, {
			action,
			result: aiAccessConst.auditResult.OK,
			...audit,
		});
		return response;
	} catch (error) {
		await aiAccessService.audit(c, auth, {
			action,
			result: aiAccessConst.auditResult.ERROR,
			errorCode: error instanceof AiAccessError ? error.error : 'mail_operation_failed',
			...audit,
		});
		return errorResponse(c, error);
	}
}

app.get(`${BASE}/identity`, (c) => authorized(c, {
	action: 'identity',
	touch: false,
}, async (c, auth) => ({
	token: {
		id: auth.tokenId,
		name: auth.name,
		prefix: auth.tokenPrefix,
	},
	mailboxes: auth.mailboxes.map(mailbox => ({
		accountId: mailbox.accountId,
		address: mailbox.email,
	})),
	permissions: auth.permissions,
	expiresAt: auth.tokenRow.expiresAt || null,
	rateLimit: {
		requestsPerMinute: auth.rate.limit,
		remaining: auth.rate.remaining,
	},
})));

app.get(`${BASE}/messages`, (c) => authorized(c, {
	action: 'messages.list',
	permission: aiAccessConst.permission.MAIL_READ,
}, async (c, auth, record) => {
	const data = await aiMailboxService.listMessages(c, auth, c.req.query());
	record({ accountId: data.accountId, mailbox: data.mailbox });
	return data;
}));

app.get(`${BASE}/messages/:emailId`, (c) => authorized(c, {
	action: 'messages.read',
	permission: aiAccessConst.permission.MAIL_READ,
}, async (c, auth, record) => {
	const emailId = positiveInt(c.req.param('emailId'), 'emailId');
	const data = await aiMailboxService.getMessage(c, auth, emailId);
	record({ accountId: data.accountId, mailbox: data.mailbox, emailId });
	return data;
}));

app.get(`${BASE}/messages/:emailId/attachments/:attachmentId`, (c) => authorizedRaw(c, {
	action: 'attachments.download',
	permission: aiAccessConst.permission.MAIL_READ,
}, async (c, auth, record) => {
	const emailId = positiveInt(c.req.param('emailId'), 'emailId');
	const attachmentId = positiveInt(c.req.param('attachmentId'), 'attachmentId');
	const data = await aiMailboxService.getAttachment(c, auth, emailId, attachmentId);
	record({ accountId: data.mailbox.accountId, mailbox: data.mailbox.email, emailId });

	const filename = data.attachment.filename || `attachment-${attachmentId}`;
	return new Response(data.bytes, {
		headers: {
			'Content-Type': safeContentType(data.attachment.mimeType),
			'Content-Disposition': fileUtils.contentDisposition('attachment', filename),
			'Content-Length': String(data.bytes.byteLength),
			'Cache-Control': 'no-store, private',
			'X-Content-Type-Options': 'nosniff',
			'Content-Security-Policy': "sandbox; default-src 'none'",
		},
	});
}));

app.post(`${BASE}/drafts`, (c) => authorized(c, {
	action: 'drafts.create',
	permission: aiAccessConst.permission.DRAFT_WRITE,
}, async (c, auth, record) => {
	const body = await readJson(c);
	const data = await aiMailboxService.createDraft(c, auth, body);
	record({ accountId: data.accountId, mailbox: data.mailbox, emailId: data.draftId });
	return data;
}));

app.get(`${BASE}/drafts/:draftId`, (c) => authorized(c, {
	action: 'drafts.read',
	permission: aiAccessConst.permission.DRAFT_WRITE,
}, async (c, auth, record) => {
	const draftId = positiveInt(c.req.param('draftId'), 'draftId');
	const data = await aiMailboxService.getDraft(c, auth, draftId);
	record({ accountId: data.accountId, mailbox: data.mailbox, emailId: draftId });
	return data;
}));

app.patch(`${BASE}/drafts/:draftId`, (c) => authorized(c, {
	action: 'drafts.update',
	permission: aiAccessConst.permission.DRAFT_WRITE,
}, async (c, auth, record) => {
	const draftId = positiveInt(c.req.param('draftId'), 'draftId');
	const body = await readJson(c);
	const data = await aiMailboxService.updateDraft(c, auth, draftId, body);
	record({ accountId: data.accountId, mailbox: data.mailbox, emailId: draftId });
	return data;
}));

app.post(`${BASE}/drafts/:draftId/send`, (c) => authorized(c, {
	action: 'drafts.send',
	permission: aiAccessConst.permission.MAIL_SEND,
}, async (c, auth, record) => {
	const draftId = positiveInt(c.req.param('draftId'), 'draftId');
	const idempotencyKey = c.req.header('Idempotency-Key');
	const data = await aiSendService.sendDraft(c, auth, draftId, { idempotencyKey });
	record({
		accountId: data.accountId,
		mailbox: data.mailbox,
		emailId: draftId,
		detail: { sentEmailId: data.emailId },
	});
	return data;
}));
