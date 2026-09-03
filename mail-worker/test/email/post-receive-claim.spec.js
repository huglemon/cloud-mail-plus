import { beforeEach, describe, expect, it } from 'vitest';

import emailService from '../../src/service/email-service.js';
import { createD1Adapter, createTestDb } from '../helpers/test-db.js';

let testDb;
let context;

beforeEach(() => {
	testDb = createTestDb();
	context = { env: { db: createD1Adapter(testDb.sqlite) } };
	testDb.sqlite.prepare(`
		INSERT INTO email (
			email_id, account_id, user_id, to_email, to_name,
			post_receive_state, post_receive_updated_at
		) VALUES (1, 1, 1, 'owner@charcoalgo.com', '', 'PENDING', CURRENT_TIMESTAMP)
	`).run();
});

describe('post-receive side-effect claim', () => {
	it('allows only one concurrent handler to claim the same email', async () => {
		const claims = await Promise.all([
			emailService.claimPostReceive(context, 1),
			emailService.claimPostReceive(context, 1),
		]);

		expect(claims.filter(Boolean)).toHaveLength(1);
		expect(testDb.sqlite.prepare('SELECT post_receive_state FROM email WHERE email_id = 1').get())
			.toEqual({ post_receive_state: 'PROCESSING' });
	});

	it('releases a failed claim for retry and completes only a held claim', async () => {
		await emailService.claimPostReceive(context, 1);
		await emailService.releasePostReceive(context, 1);
		expect(testDb.sqlite.prepare('SELECT post_receive_state FROM email WHERE email_id = 1').get())
			.toEqual({ post_receive_state: 'PENDING' });

		await emailService.claimPostReceive(context, 1);
		await emailService.completePostReceive(context, 1);
		await emailService.releasePostReceive(context, 1);
		expect(testDb.sqlite.prepare('SELECT post_receive_state FROM email WHERE email_id = 1').get())
			.toEqual({ post_receive_state: 'COMPLETE' });
	});
});
