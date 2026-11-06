import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createD1Adapter } from './helpers/test-db';
import { migrateAiAccessSchema } from '../src/init/ai-access-schema.js';
import aiAccessService from '../src/service/ai-access-service.js';
import aiMailboxService from '../src/service/ai-mailbox-service.js';
import aiSendService from '../src/service/ai-send-service.js';
import AiAccessError from '../src/error/ai-access-error.js';
import { sanitizeOutgoingHtml } from '../src/utils/ai-html-sanitizer.js';
import app from '../src/hono/hono.js';
import '../src/api/ai-mailbox-api.js';
import '../src/api/ai-access-api.js';

const ACCOUNT_SQL = `
	CREATE TABLE account (
		account_id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
		email TEXT NOT NULL,
		name TEXT NOT NULL DEFAULT '',
		status INTEGER NOT NULL DEFAULT 0,
		latest_email_time TEXT,
		create_time TEXT DEFAULT CURRENT_TIMESTAMP,
		user_id INTEGER NOT NULL,
		all_receive INTEGER NOT NULL DEFAULT 0,
		forward_email TEXT NOT NULL DEFAULT '',
		forward_enabled INTEGER NOT NULL DEFAULT 0,
		sort INTEGER NOT NULL DEFAULT 0,
		is_del INTEGER NOT NULL DEFAULT 0
	);
`;

const EMAIL_SQL = `
	CREATE TABLE email (
		email_id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
		send_email TEXT,
		name TEXT,
		account_id INTEGER NOT NULL,
		user_id INTEGER NOT NULL,
		subject TEXT,
		text TEXT,
		content TEXT,
		cc TEXT DEFAULT '[]',
		bcc TEXT DEFAULT '[]',
		recipient TEXT,
		to_email TEXT NOT NULL DEFAULT '',
		to_name TEXT NOT NULL DEFAULT '',
		in_reply_to TEXT DEFAULT '',
		relation TEXT DEFAULT '',
		message_id TEXT DEFAULT '',
		envelope_from TEXT NOT NULL DEFAULT '',
		type INTEGER NOT NULL DEFAULT 0,
		status INTEGER NOT NULL DEFAULT 0,
		resend_email_id TEXT,
		message TEXT,
		unread INTEGER NOT NULL DEFAULT 0,
		create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		ai_metadata TEXT NOT NULL DEFAULT '',
		raw_key TEXT,
		source_key TEXT,
		stalwart_sync_status TEXT NOT NULL DEFAULT 'NOT_QUEUED',
		stalwart_sync_error TEXT NOT NULL DEFAULT '',
		stalwart_sync_updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		ingest_state TEXT NOT NULL DEFAULT 'LEGACY',
		post_receive_state TEXT NOT NULL DEFAULT 'LEGACY',
		post_receive_updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		is_del INTEGER NOT NULL DEFAULT 0
	);
`;

const ATTACHMENT_SQL = `
	CREATE TABLE attachments (
		att_id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
		user_id INTEGER NOT NULL,
		email_id INTEGER NOT NULL,
		account_id INTEGER NOT NULL,
		key TEXT NOT NULL,
		filename TEXT,
		mime_type TEXT,
		size INTEGER,
		status TEXT NOT NULL DEFAULT '0',
		type INTEGER NOT NULL DEFAULT 0,
		disposition TEXT,
		related TEXT,
		content_id TEXT,
		mime_part_index INTEGER,
		encoding TEXT,
		create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
	);
`;

function serviceContext(env, { headers = {}, query = {}, params = {}, body } = {}) {
	const store = new Map();
	return {
		env,
		req: {
			header: name => headers[String(name).toLowerCase()],
			query: name => (name === undefined ? { ...query } : query[name]),
			param: name => params[name],
			json: async () => body,
			url: 'https://mail.example/api/external/ai/v1',
		},
		get: name => store.get(name),
		set: (name, value) => store.set(name, value),
		header: () => {},
		json: () => {},
	};
}

