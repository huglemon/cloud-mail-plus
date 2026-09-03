import { sql } from 'drizzle-orm';
import { sqliteTable, text, integer, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const mailDomain = sqliteTable('mail_domain', {
	mailDomainId: integer('mail_domain_id').primaryKey({ autoIncrement: true }),
	domain: text('domain').notNull(),
	stalwartDomainId: text('stalwart_domain_id'),
	desiredState: text('desired_state').notNull().default('UNMANAGED'),
	actualState: text('actual_state').notNull().default('UNMANAGED'),
	lastError: text('last_error').notNull().default(''),
	createTime: text('create_time').notNull().default(sql`CURRENT_TIMESTAMP`),
	updateTime: text('update_time').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
	domainIdx: uniqueIndex('idx_mail_domain_domain_nocase').on(sql`${t.domain} COLLATE NOCASE`),
	stalwartDomainIdx: uniqueIndex('idx_mail_domain_stalwart_id')
		.on(t.stalwartDomainId)
		.where(sql`${t.stalwartDomainId} IS NOT NULL`),
}));

export default mailDomain;
