import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

const forwardDestination = sqliteTable('forward_destination', {
	forwardDestinationId: integer('forward_destination_id').primaryKey({ autoIncrement: true }),
	email: text('email').notNull().unique(),
	enabled: integer('enabled').notNull().default(1),
	createTime: text('create_time').notNull().default(sql`CURRENT_TIMESTAMP`),
	updateTime: text('update_time').notNull().default(sql`CURRENT_TIMESTAMP`)
});

export default forwardDestination;
