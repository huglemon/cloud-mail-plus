/**
 * [INPUT]: 依赖 Cloudflare D1、KV 与企微 Webhook 环境变量。
 * [OUTPUT]: 导出 alertDlqBatch、querySyncAnomalies、monitorInboundSync 与 notify。
 * [POS]: 邮件同步告警与 DLQ 终态收敛边界；管理后台异常查询共用此口径。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
const WEBHOOK_ENV = 'WECOM_ALERT_WEBHOOK';
const ALERT_TTL_SECONDS = 3_600;
const TERMINAL_ALERT_TTL_SECONDS = 21_600;
const DEFAULT_INBOUND_DLQ = 'cloud-mail-stalwart-inbound-dlq';
const DEFAULT_SENT_DLQ = 'cloud-mail-stalwart-sent-dlq';

function webhookUrl(env) {
	const value = String(env?.[WEBHOOK_ENV] || '').trim();
	if (!value) throw new Error('WECOM_ALERT_WEBHOOK is not configured');
	const url = new URL(value);
	if (url.protocol !== 'https:' || url.hostname !== 'qyapi.weixin.qq.com' || url.pathname !== '/cgi-bin/webhook/send') {
		throw new Error('WECOM_ALERT_WEBHOOK must be a WeCom webhook URL');
	}
	return url.toString();
}

function safeText(value, fallback = '-') {
	const text = String(value ?? '').replace(/[\r\n]/g, ' ').trim();
	return text.slice(0, 300) || fallback;
}

async function notify(env, key, title, lines, { ttlSeconds = ALERT_TTL_SECONDS } = {}) {
	const alertKey = `mail-alert:${safeText(key).slice(0, 200)}`;
	if (env.kv && await env.kv.get(alertKey)) return { sent: false, duplicate: true };
	const content = [`### ${safeText(title)}`, ...lines.map(line => `> ${safeText(line)}`)].join('\n');
	const response = await fetch(webhookUrl(env), {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ msgtype: 'markdown', markdown: { content } }),
	});
	if (!response.ok) throw new Error(`WeCom webhook HTTP ${response.status}`);
	const result = await response.json().catch(() => ({}));
	if (result.errcode && result.errcode !== 0) throw new Error(`WeCom webhook error ${result.errcode}`);
	if (env.kv) await env.kv.put(alertKey, '1', { expirationTtl: ttlSeconds });
	return { sent: true, duplicate: false };
}

async function markDlqTerminalStates(env, queue, messages) {
	if (!env?.db || !messages.length) return;
	const inboundDlq = env.INBOUND_SYNC_QUEUE_NAME
		? `${env.INBOUND_SYNC_QUEUE_NAME}-dlq`
		: DEFAULT_INBOUND_DLQ;
	const sentDlq = env.SENT_SYNC_QUEUE_NAME
		? `${env.SENT_SYNC_QUEUE_NAME}-dlq`
		: DEFAULT_SENT_DLQ;

	if (queue === inboundDlq) {
		for (const message of messages) {
			const sourceKey = typeof message?.body === 'object' ? String(message.body?.sourceKey || '').trim() : '';
			if (!sourceKey) continue;
			try {
				await env.db.prepare(`
					UPDATE email
					SET stalwart_sync_status = 'FAILED',
						stalwart_sync_error = CASE
							WHEN COALESCE(stalwart_sync_error, '') = '' THEN 'DLQ_EXHAUSTED'
							WHEN stalwart_sync_error LIKE '%:DLQ' THEN stalwart_sync_error
							ELSE stalwart_sync_error || ':DLQ'
						END,
						stalwart_sync_updated_at = CURRENT_TIMESTAMP
					WHERE source_key = ?
					  AND stalwart_sync_status IN ('PENDING', 'QUEUED', 'RETRYING')
				`).bind(sourceKey).run();
			} catch (error) {
				console.error(`[alerts] failed to mark inbound DLQ terminal state code=${error?.code || 'DB_ERROR'}`);
			}
		}
		return;
	}

	if (queue === sentDlq) {
		for (const message of messages) {
			const key = typeof message?.body === 'object' ? String(message.body?.idempotencyKey || '').trim() : '';
			if (!key) continue;
			try {
				await env.db.prepare(`
					UPDATE sent_sync_outbox
					SET status = 'FAILED',
						last_error = CASE
							WHEN COALESCE(last_error, '') = '' THEN 'DLQ_EXHAUSTED'
							WHEN last_error LIKE '%:DLQ' THEN last_error
							ELSE last_error || ':DLQ'
						END,
						lease_token = NULL,
						lease_until = NULL,
						update_time = CURRENT_TIMESTAMP
					WHERE idempotency_key = ?
					  AND status IN ('PENDING', 'QUEUED', 'RETRYING', 'PROCESSING')
				`).bind(key).run();
			} catch (error) {
				console.error(`[alerts] failed to mark sent DLQ terminal state code=${error?.code || 'DB_ERROR'}`);
			}
		}
	}
}

export async function alertDlqBatch(env, batch) {
	const queue = safeText(batch?.queue, 'unknown-queue');
	const messages = batch?.messages || [];
	const identifiers = messages.slice(0, 10).map(message => {
		const body = typeof message.body === 'object' ? message.body : {};
		return `${safeText(body.idempotencyKey || body.sourceKey || body.rawKey, 'unidentified message')}`;
	});
	await notify(env, `dlq:${queue}:${identifiers.join('|')}`, '邮件死信队列报警', [
		`队列：${queue}`,
		`数量：${messages.length}`,
		`标识：${identifiers.join(', ') || '无'}`,
		'相关记录已标记为终态 FAILED，请在管理后台「同步异常」核验后重放。',
	]);
	await markDlqTerminalStates(env, queue, messages);
	for (const message of messages) message.ack();
}

export async function querySyncAnomalies(env, { limit = 20, includeDetails = false } = {}) {
	const safeLimit = Number.isInteger(Number(limit)) && Number(limit) > 0
		? Math.min(100, Number(limit))
		: 20;
	const detailColumns = includeDetails
		? `, e.to_email AS toEmail, e.send_email AS sendEmail, e.subject AS subject,
			e.message_id AS messageId, e.ingest_state AS ingestState, e.is_del AS isDel,
			CASE WHEN e.raw_key IS NOT NULL AND e.raw_key <> '' AND e.source_key IS NOT NULL AND e.source_key <> ''
				AND e.ingest_state = 'COMPLETE' AND COALESCE(e.is_del, 0) = 0
				AND p.actual_state = 'ACTIVE' AND p.desired_state = 'ACTIVE'
				AND p.stalwart_principal_id IS NOT NULL
				THEN 1 ELSE 0 END AS canReplay`
		: '';
	const { results = [] } = await env.db.prepare(`
		SELECT e.email_id AS emailId, e.stalwart_sync_status AS status,
			e.stalwart_sync_error AS error, e.stalwart_sync_updated_at AS updatedAt${detailColumns}
		FROM email e
		LEFT JOIN mail_principal_link p ON p.account_id = e.account_id
		WHERE e.stalwart_sync_status = 'FAILED'
			OR (e.stalwart_sync_status = 'BLOCKED_PRINCIPAL'
				AND COALESCE(p.desired_state, '') <> 'UNMANAGED'
				AND e.stalwart_sync_updated_at >= datetime('now', '-2 hours'))
			OR (e.stalwart_sync_status = 'SKIPPED'
				AND e.stalwart_sync_error = 'UNMANAGED_DOMAIN'
				AND p.actual_state = 'ACTIVE' AND p.desired_state = 'ACTIVE'
				AND p.stalwart_principal_id IS NOT NULL)
			OR (e.stalwart_sync_status IN ('PENDING', 'RETRYING')
				AND e.stalwart_sync_updated_at <= datetime('now', '-10 minutes'))
		ORDER BY CASE WHEN e.stalwart_sync_status = 'FAILED' THEN 0 ELSE 1 END, e.email_id DESC
		LIMIT ${safeLimit}
	`).all();

	let sentResults = [];
	try {
		const sentDetailColumns = includeDetails ? ', account_email AS account' : '';
		const sent = await env.db.prepare(`
			SELECT idempotency_key AS idempotencyKey, status, last_error AS error,
				attempts, update_time AS updatedAt${sentDetailColumns}
			FROM sent_sync_outbox
			WHERE status IN ('RETRYING', 'FAILED')
			ORDER BY CASE WHEN status = 'FAILED' THEN 0 ELSE 1 END, update_time DESC
			LIMIT ${safeLimit}
		`).all();
		sentResults = sent.results || [];
	} catch {
		// The outbox table is created lazily; absence before the first send is normal.
	}

	const inbound = results.map(row => ({
		...row,
		severity: row.status === 'FAILED' ? 'terminal' : 'retrying',
		...(includeDetails ? { canReplay: Number(row.canReplay) === 1 } : {}),
	}));
	const sent = sentResults.map(row => ({
		...row,
		severity: row.status === 'FAILED' ? 'terminal' : 'retrying',
		...(includeDetails ? { canReplay: row.status === 'FAILED' || row.status === 'RETRYING' } : {}),
	}));
	const inboundFailed = inbound.filter(row => row.severity === 'terminal').length;
	const inboundRetrying = inbound.length - inboundFailed;
	const sentFailed = sent.filter(row => row.severity === 'terminal').length;
	const sentRetrying = sent.length - sentFailed;

	return {
		inbound,
		sent,
		summary: {
			inboundFailed,
			inboundRetrying,
			sentFailed,
			sentRetrying,
			total: inbound.length + sent.length,
		},
	};
}

export async function monitorInboundSync(env) {
	const { inbound, sent, summary } = await querySyncAnomalies(env, { limit: 20 });
	if (!summary.total) return { alerted: false, count: 0 };

	const incidentKey = [
		...inbound.map(row => `inbound:${row.emailId}:${row.status}`),
		...sent.map(row => `sent:${row.idempotencyKey}:${row.status}`),
	].join(',');
	const onlyTerminal = summary.inboundRetrying === 0 && summary.sentRetrying === 0;
	const ttlSeconds = onlyTerminal ? TERMINAL_ALERT_TTL_SECONDS : ALERT_TTL_SECONDS;

	const lines = [
		`终态失败（已停重试）：收件 ${summary.inboundFailed} / 发件 ${summary.sentFailed}`,
		`重试或阻塞中：收件 ${summary.inboundRetrying} / 发件 ${summary.sentRetrying}`,
		`收件同步异常：${inbound.length}`,
		...inbound.slice(0, 8).map(row => `收件邮件 ${row.emailId}：${row.status}，${row.error || '无错误码'}，更新时间 ${row.updatedAt || '-'}`),
		`发件同步异常：${sent.length}`,
		...sent.slice(0, 8).map(row => `发件同步 ${row.idempotencyKey}：${row.status}，${row.error || '无错误码'}，尝试 ${row.attempts}`),
		'处理方式：可在管理后台「同步异常」核验并一键重放。',
	];
	await notify(env, `sync:${incidentKey}`, '邮件同步异常报警', lines, { ttlSeconds });
	return { alerted: true, count: summary.total, onlyTerminal };
}

export { ALERT_TTL_SECONDS, TERMINAL_ALERT_TTL_SECONDS, notify, webhookUrl };