async function createFixture() {
	const sqlite = new Database(':memory:');
	sqlite.exec(ACCOUNT_SQL + EMAIL_SQL + ATTACHMENT_SQL);
	const db = createD1Adapter(sqlite);
	await migrateAiAccessSchema(db);

	sqlite.exec(`
		INSERT INTO account (account_id, user_id, email, name, is_del) VALUES
			(11, 7, 'dollar@charcoalgo.com', 'Dollar', 0),
			(12, 8, 'sales@charcoalgo.com', 'Sales', 0),
			(13, 9, 'desk@other.test', 'Desk', 0);

		INSERT INTO email (
			email_id, send_email, name, account_id, user_id, subject, text, content,
			recipient, to_email, to_name, message_id, relation, type, status, unread,
			create_time, is_del
		) VALUES
			(101, 'buyer@example.com', 'Buyer', 11, 7, 'Inquiry', 'Need a quote', '<p>Need a quote</p>',
				'[{"address":"dollar@charcoalgo.com","name":""}]', 'dollar@charcoalgo.com', '',
				'<m101@example.com>', '', 0, 0, 0, '2026-11-01 10:00:00', 0),
			(102, 'other@example.com', 'Other', 12, 8, 'Other mailbox', 'Not yours', '<p>Not yours</p>',
				'[{"address":"sales@charcoalgo.com","name":""}]', 'sales@charcoalgo.com', '',
				'<m102@example.com>', '', 0, 0, 0, '2026-11-02 10:00:00', 0),
			(103, 'dollar@charcoalgo.com', 'Dollar', 11, 7, 'Re: Inquiry', 'Here is the quote', '<p>Here is the quote</p>',
				'[{"address":"buyer@example.com","name":"Buyer"}]', 'buyer@example.com', '',
				'<m103@example.com>', '<m101@example.com>', 1, 2, 0, '2026-11-03 10:00:00', 0),
			(104, 'dollar@charcoalgo.com', 'Dollar', 11, 7, 'Saved draft', 'draft', '<p>draft</p>',
				'[{"address":"buyer@example.com","name":""}]', 'buyer@example.com', '',
				'', '', 1, 6, 0, '2026-11-04 10:00:00', 0),
			(105, 'buyer@example.com', 'Buyer', 11, 7, 'With attachment', 'see file', '<p>see file</p>',
				'[{"address":"dollar@charcoalgo.com","name":""}]', 'dollar@charcoalgo.com', '',
				'<m105@example.com>', '', 0, 0, 1, '2026-11-05 10:00:00', 0);

		INSERT INTO attachments (
			att_id, user_id, email_id, account_id, key, filename, mime_type, size, type
		) VALUES (501, 7, 105, 11, 'attachments/quote-hash.pdf', 'quote.pdf', 'application/pdf', 3, 0);
	`);

	const objects = new Map();
	const r2 = {
		put: vi.fn(async (key, content) => {
			objects.set(key, typeof content === 'string'
				? new TextEncoder().encode(content)
				: new Uint8Array(content));
		}),
		get: vi.fn(async key => {
			const bytes = objects.get(key) || new TextEncoder().encode('PDF');
			return {
				arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
			};
		}),
		delete: vi.fn(async key => {
			objects.delete(key);
		}),
	};
	const env = { db, r2, admin: 'admin@charcoalgo.com' };
	const c = serviceContext(env);
	c.set('setting', { r2Domain: 'https://cdn.example', resendTokens: {} });
	return { sqlite, db, env, r2, objects, c };
}

async function issueToken(env, overrides = {}) {
	return await aiAccessService.createToken(serviceContext(env), {
		name: 'Dollar',
		mailboxes: ['dollar@charcoalgo.com'],
		permissions: ['mail:read', 'draft:write', 'mail:send'],
		createdBy: 1,
		...overrides,
	});
}

async function authenticate(env, token, permission = null) {
	return await aiAccessService.authenticate(
		serviceContext(env, { headers: { authorization: `Bearer ${token}` } }),
		{ action: 'test', permission },
	);
}

