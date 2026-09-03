const TABLE_NAME = 'outbound_message_id';

function normalizeMessageId(value) {
	return String(value || '').trim().replace(/^<|>$/g, '');
}

function normalizeRecipient(value) {
	return String(value || '').trim().toLowerCase();
}

async function ensureSchema(env) {
	await env.db.prepare(`CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (
		provider_message_id TEXT NOT NULL,
		recipient TEXT NOT NULL COLLATE NOCASE,
		email_id INTEGER NOT NULL,
		create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		PRIMARY KEY (provider_message_id, recipient)
	)`).run();
	await env.db.prepare(
		`CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_email_id ON ${TABLE_NAME}(email_id)`,
	).run();
}

/** 保存 Cloudflare 为每个信封收件人返回的真实 Message-ID。 */
export async function saveOutboundMessageIds(env, emailId, results = []) {
	const mappings = results
		.filter(item => item?.ok && item?.messageId && item?.rcpt)
		.map(item => ({
			messageId: normalizeMessageId(item.messageId),
			recipient: normalizeRecipient(item.rcpt),
		}))
		.filter(item => item.messageId && item.recipient);

	if (mappings.length === 0) return 0;
	await ensureSchema(env);
	const statements = mappings.map(({ messageId, recipient }) => env.db.prepare(
		`INSERT OR IGNORE INTO ${TABLE_NAME}
			(provider_message_id, recipient, email_id) VALUES (?, ?, ?)`,
	).bind(messageId, recipient, emailId));
	await env.db.batch(statements);
	return mappings.length;
}

/** 精确匹配优先以利用主键索引；大小写不一致仅作历史兼容兜底。 */
export async function findEmailIdByProviderMessageId(env, rawMessageId, rawRecipient) {
	const messageId = normalizeMessageId(rawMessageId);
	const recipient = normalizeRecipient(rawRecipient);
	if (!messageId) return null;

	await ensureSchema(env);
	let row;
	if (recipient) {
		row = await env.db.prepare(
			`SELECT email_id FROM ${TABLE_NAME}
			 WHERE provider_message_id = ? AND recipient = ? LIMIT 1`,
		).bind(messageId, recipient).first();
		if (row) return row.email_id;
	}
	row = await env.db.prepare(
		`SELECT email_id FROM ${TABLE_NAME} WHERE provider_message_id = ? LIMIT 1`,
	).bind(messageId).first();
	if (row) return row.email_id;

	if (recipient) {
		row = await env.db.prepare(
			`SELECT email_id FROM ${TABLE_NAME}
			 WHERE lower(provider_message_id) = ? AND recipient = ? LIMIT 1`,
		).bind(messageId.toLowerCase(), recipient).first();
		if (row) return row.email_id;
	}
	row = await env.db.prepare(
		`SELECT email_id FROM ${TABLE_NAME}
		 WHERE lower(provider_message_id) = ? LIMIT 1`,
	).bind(messageId.toLowerCase()).first();
	return row?.email_id ?? null;
}

export { ensureSchema as ensureOutboundMessageIdSchema };
