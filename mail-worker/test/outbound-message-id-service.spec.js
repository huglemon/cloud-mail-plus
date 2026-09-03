import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { emailConst } from '../src/const/entity-const';
import emailEventService from '../src/service/email-event-service';
import {
	findEmailIdByProviderMessageId,
	saveOutboundMessageIds,
} from '../src/service/outbound-message-id-service';
import { createD1Adapter, createTestDb } from './helpers/test-db';

describe('outbound provider Message-ID mapping', () => {
	let sqlite;
	let env;

	beforeEach(() => {
		({ sqlite } = createTestDb());
		env = { db: createD1Adapter(sqlite) };
	});

	afterEach(() => sqlite.close());

	it('maps every successful recipient ID to one email row', async () => {
		const info = sqlite.prepare(
			'INSERT INTO email (account_id, user_id, message_id, type, status) VALUES (1, 1, ?, ?, ?)',
		).run('Cf-First@charcoalgo.com', emailConst.type.SEND, emailConst.status.SENT);
		const emailId = Number(info.lastInsertRowid);

		await saveOutboundMessageIds(env, emailId, [
			{ ok: true, rcpt: 'first@example.net', messageId: '<Cf-First@charcoalgo.com>' },
			{ ok: true, rcpt: 'SECOND@EXAMPLE.NET', messageId: '<Cf-Second@charcoalgo.com>' },
			{ ok: false, rcpt: 'failed@example.net', messageId: '<never@charcoalgo.com>' },
		]);

		await expect(findEmailIdByProviderMessageId(
			env, '<cf-second@charcoalgo.com>', 'second@example.net',
		)).resolves.toBe(emailId);
		expect(sqlite.prepare('SELECT COUNT(*) AS count FROM outbound_message_id').get())
			.toEqual({ count: 2 });
	});

	it('applies the second recipient event to the shared row and keeps rank monotonic', async () => {
		const info = sqlite.prepare(
			'INSERT INTO email (account_id, user_id, message_id, type, status) VALUES (1, 1, ?, ?, ?)',
		).run('first-id', emailConst.type.SEND, emailConst.status.SENT);
		const emailId = Number(info.lastInsertRowid);
		await saveOutboundMessageIds(env, emailId, [
			{ ok: true, rcpt: 'first@example.net', messageId: 'first-id' },
			{ ok: true, rcpt: 'second@example.net', messageId: 'second-id' },
		]);

		const applied = await emailEventService.applyEvent(env, {
			type: 'cf.email.sending.message.delivered',
			payload: { messageId: '<second-id>', recipient: 'SECOND@example.net', terminal: true },
		});
		expect(applied).toBe(`applied:message.delivered:emailId=${emailId}`);
		expect(sqlite.prepare('SELECT status FROM email WHERE email_id = ?').get(emailId))
			.toEqual({ status: emailConst.status.DELIVERED });

		const ignored = await emailEventService.applyEvent(env, {
			type: 'cf.email.sending.message.deferred',
			payload: { messageId: 'second-id', recipient: 'second@example.net' },
		});
		expect(ignored).toContain('ignored:message.deferred');
		expect(sqlite.prepare('SELECT status FROM email WHERE email_id = ?').get(emailId))
			.toEqual({ status: emailConst.status.DELIVERED });
	});
});
