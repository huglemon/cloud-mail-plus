/**
 * [INPUT]: 依赖 ai-access-fixture 的内存 D1/令牌夹具、Hono app、AI 边界 API 模块与 emailService 的发送链路。
 * [OUTPUT]: 验证 REST 令牌生命周期、邮箱作用域、草稿、幂等发送、HTTP 边界与审计。
 * [POS]: 外部 AI REST 边界的集成测试；与 ai-mailbox-mcp.spec.js 共用同一夹具。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	authenticateWithToken as authenticate,
	createAiAccessFixture as createFixture,
	issueToken,
	serviceContext,
} from './helpers/ai-access-fixture';
import aiAccessService from '../src/service/ai-access-service.js';
import aiMailboxService from '../src/service/ai-mailbox-service.js';
import aiSendService from '../src/service/ai-send-service.js';
import AiAccessError from '../src/error/ai-access-error.js';
import { sanitizeOutgoingHtml } from '../src/utils/ai-html-sanitizer.js';
import app from '../src/hono/hono.js';
import '../src/api/ai-mailbox-api.js';
import '../src/api/ai-access-api.js';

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

	describe('token mailbox management', () => {
		it('replaces the mailbox scope of an active token', async () => {
			const created = await issueToken(fixture.env, { mailboxes: ['dollar@charcoalgo.com'] });
			const context = serviceContext(fixture.env);

			const updated = await aiAccessService.updateTokenMailboxes(
				context,
				created.record.id,
				['sales@charcoalgo.com', 'desk@other.test'],
			);
			expect(updated.mailboxes).toEqual([
				{ accountId: 12, address: 'sales@charcoalgo.com' },
				{ accountId: 13, address: 'desk@other.test' },
			]);

			const auth = await authenticate(fixture.env, created.token);
			expect(auth.mailboxes.map(mailbox => mailbox.email)).toEqual([
				'sales@charcoalgo.com',
				'desk@other.test',
			]);
			await expect(aiMailboxService.listMessages(fixture.c, auth, {
				mailbox: 'dollar@charcoalgo.com',
			})).rejects.toMatchObject({ error: 'mailbox_forbidden', status: 403 });
			const data = await aiMailboxService.listMessages(fixture.c, auth, {
				mailbox: 'sales@charcoalgo.com',
			});
			expect(data.mailbox).toBe('sales@charcoalgo.com');
		});

		it('rejects invalid mailbox lists and revoked tokens', async () => {
			const created = await issueToken(fixture.env);
			const context = serviceContext(fixture.env);

			await expect(aiAccessService.updateTokenMailboxes(context, created.record.id, []))
				.rejects.toMatchObject({ error: 'mailbox_required', status: 400 });
			await expect(aiAccessService.updateTokenMailboxes(
				context,
				created.record.id,
				['nobody@charcoalgo.com'],
			)).rejects.toMatchObject({ error: 'mailbox_not_found', status: 400 });
			await expect(aiAccessService.updateTokenMailboxes(context, 999999, ['sales@charcoalgo.com']))
				.rejects.toMatchObject({ error: 'token_not_found', status: 404 });

			await aiAccessService.revokeToken(context, created.record.id);
			await expect(aiAccessService.updateTokenMailboxes(
				context,
				created.record.id,
				['sales@charcoalgo.com'],
			)).rejects.toMatchObject({ error: 'token_not_editable', status: 409 });
		});

		it('deletes the token, its bindings and idempotency rows but keeps audit history', async () => {
			const created = await issueToken(fixture.env);
			const context = serviceContext(fixture.env);
			const auth = await authenticate(fixture.env, created.token);
			await aiAccessService.audit(fixture.c, auth, {
				action: 'test.action',
				result: 'OK',
				mailbox: 'dollar@charcoalgo.com',
			});
			fixture.sqlite.prepare(`
				INSERT INTO ai_access_idempotency
					(token_id, idempotency_key, draft_id, state, result)
				VALUES (?, 'key-1', 999, 'SUCCEEDED', '{}')
			`).run(created.record.id);

			const deleted = await aiAccessService.deleteToken(context, created.record.id);
			expect(deleted).toEqual({ id: created.record.id, deleted: true });
			await expect(aiAccessService.getToken(context, created.record.id)).resolves.toBeNull();
			await expect(authenticate(fixture.env, created.token))
				.rejects.toMatchObject({ error: 'invalid_token', status: 401 });

			const count = table => fixture.sqlite.prepare(
				`SELECT COUNT(*) AS count FROM ${table} WHERE token_id = ?`,
			).get(created.record.id).count;
			expect(count('ai_access_token_mailbox')).toBe(0);
			expect(count('ai_access_idempotency')).toBe(0);
			expect(count('ai_access_audit')).toBeGreaterThan(0);
			await expect(aiAccessService.deleteToken(context, created.record.id))
				.rejects.toMatchObject({ error: 'token_not_found', status: 404 });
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

		it('downgrades active attachment content types on download', async () => {
			fixture.sqlite.prepare(
				"UPDATE attachments SET mime_type = 'image/svg+xml' WHERE att_id = 501",
			).run();
			const created = await issueToken(fixture.env);
			const response = await app.request(
				'/external/ai/v1/messages/105/attachments/501',
				{ headers: { Authorization: `Bearer ${created.token}` } },
				fixture.env,
			);
			expect(response.status).toBe(200);
			expect(response.headers.get('content-type')).toBe('application/octet-stream');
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
