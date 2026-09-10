const WEBHOOK_ENV = 'WECOM_ALERT_WEBHOOK';
const ALERT_TTL_SECONDS = 3_600;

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

async function notify(env, key, title, lines) {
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
	if (env.kv) await env.kv.put(alertKey, '1', { expirationTtl: ALERT_TTL_SECONDS });
	return { sent: true, duplicate: false };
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
		'请检查原队列失败原因，并人工重新处理或恢复。',
	]);
	for (const message of messages) message.ack();
}

export async function monitorInboundSync(env) {
	const { results = [] } = await env.db.prepare(`
		SELECT e.email_id AS emailId, e.stalwart_sync_status AS status,
			stalwart_sync_error AS error, stalwart_sync_updated_at AS updatedAt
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
		ORDER BY e.email_id DESC LIMIT 20
	`).all();
	let sentResults = [];
	try {
		const sent = await env.db.prepare(`
			SELECT idempotency_key AS idempotencyKey, status, last_error AS error,
				attempts, update_time AS updatedAt
			FROM sent_sync_outbox
			WHERE status IN ('RETRYING', 'FAILED')
			ORDER BY update_time DESC LIMIT 20
		`).all();
		sentResults = sent.results || [];
	} catch {
		// The outbox table is created lazily; absence before the first send is normal.
	}
	if (!results.length && !sentResults.length) return { alerted: false, count: 0 };
	const incidentKey = [
		...results.map(row => `inbound:${row.emailId}:${row.status}`),
		...sentResults.map(row => `sent:${row.idempotencyKey}:${row.status}`),
	].join(',');
	await notify(env, `sync:${incidentKey}`, '邮件同步异常报警', [
		`收件同步异常：${results.length}`,
		...results.slice(0, 8).map(row => `收件邮件 ${row.emailId}：${row.status}，${row.error || '无错误码'}，更新时间 ${row.updatedAt || '-'}`),
		`发件同步异常：${sentResults.length}`,
		...sentResults.slice(0, 8).map(row => `发件同步 ${row.idempotencyKey}：${row.status}，${row.error || '无错误码'}，尝试 ${row.attempts}`),
	]);
	return { alerted: true, count: results.length + sentResults.length };
}

export { notify, webhookUrl };
