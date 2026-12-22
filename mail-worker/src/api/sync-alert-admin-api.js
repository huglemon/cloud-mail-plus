/**
 * [INPUT]: 依赖 Hono app、alert-service 异常查询与 inbound/sent 重放服务。
 * [OUTPUT]: 注册管理员同步异常查询与单条重放路由，并导出 handler 工厂供测试。
 * [POS]: 管理员同步运维 API 边界；仅 c.env.admin 可访问，重放一律走队列核验。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import app from '../hono/hono';
import BizError from '../error/biz-error';
import result from '../model/result';
import { querySyncAnomalies } from '../service/alert-service';
import { replayInboundSync } from '../service/inbound-sync-service';
import { replaySentSync } from '../service/sent-sync-outbox-service';

function noStore(c) {
	c.header('Cache-Control', 'no-store, private');
	c.header('Pragma', 'no-cache');
	c.header('Referrer-Policy', 'no-referrer');
}

function requireAdmin(c) {
	const operator = c.get('user');
	if (
		!operator
		|| String(operator.email || '').trim().toLowerCase()
			!== String(c.env.admin || '').trim().toLowerCase()
	) {
		throw new BizError('Unauthorized', 403);
	}
	return operator;
}

export function createSyncAlertAdminHandlers({
	query = querySyncAnomalies,
	replayInbound = replayInboundSync,
	replaySent = replaySentSync,
} = {}) {
	return {
		async list(c) {
			noStore(c);
			requireAdmin(c);
			const limit = Number(c.req.query('limit') || 50);
			const data = await query(c.env, { limit, includeDetails: true });
			return c.json(result.ok(data));
		},

		async replayInbound(c) {
			noStore(c);
			const operator = requireAdmin(c);
			const emailId = Number(c.req.param('emailId'));
			if (!Number.isInteger(emailId) || emailId < 1) {
				throw new BizError('Invalid emailId', 400);
			}
			const outcome = await replayInbound(c.env, emailId);
			if (!outcome.replayed) {
				throw new BizError(outcome.reason || 'Replay rejected', outcome.status || 409);
			}
			console.info('[sync-alert-replay]', JSON.stringify({
				operator: Number(operator.userId),
				type: 'inbound',
				emailId,
			}));
			return c.json(result.ok(outcome));
		},

		async replaySent(c) {
			noStore(c);
			const operator = requireAdmin(c);
			let body;
			try {
				body = await c.req.json();
			} catch {
				throw new BizError('Valid JSON body is required', 400);
			}
			const idempotencyKey = typeof body?.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
			if (!idempotencyKey || /[\r\n]/.test(idempotencyKey)) {
				throw new BizError('Valid idempotencyKey is required', 400);
			}
			const outcome = await replaySent(c.env, idempotencyKey);
			if (!outcome.replayed) {
				throw new BizError(outcome.reason || 'Replay rejected', outcome.status || 409);
			}
			console.info('[sync-alert-replay]', JSON.stringify({
				operator: Number(operator.userId),
				type: 'sent',
			}));
			return c.json(result.ok(outcome));
		},
	};
}

const handlers = createSyncAlertAdminHandlers();
app.get('/admin/sync-alerts', handlers.list);
app.post('/admin/sync-alerts/inbound/:emailId/replay', handlers.replayInbound);
app.post('/admin/sync-alerts/sent/replay', handlers.replaySent);

export default app;
