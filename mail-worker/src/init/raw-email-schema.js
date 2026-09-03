const RAW_EMAIL_COLUMNS = Object.freeze({
	raw_key: 'TEXT',
	source_key: 'TEXT',
	envelope_from: "TEXT NOT NULL DEFAULT ''",
	stalwart_sync_status: "TEXT NOT NULL DEFAULT 'NOT_QUEUED'",
	stalwart_sync_error: "TEXT NOT NULL DEFAULT ''",
	// SQLite/D1 不允许 ALTER TABLE 增加带 CURRENT_TIMESTAMP 的非常量默认值。
	stalwart_sync_updated_at: "TEXT NOT NULL DEFAULT '1970-01-01 00:00:00'",
	ingest_state: "TEXT NOT NULL DEFAULT 'LEGACY'",
	post_receive_state: "TEXT NOT NULL DEFAULT 'LEGACY'",
	post_receive_updated_at: "TEXT NOT NULL DEFAULT '1970-01-01 00:00:00'",
});

async function existingColumns(db, table) {
	const { results = [] } = await db.prepare(`PRAGMA table_info(${table})`).all();
	return new Set(results.map(({ name }) => name));
}

/** 增量增加原始 MIME 字段；仅忽略已存在的列，不吞掉其他 SQL 错误。 */
export async function migrateRawEmailSchema(db) {
	const columns = await existingColumns(db, 'email');
	const attachmentColumns = await existingColumns(db, 'attachments');
	const statements = [];
	for (const [name, definition] of Object.entries(RAW_EMAIL_COLUMNS)) {
		if (!columns.has(name)) {
			statements.push(db.prepare(`ALTER TABLE email ADD COLUMN ${name} ${definition}`));
		}
	}
	if (!attachmentColumns.has('mime_part_index')) {
		statements.push(db.prepare('ALTER TABLE attachments ADD COLUMN mime_part_index INTEGER'));
	}
	statements.push(
		db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_attachments_email_mime_part
			ON attachments(email_id, mime_part_index)
			WHERE mime_part_index IS NOT NULL`),
		db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_email_source_key
			ON email(source_key) WHERE source_key IS NOT NULL`),
		db.prepare('DROP INDEX IF EXISTS idx_email_stalwart_sync'),
		db.prepare(`CREATE INDEX IF NOT EXISTS idx_email_stalwart_sync
			ON email(stalwart_sync_status, stalwart_sync_updated_at, email_id)`),
	);
	await db.batch(statements);
}

export { RAW_EMAIL_COLUMNS };

export default migrateRawEmailSchema;
