/**
 * [INPUT]: 依赖 ai-access-fixture 的内存 D1 与令牌夹具、Hono app、ai-access-api 路由与 aiAccessService。
 * [OUTPUT]: 验证管理员的令牌邮箱更新、删除、错误边界与非管理员拒绝。
 * [POS]: 管理员令牌控制面的 HTTP 集成测试；用测试头模拟管理员会话，不依赖 JWT 中间件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAiAccessFixture, issueToken, serviceContext } from './helpers/ai-access-fixture';
import app from '../src/hono/hono.js';
import aiAccessService from '../src/service/ai-access-service.js';

// 路由模块导入前注册，测试文件内仅在带测试头时模拟管理员会话。
app.use('/admin/*', async (c, next) => {
	if (c.req.header('X-Test-Admin') === '1') {
		c.set('user', { userId: 1, email: c.env.admin });
	}
	await next();
});
await import('../src/api/ai-access-api.js');

describe.sequential('external AI admin mailbox management', () => {
	let fixture;

	beforeEach(async () => {
		fixture = await createAiAccessFixture();
	});

	afterEach(() => {
		fixture.sqlite.close();
		vi.restoreAllMocks();
	});

	async function adminRequest(path, init = {}) {
		return await app.request(path, {
			...init,
			headers: {
				'X-Test-Admin': '1',
				...(init.headers || {}),
			},
		}, fixture.env);
	}

	it('updates managed mailboxes through the admin API', async () => {
		const created = await issueToken(fixture.env);
		const response = await adminRequest(
			`/admin/ai-access/tokens/${created.record.id}/mailboxes`,
			{
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ mailboxes: ['sales@charcoalgo.com'] }),
			},
		);
		expect(response.status).toBe(200);
		const payload = await response.json();
		expect(payload.data.mailboxes).toEqual([
			{ accountId: 12, address: 'sales@charcoalgo.com' },
		]);

		const listed = await (await adminRequest('/admin/ai-access/tokens')).json();
		expect(listed.data.find(token => token.id === created.record.id).mailboxes)
			.toEqual([{ accountId: 12, address: 'sales@charcoalgo.com' }]);
	});

	it('returns stable errors for invalid mailbox updates and missing tokens', async () => {
		const created = await issueToken(fixture.env);
		const invalid = await adminRequest(
			`/admin/ai-access/tokens/${created.record.id}/mailboxes`,
			{
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ mailboxes: [] }),
			},
		);
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toMatchObject({ error: 'mailbox_required' });

		const missing = await adminRequest('/admin/ai-access/tokens/999999', { method: 'DELETE' });
		expect(missing.status).toBe(404);
		expect(await missing.json()).toMatchObject({ error: 'token_not_found' });
	});

	it('deletes a token and rejects its former credentials', async () => {
		const created = await issueToken(fixture.env);
		const response = await adminRequest(
			`/admin/ai-access/tokens/${created.record.id}`,
			{ method: 'DELETE' },
		);
		expect(response.status).toBe(200);
		expect((await response.json()).data).toEqual({
			id: created.record.id,
			deleted: true,
		});

		const listed = await (await adminRequest('/admin/ai-access/tokens')).json();
		expect(listed.data.find(token => token.id === created.record.id)).toBeUndefined();
		await expect(aiAccessService.authenticate(
			serviceContext(fixture.env, {
				headers: { authorization: `Bearer ${created.token}` },
			}),
			{ action: 'test' },
		)).rejects.toMatchObject({ error: 'invalid_token', status: 401 });
	});

	it('requires administrator identity for mailbox updates and deletion', async () => {
		const created = await issueToken(fixture.env);
		for (const [method, path] of [
			['PUT', `/admin/ai-access/tokens/${created.record.id}/mailboxes`],
			['DELETE', `/admin/ai-access/tokens/${created.record.id}`],
		]) {
			const response = await app.request(path, { method }, fixture.env);
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({ error: 'admin_required' });
		}
	});
});
