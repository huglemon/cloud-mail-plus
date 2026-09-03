import { beforeEach, describe, expect, it } from 'vitest';
import { emailConst } from '../../src/const/entity-const.js';
import emailService from '../../src/service/email-service.js';
import { createD1Adapter, createTestDb } from '../helpers/test-db.js';

let testDb;
let context;

beforeEach(() => {
	testDb = createTestDb();
	testDb.sqlite.exec(`
		CREATE TABLE account (account_id INTEGER PRIMARY KEY);
		INSERT INTO account (account_id) VALUES (1);
	`);
	context = { env: { db: createD1Adapter(testDb.sqlite) } };
});

function insertSaving(emailId, { rawKey = null, sourceKey = null, ingestState = 'LEGACY' } = {}) {
	testDb.sqlite.prepare(`
		INSERT INTO email (
			email_id, account_id, user_id, to_email, to_name, status,
			raw_key, source_key, ingest_state
		) VALUES (?, 1, 1, 'owner@charcoalgo.com', '', ?, ?, ?, ?)
	`).run(emailId, emailConst.status.SAVING, rawKey, sourceKey, ingestState);
}

describe('raw MIME completion guard', () => {
	it('does not complete a row until both raw_key and source_key exist', async () => {
		insertSaving(1, { rawKey: 'raw-mail/2026/09/one.eml' });
		insertSaving(2, {
			rawKey: 'raw-mail/2026/09/two.eml', sourceKey: 'source-2', ingestState: 'RAW_STORED',
		});

		await expect(emailService.completeReceive(context, emailConst.status.RECEIVE, 1))
			.resolves.toBeUndefined();
		await expect(emailService.completeReceive(context, emailConst.status.RECEIVE, 2))
			.resolves.toMatchObject({ emailId: 2, status: emailConst.status.RECEIVE });
	});

	it('bulk recovery leaves legacy SAVING rows without raw MIME untouched', async () => {
		insertSaving(1);
		insertSaving(2, {
			rawKey: 'raw-mail/2026/09/two.eml', sourceKey: 'source-2', ingestState: 'RAW_STORED',
		});
		insertSaving(3, {
			rawKey: 'raw-mail/2026/09/three.eml', sourceKey: 'source-3', ingestState: 'COMPLETE',
		});
		await emailService.completeReceiveAll(context);

		expect(testDb.sqlite.prepare('SELECT status FROM email WHERE email_id = 1').get().status)
			.toBe(emailConst.status.SAVING);
		expect(testDb.sqlite.prepare('SELECT status FROM email WHERE email_id = 2').get().status)
			.toBe(emailConst.status.SAVING);
		expect(testDb.sqlite.prepare('SELECT status FROM email WHERE email_id = 3').get().status)
			.toBe(emailConst.status.RECEIVE);
	});
});
