import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const mailPrincipalLink = sqliteTable('mail_principal_link', {
	accountId: integer('account_id').primaryKey(),
	stalwartPrincipalId: text('stalwart_principal_id'),
	desiredState: text('desired_state').notNull().default('UNMANAGED'),
	actualState: text('actual_state').notNull().default('UNMANAGED'),
	generation: integer('generation').notNull().default(1),
	credentialVersion: integer('credential_version').notNull().default(0),
	rotationLockToken: text('rotation_lock_token'),
	rotationLeaseUntil: text('rotation_lease_until'),
	lastError: text('last_error').notNull().default(''),
	retryAt: text('retry_at'),
	createTime: text('create_time').notNull().default(sql`CURRENT_TIMESTAMP`),
	updateTime: text('update_time').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
	stalwartPrincipalIdx: uniqueIndex('idx_mail_principal_stalwart_id')
		.on(t.stalwartPrincipalId)
		.where(sql`${t.stalwartPrincipalId} IS NOT NULL`),
	stateRetryIdx: index('idx_mail_principal_state_retry').on(t.actualState, t.retryAt),
	generationPositive: check('chk_mail_principal_generation_positive', sql`${t.generation} > 0`),
	credentialVersionNonNegative: check(
		'chk_mail_principal_credential_version_non_negative',
		sql`${t.credentialVersion} >= 0`,
	),
}));

export default mailPrincipalLink;
