import app from '../hono/hono';
import BizError from '../error/biz-error';
import result from '../model/result';
import { fetchProvisioningSnapshot } from '../service/provisioning-bridge-client';
import {
	applyProvisioningReconcile,
	planProvisioningReconcile,
} from '../service/provisioning-reconcile-service';
import { provisioningMessage } from '../service/provisioning-queue-service';
import { parseManagedMailDomains } from '../utils/mail-domain-utils.js';

export const MAX_RECONCILE_BATCH_SIZE = 25;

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
	) throw new BizError('Unauthorized', 403);
	return operator;
}

function normalizeBatchSize(value) {
	const batchSize = value === undefined ? 1 : Number(value);
	if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_RECONCILE_BATCH_SIZE) {
		throw new BizError(`batchSize must be between 1 and ${MAX_RECONCILE_BATCH_SIZE}`, 400);
	}
	return batchSize;
}

function validateApplyBody(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new BizError('JSON object body is required', 400);
	}
	const allowedKeys = new Set(['apply', 'batchSize', 'domain']);
	if (Object.keys(value).some((key) => !allowedKeys.has(key))) {
		throw new BizError('Unexpected reconcile request field', 400);
	}
	if (value.apply !== true) throw new BizError('apply must be true', 400);
	return {
		domain: value.domain,
		batchSize: normalizeBatchSize(value.batchSize),
	};
}

function audit(operator, domain, item = null) {
	const entry = {
		operator: Number(operator?.userId),
		domain,
	};
	if (item) {
		entry.accountId = item.accountId;
		entry.action = item.action;
		entry.jobId = item.jobId;
	}
	console.info('[provisioning-reconcile]', JSON.stringify(entry));
}

function withoutInternalJobFields(value) {
	return {
		...value,
		applied: value.applied.map(({ idempotencyKey: _idempotencyKey, ...item }) => item),
	};
}

export function createProvisioningReconcileHandlers({
	fetchSnapshot = fetchProvisioningSnapshot,
	plan = planProvisioningReconcile,
	apply = applyProvisioningReconcile,
	toQueueMessage = provisioningMessage,
} = {}) {
	return {
		async get(c) {
			noStore(c);
			const operator = requireAdmin(c);
			const configuredDomains = parseManagedMailDomains(c.env);
			const domain = String(c.req.query('domain') || configuredDomains[0] || '').trim().toLowerCase();
			if (configuredDomains.length && !configuredDomains.includes(domain)) throw new BizError('Only configured Stalwart domains can be reconciled', 400);
			const observedPrincipals = await fetchSnapshot(c.env, domain);
			const reconciliation = await plan(c.env.db, { domain, observedPrincipals });
			audit(operator, reconciliation.domain);
			return c.json(result.ok(reconciliation));
		},

		async post(c) {
			noStore(c);
			const operator = requireAdmin(c);
			let body;
			try {
				body = await c.req.json();
			} catch {
				throw new BizError('Valid JSON body is required', 400);
			}
			const { domain: requestedDomain, batchSize } = validateApplyBody(body);
			const configuredDomains = parseManagedMailDomains(c.env);
			const domain = String(requestedDomain || configuredDomains[0] || '').trim().toLowerCase();
			if (configuredDomains.length && !configuredDomains.includes(domain)) throw new BizError('Only configured Stalwart domains can be reconciled', 400);
			if (!c.env.PROVISIONING_QUEUE?.send) {
				throw new BizError('PROVISIONING_QUEUE is not configured', 503);
			}

			const observedPrincipals = await fetchSnapshot(c.env, domain);
			const reconciliation = await apply(c.env.db, {
				domain,
				observedPrincipals,
				batchSize,
			});
			const dispatchItems = [];
			for (const item of reconciliation.applied) {
				let status = 'QUEUED';
				try {
					await c.env.PROVISIONING_QUEUE.send(toQueueMessage(item));
				} catch {
					// requestProvisioning already persisted the PENDING outbox job. The
					// scheduled dispatcher will retry it; API apply must not roll it back.
					status = 'QUEUE_SEND_FAILED';
				}
				dispatchItems.push({
					accountId: item.accountId,
					action: item.action,
					jobId: item.jobId,
					status,
				});
				audit(operator, reconciliation.domain, item);
			}

			const dispatched = dispatchItems.filter((item) => item.status === 'QUEUED').length;
			return c.json(result.ok({
				...withoutInternalJobFields(reconciliation),
				queue: {
					attempted: dispatchItems.length,
					dispatched,
					failed: dispatchItems.length - dispatched,
					items: dispatchItems,
				},
			}));
		},
	};
}

const handlers = createProvisioningReconcileHandlers();
app.get('/admin/provisioning/reconcile', handlers.get);
app.post('/admin/provisioning/reconcile', handlers.post);

export default app;