describe.sequential('external AI mailbox access', () => {
	let fixture;

	beforeEach(async () => {
		fixture = await createFixture();
	});

	afterEach(() => {
		fixture.sqlite.close();
		vi.restoreAllMocks();
	});

	describe('token lifecycle', () => {
		it('returns plaintext once and stores only a SHA-256 hash', async () => {
			const created = await issueToken(fixture.env);
			expect(created.token.startsWith('cmai_')).toBe(true);
			expect(created.record).toMatchObject({
				name: 'Dollar',
				permissions: ['mail:read', 'draft:write', 'mail:send'],
				mailboxes: [{ accountId: 11, address: 'dollar@charcoalgo.com' }],
				revoked: false,
			});
			expect(created.record).not.toHaveProperty('token');
			expect(created.record).not.toHaveProperty('tokenHash');

			const row = fixture.sqlite.prepare('SELECT token_hash AS hash FROM ai_access_token WHERE token_id = ?')
				.get(created.record.id);
			expect(row.hash).toBe(await aiAccessService.sha256Hex(created.token));
			expect(row.hash).not.toBe(created.token);

			const listed = await aiAccessService.listTokens(serviceContext(fixture.env));
			expect(JSON.stringify(listed)).not.toContain(created.token);
			expect(JSON.stringify(listed)).not.toContain(row.hash);
		});

		it('defaults to read and draft permissions only', async () => {
			const created = await issueToken(fixture.env, { permissions: undefined });
			expect(created.record.permissions).toEqual(['mail:read', 'draft:write']);
			const response = await app.request('/external/ai/v1/identity', {
				headers: { Authorization: `Bearer ${created.token}` },
			}, fixture.env);
			const payload = await response.json();
			expect(payload.data.permissions).toEqual(['mail:read', 'draft:write']);
		});

		it('rejects revoked and expired tokens', async () => {
			const created = await issueToken(fixture.env);
			await aiAccessService.revokeToken(serviceContext(fixture.env), created.record.id);

			await expect(authenticate(fixture.env, created.token)).rejects.toMatchObject({
				error: 'token_revoked',
				status: 401,
			});

			const second = await issueToken(fixture.env, { mailboxes: ['sales@charcoalgo.com'] });
			fixture.sqlite.prepare('UPDATE ai_access_token SET expires_at = ? WHERE token_id = ?')
				.run('2000-01-01 00:00:00', second.record.id);
			await expect(authenticate(fixture.env, second.token)).rejects.toMatchObject({
				error: 'token_expired',
				status: 401,
			});
		});

		it('rejects unknown and missing tokens', async () => {
			await expect(authenticate(fixture.env, 'cmai_not-a-real-token')).rejects.toMatchObject({
				error: 'invalid_token',
				status: 401,
			});
			await expect(aiAccessService.authenticate(serviceContext(fixture.env), { action: 'test' }))
				.rejects.toMatchObject({ error: 'missing_token', status: 401 });
		});

		it('rejects a token bound to a mailbox that was deleted or transferred', async () => {
			const created = await issueToken(fixture.env);
			fixture.sqlite.prepare('UPDATE account SET user_id = 99 WHERE account_id = 11').run();
			await expect(authenticate(fixture.env, created.token)).rejects.toMatchObject({
				error: 'no_mailbox_access',
				status: 403,
			});
		});

		it('rejects unknown permissions, unknown mailboxes and past expiry', async () => {
			await expect(issueToken(fixture.env, {
				permissions: ['mail:read', 'admin:everything'],
			})).rejects.toMatchObject({ error: 'invalid_permission', status: 400 });

			await expect(issueToken(fixture.env, {
				mailboxes: ['nobody@charcoalgo.com'],
			})).rejects.toMatchObject({ error: 'mailbox_not_found', status: 400 });

			await expect(issueToken(fixture.env, {
				expiresAt: '2000-01-01T00:00:00Z',
			})).rejects.toMatchObject({ error: 'invalid_expiry', status: 400 });
		});

		it('requires administrator identity for token management', () => {
			fixture.c.set('user', { userId: 7, email: 'operator@charcoalgo.com' });
			let denied;
			try {
				aiAccessService.verifyAdmin(fixture.c);
			} catch (error) {
				denied = error;
			}
			expect(denied).toMatchObject({ error: 'admin_required', status: 403 });

			fixture.c.set('user', { userId: 1, email: 'admin@charcoalgo.com' });
			expect(aiAccessService.verifyAdmin(fixture.c)).toMatchObject({
				userId: 1,
				email: 'admin@charcoalgo.com',
			});
		});
	});

	describe('message scoping', () => {
		it('lists only the token mailbox and excludes drafts', async () => {
			const created = await issueToken(fixture.env);
			const auth = await authenticate(fixture.env, created.token);
			const data = await aiMailboxService.listMessages(fixture.c, auth, {});

			expect(data.mailbox).toBe('dollar@charcoalgo.com');
			expect(data.items.map(item => item.emailId)).toEqual([105, 103, 101]);
			expect(data.items.some(item => item.emailId === 102)).toBe(false);
			expect(data.items.some(item => item.emailId === 104)).toBe(false);
		});

		it('does not expose another mailbox by id or attachment id', async () => {
			const created = await issueToken(fixture.env);
			const auth = await authenticate(fixture.env, created.token);

			await expect(aiMailboxService.getMessage(fixture.c, auth, 102))
				.rejects.toMatchObject({ error: 'message_not_found', status: 404 });
			await expect(aiMailboxService.getAttachment(fixture.c, auth, 102, 501))
				.rejects.toMatchObject({ error: 'attachment_not_found', status: 404 });
		});

		it('rejects an explicit mailbox outside the token scope', async () => {
			const created = await issueToken(fixture.env);
			const auth = await authenticate(fixture.env, created.token);
			await expect(aiMailboxService.listMessages(fixture.c, auth, {
				mailbox: 'sales@charcoalgo.com',
			})).rejects.toMatchObject({ error: 'mailbox_forbidden', status: 403 });
		});

		it('filters by direction, unread and search', async () => {
			const created = await issueToken(fixture.env);
			const auth = await authenticate(fixture.env, created.token);

			const inbound = await aiMailboxService.listMessages(fixture.c, auth, { direction: 'inbound' });
			expect(inbound.items.every(item => item.direction === 'inbound')).toBe(true);

			const outbound = await aiMailboxService.listMessages(fixture.c, auth, { direction: 'outbound' });
			expect(outbound.items.map(item => item.emailId)).toEqual([103]);

			const unread = await aiMailboxService.listMessages(fixture.c, auth, { unread: 'true' });
			expect(unread.items.map(item => item.emailId)).toEqual([101]);

			const searched = await aiMailboxService.listMessages(fixture.c, auth, { q: 'quote' });
			expect(searched.items.map(item => item.emailId).sort()).toEqual([101, 103]);
		});

		it('returns detail with untrusted HTML and attachment download metadata', async () => {
			const created = await issueToken(fixture.env);
			const auth = await authenticate(fixture.env, created.token);
			const detail = await aiMailboxService.getMessage(fixture.c, auth, 105);

			expect(detail).toMatchObject({
				emailId: 105,
				mailbox: 'dollar@charcoalgo.com',
				htmlTrust: 'untrusted',
				unread: false,
				attachments: [{
					attachmentId: 501,
					filename: 'quote.pdf',
					downloadPath: '/api/external/ai/v1/messages/105/attachments/501',
				}],
			});

			const download = await aiMailboxService.getAttachment(fixture.c, auth, 105, 501);
			expect(new TextDecoder().decode(download.bytes)).toBe('PDF');
		});

		it('serves the attachment endpoint through HTTP with safe headers', async () => {
			const created = await issueToken(fixture.env);
			const response = await app.request(
				'/external/ai/v1/messages/105/attachments/501',
				{ headers: { Authorization: `Bearer ${created.token}` } },
				fixture.env,
			);
			expect(response.status).toBe(200);
			expect(response.headers.get('content-type')).toBe('application/pdf');
			expect(response.headers.get('content-disposition')).toContain('attachment');
			expect(response.headers.get('x-content-type-options')).toBe('nosniff');
			expect(response.headers.get('cache-control')).toContain('no-store');
			expect(await response.text()).toBe('PDF');
		});
	});

	describe('draft lifecycle', () => {
		it('sanitizes HTML, never sends on save, and preserves reply headers', async () => {
			const created = await issueToken(fixture.env);
			const auth = await authenticate(fixture.env, created.token);
			const deliver = vi.fn();

			const draft = await aiMailboxService.createDraft(fixture.c, auth, {
				mailbox: 'dollar@charcoalgo.com',
				replyToEmailId: 101,
				html: '<p onclick="steal()">Hello</p><script>alert(1)</script><a href="javascript:evil()">x</a>',
			});

			expect(deliver).not.toHaveBeenCalled();
			expect(draft.to).toEqual([{ address: 'buyer@example.com', name: 'Buyer' }]);
			expect(draft.subject).toBe('Re: Inquiry');
			expect(draft.thread.inReplyTo).toBe('<m101@example.com>');
			expect(draft.html).not.toContain('<script');
			expect(draft.html).not.toContain('onclick');
			expect(draft.html).not.toContain('javascript:');
			expect(draft.status).toBe('draft');

			const stored = fixture.sqlite.prepare(
				'SELECT status, type, is_del AS isDel FROM email WHERE email_id = ?',
			).get(draft.draftId);
			expect(stored).toMatchObject({ status: 6, type: 1, isDel: 0 });
		});

		it('updates a draft and returns the edited content at send time', async () => {
			const created = await issueToken(fixture.env);
			const auth = await authenticate(fixture.env, created.token);
			const draft = await aiMailboxService.createDraft(fixture.c, auth, {
				to: 'buyer@example.com',
				subject: 'Quote',
				text: 'First version',
			});

			await aiMailboxService.updateDraft(fixture.c, auth, draft.draftId, {
				subject: 'Quote v2',
				html: '<p>Second version</p>',
				to: ['buyer@example.com', 'manager@example.com'],
			});

			const deliver = vi.fn(async () => ({ emailId: 900, status: 'sent', messageId: '<m900@test>' }));
			const sent = await aiSendService.sendDraft(fixture.c, auth, draft.draftId, {
				idempotencyKey: 'edit-then-send',
				deliver,
			});

			expect(sent).toMatchObject({ draftId: draft.draftId, emailId: 900, status: 'sent' });
			const delivered = deliver.mock.calls[0][1];
			expect(delivered.draft.subject).toBe('Quote v2');
			expect(delivered.draft.content).toContain('Second version');
			expect(delivered.recipients.map(item => item.address)).toEqual([
				'buyer@example.com', 'manager@example.com',
			]);
		});

		it('does not expose another mailbox draft', async () => {
			const dollar = await issueToken(fixture.env);
			const sales = await issueToken(fixture.env, { mailboxes: ['sales@charcoalgo.com'] });
			const dollarAuth = await authenticate(fixture.env, dollar.token);
			const salesAuth = await authenticate(fixture.env, sales.token);
			const draft = await aiMailboxService.createDraft(fixture.c, dollarAuth, {
				to: 'buyer@example.com',
				subject: 'Private',
				text: 'private',
			});

			await expect(aiMailboxService.getDraft(fixture.c, salesAuth, draft.draftId))
				.rejects.toMatchObject({ error: 'draft_not_found', status: 404 });
		});
	});

	describe('send constraints', () => {
		it('rejects send without mail:send and never calls the sender', async () => {
			const created = await issueToken(fixture.env, { permissions: ['mail:read', 'draft:write'] });
			const auth = await authenticate(fixture.env, created.token);
			const draft = await aiMailboxService.createDraft(fixture.c, auth, {
				to: 'buyer@example.com', subject: 'No send', text: 'body',
			});
			const deliver = vi.fn();

			await expect(aiSendService.sendDraft(fixture.c, auth, draft.draftId, { deliver }))
				.rejects.toMatchObject({ error: 'insufficient_permission', status: 403 });
			expect(deliver).not.toHaveBeenCalled();
		});

		it('sends once, replays the same idempotency key, and rejects a second key', async () => {
			const created = await issueToken(fixture.env);
			const auth = await authenticate(fixture.env, created.token);
			const draft = await aiMailboxService.createDraft(fixture.c, auth, {
				to: 'buyer@example.com', subject: 'Idempotent', text: 'body',
			});
			const deliver = vi.fn(async () => ({ emailId: 901, status: 'sent', messageId: '<m901@test>' }));

			const first = await aiSendService.sendDraft(fixture.c, auth, draft.draftId, {
				idempotencyKey: 'key-1', deliver,
			});
			const second = await aiSendService.sendDraft(fixture.c, auth, draft.draftId, {
				idempotencyKey: 'key-1', deliver,
			});

			expect(first.emailId).toBe(901);
			expect(second).toMatchObject({ emailId: 901, replayed: true });
			expect(deliver).toHaveBeenCalledTimes(1);

			const stored = fixture.sqlite.prepare(
				'SELECT status, is_del AS isDel FROM email WHERE email_id = ?',
			).get(draft.draftId);
			expect(stored).toMatchObject({ status: 1, isDel: 1 });

			await expect(aiSendService.sendDraft(fixture.c, auth, draft.draftId, {
				idempotencyKey: 'key-2', deliver,
			})).rejects.toMatchObject({ error: 'draft_not_found', status: 404 });
			expect(deliver).toHaveBeenCalledTimes(1);
		});

		it('releases the claim after a failed send so a corrected retry can proceed', async () => {
			const created = await issueToken(fixture.env);
			const auth = await authenticate(fixture.env, created.token);
			const draft = await aiMailboxService.createDraft(fixture.c, auth, {
				to: 'buyer@example.com', subject: 'Retry', text: 'body',
			});

			const failing = vi.fn(async () => {
				throw new AiAccessError('provider_failed', 'Provider failed', 502);
			});
			await expect(aiSendService.sendDraft(fixture.c, auth, draft.draftId, {
				idempotencyKey: 'retry-key', deliver: failing,
			})).rejects.toMatchObject({ error: 'provider_failed' });

			const stored = fixture.sqlite.prepare(
				'SELECT status, is_del AS isDel FROM email WHERE email_id = ?',
			).get(draft.draftId);
			expect(stored).toMatchObject({ status: 6, isDel: 0 });

			const succeeding = vi.fn(async () => ({ emailId: 902, status: 'sent' }));
			const sent = await aiSendService.sendDraft(fixture.c, auth, draft.draftId, {
				idempotencyKey: 'retry-key', deliver: succeeding,
			});
			expect(sent.emailId).toBe(902);
			expect(succeeding).toHaveBeenCalledTimes(1);
		});

		it('loads draft attachments from storage at send time', async () => {
			const created = await issueToken(fixture.env);
			const auth = await authenticate(fixture.env, created.token);
			const draft = await aiMailboxService.createDraft(fixture.c, auth, {
				to: 'buyer@example.com',
				subject: 'With attachment',
				text: 'body',
				attachments: [{
					filename: 'note.txt',
					content: btoa('hello'),
					mimeType: 'text/plain',
				}],
			});

			const deliver = vi.fn(async () => ({ emailId: 904, status: 'sent' }));
			await aiSendService.sendDraft(fixture.c, auth, draft.draftId, { deliver });

			const loaded = deliver.mock.calls[0][1];
			expect(loaded.attachments).toHaveLength(1);
			expect(loaded.attachments[0].filename).toBe('note.txt');
			expect(atob(loaded.attachments[0].content)).toBe('hello');
		});

		it('does not create a global send claim for a draft outside the token scope', async () => {
			const dollar = await issueToken(fixture.env);
			const sales = await issueToken(fixture.env, { mailboxes: ['sales@charcoalgo.com'] });
			const dollarAuth = await authenticate(fixture.env, dollar.token);
			const salesAuth = await authenticate(fixture.env, sales.token);
			const draft = await aiMailboxService.createDraft(fixture.c, dollarAuth, {
				to: 'buyer@example.com', subject: 'Private send', text: 'body',
			});

			await expect(aiSendService.sendDraft(fixture.c, salesAuth, draft.draftId, {
				deliver: vi.fn(),
			})).rejects.toMatchObject({ error: 'draft_not_found', status: 404 });

			const count = fixture.sqlite.prepare(
				'SELECT COUNT(*) AS count FROM ai_access_idempotency',
			).get().count;
			expect(count).toBe(0);
		});

		it('blocks a concurrent send while another claim is processing', async () => {
			const created = await issueToken(fixture.env);
			const auth = await authenticate(fixture.env, created.token);
			const draft = await aiMailboxService.createDraft(fixture.c, auth, {
				to: 'buyer@example.com', subject: 'Busy', text: 'body',
			});
			fixture.sqlite.prepare(`
				INSERT INTO ai_access_idempotency
					(token_id, idempotency_key, draft_id, state, result, create_time, update_time)
				VALUES (?, 'other-key', ?, 'PROCESSING', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
			`).run(created.record.id, draft.draftId);

			await expect(aiSendService.sendDraft(fixture.c, auth, draft.draftId, {
				idempotencyKey: 'my-key',
				deliver: vi.fn(),
			})).rejects.toMatchObject({ error: 'send_in_progress', status: 409 });
		});

		it('rejects a reused idempotency key for a different draft', async () => {
			const created = await issueToken(fixture.env);
			const auth = await authenticate(fixture.env, created.token);
			const first = await aiMailboxService.createDraft(fixture.c, auth, {
				to: 'buyer@example.com', subject: 'One', text: 'one',
			});
			const second = await aiMailboxService.createDraft(fixture.c, auth, {
				to: 'buyer@example.com', subject: 'Two', text: 'two',
			});
			const deliver = vi.fn(async () => ({ emailId: 903, status: 'sent' }));
			await aiSendService.sendDraft(fixture.c, auth, first.draftId, { idempotencyKey: 'shared', deliver });
			await expect(aiSendService.sendDraft(fixture.c, auth, second.draftId, {
				idempotencyKey: 'shared', deliver,
			})).rejects.toMatchObject({ error: 'idempotency_key_reused', status: 409 });
			expect(deliver).toHaveBeenCalledTimes(1);
		});
	});

	describe('HTTP boundary', () => {
		it('returns 401 with a machine-readable error for a missing token', async () => {
			const response = await app.request('/external/ai/v1/identity', {}, fixture.env);
			expect(response.status).toBe(401);
			expect(await response.json()).toMatchObject({ error: 'missing_token' });
		});

		it('returns 403 on a send route without mail:send', async () => {
			const created = await issueToken(fixture.env, { permissions: ['mail:read', 'draft:write'] });
			const auth = await authenticate(fixture.env, created.token);
			const draft = await aiMailboxService.createDraft(fixture.c, auth, {
				to: 'buyer@example.com', subject: 'HTTP send', text: 'body',
			});
			const response = await app.request(
				`/external/ai/v1/drafts/${draft.draftId}/send`,
				{ method: 'POST', headers: { Authorization: `Bearer ${created.token}` } },
				fixture.env,
			);
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({ error: 'insufficient_permission' });
		});

		it('creates a draft through HTTP without sending', async () => {
			const created = await issueToken(fixture.env);
			const response = await app.request('/external/ai/v1/drafts', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${created.token}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					to: 'buyer@example.com',
					subject: 'HTTP draft',
					text: 'hello',
				}),
			}, fixture.env);
			expect(response.status).toBe(200);
			const payload = await response.json();
			expect(payload.data).toMatchObject({ subject: 'HTTP draft', status: 'draft' });

			const stored = fixture.sqlite.prepare(
				'SELECT status FROM email WHERE email_id = ?',
			).get(payload.data.draftId);
			expect(stored.status).toBe(6);
		});

		it('does not treat a confirmed flag as authorization to send', async () => {
			const created = await issueToken(fixture.env, { permissions: ['mail:read', 'draft:write'] });
			const auth = await authenticate(fixture.env, created.token);
			const draft = await aiMailboxService.createDraft(fixture.c, auth, {
				to: 'buyer@example.com', subject: 'No confirmation bypass', text: 'body',
			});
			const response = await app.request(
				`/external/ai/v1/drafts/${draft.draftId}/send`,
				{
					method: 'POST',
					headers: {
						Authorization: `Bearer ${created.token}`,
						'Content-Type': 'application/json',
					},
					body: JSON.stringify({ confirmed: true }),
				},
				fixture.env,
			);
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({ error: 'insufficient_permission' });
		});
	});

	describe('audit', () => {
		it('records token, action, mailbox and result without content or token material', async () => {
			const created = await issueToken(fixture.env);
			const response = await app.request('/external/ai/v1/messages', {
				headers: { Authorization: `Bearer ${created.token}` },
			}, fixture.env);
			expect(response.status).toBe(200);

			const rows = fixture.sqlite.prepare(
				'SELECT token_id AS tokenId, action, mailbox, result, detail FROM ai_access_audit ORDER BY audit_id DESC',
			).all();
			expect(rows[0]).toMatchObject({
				tokenId: created.record.id,
				action: 'messages.list',
				mailbox: 'dollar@charcoalgo.com',
				result: 'OK',
			});
			const all = JSON.stringify(rows);
			expect(all).not.toContain(created.token);
			expect(all).not.toContain('Need a quote');
		});

		it('records a denied permission check', async () => {
			const created = await issueToken(fixture.env, { permissions: ['mail:read'] });
			const response = await app.request('/external/ai/v1/drafts', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${created.token}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ to: 'buyer@example.com', subject: 'x', text: 'x' }),
			}, fixture.env);
			expect(response.status).toBe(403);

			const row = fixture.sqlite.prepare(
				'SELECT action, result, error_code AS errorCode FROM ai_access_audit ORDER BY audit_id DESC',
			).get();
			expect(row).toMatchObject({
				action: 'drafts.create',
				result: 'DENIED',
				errorCode: 'insufficient_permission',
			});
		});
	});

	describe('admin boundary', () => {
		it('rejects callers without an administrator session on the token routes', async () => {
			for (const [method, path] of [
				['GET', '/admin/ai-access/tokens'],
				['POST', '/admin/ai-access/tokens'],
				['GET', '/admin/ai-access/mailboxes'],
			]) {
				const response = await app.request(path, { method }, fixture.env);
				expect(response.status).toBe(403);
				expect(await response.json()).toMatchObject({ error: 'admin_required' });
			}
		});
	});

	describe('core send thread headers', () => {
		it('sends a reply from an explicit Message-ID without an original email row', async () => {
			const userService = (await import('../src/service/user-service.js')).default;
			const roleService = (await import('../src/service/role-service.js')).default;
			const settingService = (await import('../src/service/setting-service.js')).default;
			const emailService = (await import('../src/service/email-service.js')).default;

			vi.spyOn(settingService, 'query').mockResolvedValue({
				resendTokens: {},
				r2Domain: 'https://cdn.example',
				send: 0,
				domainList: ['@charcoalgo.com'],
				emailProvider: 'cf-first',
				noRecipient: 0,
			});
			vi.spyOn(userService, 'selectById').mockResolvedValue({
				userId: 7, email: 'dollar@charcoalgo.com', type: 1, sendCount: 0,
			});
			vi.spyOn(roleService, 'selectById').mockResolvedValue({
				sendType: 'count', sendCount: 0, availDomain: '', banEmail: '',
			});
			vi.spyOn(roleService, 'selectByUserIds').mockResolvedValue([
				{ userId: 8, availDomain: '', banEmail: '' },
			]);
			fixture.env.kv = {
				get: vi.fn(async () => undefined),
				put: vi.fn(async () => undefined),
			};

			const [sent] = await emailService.send(fixture.c, {
				accountId: 11,
				name: 'Dollar',
				sendType: 'reply',
				inReplyTo: '<m101@example.com>',
				references: '<m101@example.com>',
				receiveEmail: ['sales@charcoalgo.com'],
				text: 'Thanks for your inquiry',
				content: '<p>Thanks for your inquiry</p>',
				subject: 'Re: Inquiry',
				attachments: [],
			}, 7);

			expect(sent).toMatchObject({
				accountId: 11,
				type: 1,
				inReplyTo: '<m101@example.com>',
				relation: '<m101@example.com>',
			});
			const received = fixture.sqlite.prepare(`
				SELECT account_id AS accountId, user_id AS userId, type, status,
					to_email AS toEmail, in_reply_to AS inReplyTo, relation
				FROM email
				WHERE to_email = 'sales@charcoalgo.com' AND type = 0
				ORDER BY email_id DESC LIMIT 1
			`).get();
			expect(received).toMatchObject({
				accountId: 12,
				userId: 8,
				type: 0,
				status: 0,
				toEmail: 'sales@charcoalgo.com',
				inReplyTo: '<m101@example.com>',
				relation: '<m101@example.com>',
			});
		});
	});

	describe('HTML sanitizer', () => {
		it('drops active content and unsafe attributes', () => {
			const clean = sanitizeOutgoingHtml(`
				<p onmouseover="x()">Hello</p>
				<script>alert(1)</script>
				<iframe src="https://evil.test"></iframe>
				<a href="javascript:evil()">bad</a>
				<a href="https://example.com">good</a>
				<img src="data:text/html;base64,PHNjcmlwdD4=" onerror="x()">
				<img src="https://example.com/a.png">
			`);
			expect(clean).not.toContain('<script');
			expect(clean).not.toContain('<iframe');
			expect(clean).not.toContain('onmouseover');
			expect(clean).not.toContain('onerror');
			expect(clean).not.toContain('javascript:');
			expect(clean).not.toContain('data:text/html');
			expect(clean).toContain('https://example.com');
			expect(clean).toContain('https://example.com/a.png');
		});
	});
});
