import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const provisioningJob = sqliteTable('provisioning_job', {
	jobId: text('job_id').primaryKey(),
	accountId: integer('account_id').notNull(),
	action: text('action').notNull(),
	generation: integer('generation').notNull(),
	idempotencyKey: text('idempotency_key').notNull(),
	status: text('status').notNull().default('PENDING'),
	attempts: integer('attempts').notNull().default(0),
	nextAttemptAt: text('next_attempt_at'),
	lastError: text('last_error').notNull().default(''),
	claimToken: text('claim_token'),
	leaseUntil: text('lease_until'),
	createTime: text('create_time').notNull().default(sql`CURRENT_TIMESTAMP`),
	updateTime: text('update_time').notNull().default(sql`CURRENT_TIMESTAMP`),
	completedTime: text('completed_time'),
}, (t) => ({
	idempotencyIdx: uniqueIndex('idx_provisioning_job_idempotency').on(t.idempotencyKey),
	dispatchIdx: index('idx_provisioning_job_dispatch').on(t.status, t.nextAttemptAt),
	accountGenerationIdx: index('idx_provisioning_job_account_generation')
		.on(t.accountId, t.generation, t.createTime),
	oneActiveJobIdx: uniqueIndex('idx_provisioning_job_one_active')
		.on(t.accountId, t.generation)
		.where(sql`${t.status} IN ('PENDING', 'RUNNING', 'RETRY_WAIT')`),
	generationPositive: check('chk_provisioning_job_generation_positive', sql`${t.generation} > 0`),
	attemptsNonNegative: check('chk_provisioning_job_attempts_non_negative', sql`${t.attempts} >= 0`),
}));

export default provisioningJob;
