const STALWART_PROVISIONING_DDL = [
	`CREATE TABLE IF NOT EXISTS mail_domain (
		mail_domain_id INTEGER PRIMARY KEY AUTOINCREMENT,
		domain TEXT NOT NULL COLLATE NOCASE,
		stalwart_domain_id TEXT,
		desired_state TEXT NOT NULL DEFAULT 'UNMANAGED',
		actual_state TEXT NOT NULL DEFAULT 'UNMANAGED',
		last_error TEXT NOT NULL DEFAULT '',
		create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_domain_domain_nocase
		ON mail_domain(domain COLLATE NOCASE)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_domain_stalwart_id
		ON mail_domain(stalwart_domain_id)
		WHERE stalwart_domain_id IS NOT NULL`,
	`CREATE TABLE IF NOT EXISTS mail_principal_link (
		account_id INTEGER PRIMARY KEY,
		stalwart_principal_id TEXT,
		desired_state TEXT NOT NULL DEFAULT 'UNMANAGED',
		actual_state TEXT NOT NULL DEFAULT 'UNMANAGED',
		generation INTEGER NOT NULL DEFAULT 1
			CHECK (generation > 0),
		credential_version INTEGER NOT NULL DEFAULT 0
			CHECK (credential_version >= 0),
		rotation_lock_token TEXT,
		rotation_lease_until TEXT,
		last_error TEXT NOT NULL DEFAULT '',
		retry_at TEXT,
		create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_principal_stalwart_id
		ON mail_principal_link(stalwart_principal_id)
		WHERE stalwart_principal_id IS NOT NULL`,
	`CREATE INDEX IF NOT EXISTS idx_mail_principal_state_retry
		ON mail_principal_link(actual_state, retry_at)`,
	`CREATE TABLE IF NOT EXISTS provisioning_job (
		job_id TEXT PRIMARY KEY,
		account_id INTEGER NOT NULL,
		action TEXT NOT NULL,
		generation INTEGER NOT NULL CHECK (generation > 0),
		idempotency_key TEXT NOT NULL,
		status TEXT NOT NULL DEFAULT 'PENDING',
		attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
		next_attempt_at TEXT,
		last_error TEXT NOT NULL DEFAULT '',
		claim_token TEXT,
		lease_until TEXT,
		create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		completed_time TEXT
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_provisioning_job_idempotency
		ON provisioning_job(idempotency_key)`,
	`CREATE INDEX IF NOT EXISTS idx_provisioning_job_dispatch
		ON provisioning_job(status, next_attempt_at)`,
	`CREATE INDEX IF NOT EXISTS idx_provisioning_job_account_generation
		ON provisioning_job(account_id, generation, create_time)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_provisioning_job_one_active
		ON provisioning_job(account_id, generation)
		WHERE status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')`,
	`INSERT OR IGNORE INTO mail_principal_link (
		account_id,
		desired_state,
		actual_state,
		generation,
		credential_version
	)
	SELECT
		account_id,
		'UNMANAGED',
		'UNMANAGED',
		1,
		0
	FROM account
	WHERE is_del = 0`,
];

/**
 * 创建 Stalwart provisioning 的独立持久化结构。
 *
 * 所有语句都具备幂等性，并通过 D1 batch 原子执行。这里不捕获异常，
 * 以确保资源绑定、权限或 SQL 错误能阻止发布，而不是被误判为迁移成功。
 */
export async function migrateStalwartProvisioning(db) {
	const statements = STALWART_PROVISIONING_DDL.map((statement) => db.prepare(statement));
	await db.batch(statements);
	const { results = [] } = await db.prepare('PRAGMA table_info(provisioning_job)').all();
	const columns = new Set(results.map(({ name }) => name));
	if (!columns.has('claim_token')) {
		await db.prepare('ALTER TABLE provisioning_job ADD COLUMN claim_token TEXT').run();
	}
	if (!columns.has('lease_until')) {
		await db.prepare('ALTER TABLE provisioning_job ADD COLUMN lease_until TEXT').run();
	}
	const principalInfo = await db.prepare('PRAGMA table_info(mail_principal_link)').all();
	const principalColumns = new Set((principalInfo.results || []).map(({ name }) => name));
	if (!principalColumns.has('rotation_lock_token')) {
		await db.prepare('ALTER TABLE mail_principal_link ADD COLUMN rotation_lock_token TEXT').run();
	}
	if (!principalColumns.has('rotation_lease_until')) {
		await db.prepare('ALTER TABLE mail_principal_link ADD COLUMN rotation_lease_until TEXT').run();
	}
}

export { STALWART_PROVISIONING_DDL };

export default migrateStalwartProvisioning;
