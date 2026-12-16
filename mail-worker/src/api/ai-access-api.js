/**
 * [INPUT]: 依赖 Hono、aiAccessService 的令牌管理与审计查询。
 * [OUTPUT]: 注册 /admin/ai-access 下的令牌创建、列表、修改可管理邮箱、撤销、删除、审计与可绑定邮箱查询端点。
 * [POS]: 管理员发放外部 AI 令牌的控制面。所有路由在 JWT 之后再次校验管理员身份；明文令牌只在创建响应出现一次。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import app from '../hono/hono';
import result from '../model/result';
import AiAccessError from '../error/ai-access-error';
import aiAccessService from '../service/ai-access-service';

const BASE = '/admin/ai-access';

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
		return c.json({
			code: error.status,
			error: error.error,
			message: error.message,
		}, error.status);
	}
	console.error('[ai-access-api] unhandled error', {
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
	c.header('Cache-Control', 'no-store, private');
	c.header('Pragma', 'no-cache');
	c.header('X-Content-Type-Options', 'nosniff');
	await next();
});

function adminRoute(handler) {
	return async (c) => {
		try {
			aiAccessService.verifyAdmin(c);
			return await handler(c);
		} catch (error) {
			return errorResponse(c, error);
		}
	};
}

app.get(`${BASE}/tokens`, adminRoute(async (c) => {
	return c.json(result.ok(await aiAccessService.listTokens(c)));
}));

app.post(`${BASE}/tokens`, adminRoute(async (c) => {
	const user = aiAccessService.verifyAdmin(c);
	const body = await readJson(c);
	const created = await aiAccessService.createToken(c, {
		name: body.name,
		mailboxes: body.mailboxes,
		permissions: body.permissions,
		expiresAt: body.expiresAt,
		rateLimitPerMinute: body.rateLimitPerMinute,
		createdBy: user.userId,
	});
	return c.json(result.ok(created));
}));

app.post(`${BASE}/tokens/:id/revoke`, adminRoute(async (c) => {
	const tokenId = positiveInt(c.req.param('id'), 'id');
	return c.json(result.ok(await aiAccessService.revokeToken(c, tokenId)));
}));

app.put(`${BASE}/tokens/:id/mailboxes`, adminRoute(async (c) => {
	const tokenId = positiveInt(c.req.param('id'), 'id');
	const body = await readJson(c);
	const updated = await aiAccessService.updateTokenMailboxes(c, tokenId, body.mailboxes);
	return c.json(result.ok(updated));
}));

app.delete(`${BASE}/tokens/:id`, adminRoute(async (c) => {
	const tokenId = positiveInt(c.req.param('id'), 'id');
	return c.json(result.ok(await aiAccessService.deleteToken(c, tokenId)));
}));

app.get(`${BASE}/tokens/:id/audit`, adminRoute(async (c) => {
	const tokenId = positiveInt(c.req.param('id'), 'id');
	const record = await aiAccessService.getToken(c, tokenId);
	if (!record) {
		throw new AiAccessError('token_not_found', 'Token not found', 404);
	}
	const data = await aiAccessService.listAudit(c, {
		tokenId,
		limit: c.req.query('limit'),
		cursor: c.req.query('cursor'),
	});
	return c.json(result.ok(data));
}));

app.get(`${BASE}/mailboxes`, adminRoute(async (c) => {
	const data = await aiAccessService.listAdminMailboxes(c, {
		q: c.req.query('q'),
		limit: c.req.query('limit'),
	});
	return c.json(result.ok(data));
}));
