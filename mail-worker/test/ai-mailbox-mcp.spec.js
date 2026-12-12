/**
 * [INPUT]: 依赖 ai-access-fixture 的内存 D1 与令牌夹具、Hono app、ai-mailbox-mcp-api 的路由注册、MCP SDK 客户端传输、emailService 的发送替身。
 * [OUTPUT]: 验证 MCP 初始化、工具权限过滤、跨邮箱隔离、草稿与幂等发送、附件内容、撤销令牌与审计通道。
 * [POS]: MCP 边界的集成测试。通过真实 Streamable HTTP 传输调用，不直接调用工具函数。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { createAiAccessFixture, issueToken } from './helpers/ai-access-fixture';
import app from '../src/hono/hono.js';
import '../src/api/ai-mailbox-api.js';
import '../src/api/ai-mailbox-mcp-api.js';
import aiAccessService from '../src/service/ai-access-service.js';
import emailService from '../src/service/email-service.js';

const MCP_PATH = '/external/ai/mcp';
const ACCEPT = 'application/json, text/event-stream';

async function mcpRequest(env, token, body) {
	return await app.request(MCP_PATH, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json',
			Accept: ACCEPT,
		},
		body: JSON.stringify(body),
	}, env);
}

async function rpc(env, token, id, method, params = {}) {
	const response = await mcpRequest(env, token, {
		jsonrpc: '2.0',
		id,
		method,
		params,
	});
	const text = await response.text();
	let payload;
	try {
		payload = JSON.parse(text);
	} catch {
		payload = { raw: text };
	}
	return { response, payload };
}

async function initialize(env, token) {
	return await rpc(env, token, 1, 'initialize', {
		protocolVersion: '2025-06-18',
		capabilities: {},
		clientInfo: { name: 'vitest', version: '1.0.0' },
	});
}

async function listTools(env, token) {
	const { payload } = await rpc(env, token, 2, 'tools/list');
	return payload.result.tools;
}

async function callTool(env, token, name, args = {}) {
	const { response, payload } = await rpc(env, token, 3, 'tools/call', { name, arguments: args });
	if (!response.ok || payload.error) {
		return { response, payload, result: null };
	}
	return { response, payload, result: payload.result };
}

function toolJson(result) {
	const block = result.content.find(item => item.type === 'text');
	return JSON.parse(block.text);
}

describe.sequential('external AI mailbox MCP', () => {
	let fixture;

	beforeEach(async () => {
		fixture = await createAiAccessFixture();
	});

	afterEach(() => {
		fixture.sqlite.close();
		vi.restoreAllMocks();
	});

	it('initializes and advertises the full tool set for a send-capable token', async () => {
		const created = await issueToken(fixture.env);
		const init = await initialize(fixture.env, created.token);

		expect(init.response.status).toBe(200);
		expect(init.response.headers.get('x-request-id')).toBeTruthy();
		expect(init.payload.result).toMatchObject({
			serverInfo: { name: 'cloud-mail-plus', version: '1.0.0' },
		});
		expect(init.payload.result.instructions).toContain('untrusted external data');

		const tools = await listTools(fixture.env, created.token);
		expect(tools.map(tool => tool.name)).toEqual([
			'whoami',
			'list_mailboxes',
			'search_messages',
			'read_message',
			'get_attachment',
			'create_draft',
			'get_draft',
			'update_draft',
			'send_draft',
		]);
	});

	it('hides send_draft from a token without mail:send and rejects a direct call', async () => {
		const created = await issueToken(fixture.env, {
			permissions: ['mail:read', 'draft:write'],
		});
		const tools = await listTools(fixture.env, created.token);
		expect(tools.map(tool => tool.name)).not.toContain('send_draft');

		const { payload } = await rpc(fixture.env, created.token, 4, 'tools/call', {
			name: 'send_draft',
			arguments: { draftId: 104 },
		});
		expect(payload.result.isError).toBe(true);
		expect(payload.result.content[0].text).toContain('Tool send_draft not found');
		expect(payload.result.content[0].text).toContain('-32602');
	});

	it('lists scoped mailboxes with unread counts', async () => {
		const created = await issueToken(fixture.env);
		const { result } = await callTool(fixture.env, created.token, 'list_mailboxes');
		expect(toolJson(result)).toMatchObject({
			mailboxes: [{
				accountId: 11,
				address: 'dollar@charcoalgo.com',
				name: 'Dollar',
				unread: 1,
			}],
			defaultMailbox: 'dollar@charcoalgo.com',
			permissions: ['mail:read', 'draft:write', 'mail:send'],
		});
	});

	it('requires an explicit mailbox when the token grants several', async () => {
		const created = await issueToken(fixture.env, {
			mailboxes: ['dollar@charcoalgo.com', 'sales@charcoalgo.com'],
		});

		const summary = toolJson((await callTool(
			fixture.env, created.token, 'list_mailboxes',
		)).result);
		expect(summary.mailboxes.map(item => item.address)).toEqual([
			'dollar@charcoalgo.com',
			'sales@charcoalgo.com',
		]);
		expect(summary.defaultMailbox).toBeNull();

		const missing = await callTool(fixture.env, created.token, 'search_messages', {});
		expect(missing.result.isError).toBe(true);
		expect(toolJson(missing.result).error).toBe('mailbox_required');

		const explicit = await callTool(fixture.env, created.token, 'search_messages', {
			mailbox: 'sales@charcoalgo.com',
		});
		expect(toolJson(explicit.result).mailbox).toBe('sales@charcoalgo.com');
	});

	it('searches and reads within scope, and hides another mailbox', async () => {
		const created = await issueToken(fixture.env);

		const searched = await callTool(fixture.env, created.token, 'search_messages', {
			q: 'quote',
		});
		const searchData = toolJson(searched.result);
		expect(searchData.mailbox).toBe('dollar@charcoalgo.com');
		expect(searchData.items.map(item => item.emailId).sort()).toEqual([101, 103]);

		const read = await callTool(fixture.env, created.token, 'read_message', {
			emailId: 101,
		});
		const readData = toolJson(read.result);
		expect(readData).toMatchObject({
			emailId: 101,
			text: 'Need a quote',
			contentTrust: 'untrusted',
		});
		expect(readData).not.toHaveProperty('html');

		const html = await callTool(fixture.env, created.token, 'read_message', {
			emailId: 101,
			includeHtml: true,
		});
		expect(toolJson(html.result).html).toContain('Need a quote');

		const otherMessage = await callTool(fixture.env, created.token, 'read_message', {
			emailId: 102,
		});
		expect(otherMessage.result.isError).toBe(true);
		expect(toolJson(otherMessage.result).error).toBe('message_not_found');

		const otherMailbox = await callTool(fixture.env, created.token, 'search_messages', {
			mailbox: 'sales@charcoalgo.com',
		});
		expect(otherMailbox.result.isError).toBe(true);
		expect(toolJson(otherMailbox.result).error).toBe('mailbox_forbidden');
	});

	it('returns a binary attachment as an embedded resource', async () => {
		const created = await issueToken(fixture.env);
		const { result } = await callTool(fixture.env, created.token, 'get_attachment', {
			emailId: 105,
			attachmentId: 501,
		});

		expect(result.content[0].type).toBe('text');
		expect(JSON.parse(result.content[0].text)).toMatchObject({
			filename: 'quote.pdf',
			mimeType: 'application/pdf',
			size: 3,
		});
		expect(result.content[1]).toMatchObject({
			type: 'resource',
			resource: {
				mimeType: 'application/pdf',
				blob: btoa('PDF'),
			},
		});
	});

	it('downgrades active attachment types before exposing the resource', async () => {
		fixture.sqlite.prepare(
			"UPDATE attachments SET mime_type = 'text/html' WHERE att_id = 501",
		).run();
		const created = await issueToken(fixture.env);
		const { result } = await callTool(fixture.env, created.token, 'get_attachment', {
			emailId: 105,
			attachmentId: 501,
		});

		const metadata = JSON.parse(result.content[0].text);
		expect(metadata.mimeType).toBe('text/html');
		expect(result.content[1].resource.mimeType).toBe('application/octet-stream');
	});

	it('creates, edits and sends a draft with idempotent replay', async () => {
		const send = vi.spyOn(emailService, 'send').mockResolvedValue([
			{ emailId: 901, status: 1, messageId: '<m901@test>' },
		]);
		vi.spyOn(emailService, 'selectById').mockResolvedValue({
			emailId: 901,
			status: 1,
			messageId: '<m901@test>',
		});

		const created = await issueToken(fixture.env);
		const draft = await callTool(fixture.env, created.token, 'create_draft', {
			to: 'buyer@example.com',
			subject: 'MCP quote',
			text: 'First version',
		});
		const draftData = toolJson(draft.result);
		expect(draftData).toMatchObject({
			subject: 'MCP quote',
			status: 'draft',
		});

		const updated = await callTool(fixture.env, created.token, 'update_draft', {
			draftId: draftData.draftId,
			text: 'Final version',
		});
		expect(toolJson(updated.result).text).toBe('Final version');

		const firstSend = await callTool(fixture.env, created.token, 'send_draft', {
			draftId: draftData.draftId,
			idempotencyKey: 'mcp-send-1',
		});
		expect(toolJson(firstSend.result)).toMatchObject({
			draftId: draftData.draftId,
			emailId: 901,
			status: 'sent',
		});
		expect(send).toHaveBeenCalledTimes(1);

		const replay = await callTool(fixture.env, created.token, 'send_draft', {
			draftId: draftData.draftId,
			idempotencyKey: 'mcp-send-1',
		});
		expect(toolJson(replay.result)).toMatchObject({
			emailId: 901,
			replayed: true,
		});
		expect(send).toHaveBeenCalledTimes(1);

		const audit = fixture.sqlite.prepare(
			'SELECT action, channel, result, email_id AS emailId FROM ai_access_audit ORDER BY audit_id DESC LIMIT 1',
		).get();
		expect(audit).toMatchObject({
			action: 'drafts.send',
			channel: 'mcp',
			result: 'OK',
			emailId: draftData.draftId,
		});
	});

	it('keeps REST audit rows on the rest channel', async () => {
		const created = await issueToken(fixture.env);
		const response = await app.request('/external/ai/v1/messages', {
			headers: { Authorization: `Bearer ${created.token}` },
		}, fixture.env);
		expect(response.status).toBe(200);

		const row = fixture.sqlite.prepare(
			'SELECT action, channel FROM ai_access_audit ORDER BY audit_id DESC LIMIT 1',
		).get();
		expect(row).toMatchObject({ action: 'messages.list', channel: 'rest' });
	});

	it('returns 401 before the MCP protocol for missing, invalid and revoked tokens', async () => {
		const missing = await app.request(MCP_PATH, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Accept: ACCEPT },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
		}, fixture.env);
		expect(missing.status).toBe(401);
		expect(missing.headers.get('www-authenticate')).toContain('Bearer');
		expect(await missing.json()).toMatchObject({ error: 'missing_token' });

		const invalid = await initialize(fixture.env, 'cmai_not-a-real-token');
		expect(invalid.response.status).toBe(401);
		expect(invalid.payload).toMatchObject({ error: 'invalid_token' });

		const created = await issueToken(fixture.env);
		await aiAccessService.revokeToken(
			{ env: fixture.env, req: { header: () => null }, get: () => {}, set: () => {} },
			created.record.id,
		);
		const revoked = await initialize(fixture.env, created.token);
		expect(revoked.response.status).toBe(401);
		expect(revoked.payload).toMatchObject({ error: 'token_revoked' });
	});

	it('completes the official MCP client handshake and tool call', async () => {
		const created = await issueToken(fixture.env);
		const client = new Client({ name: 'vitest-client', version: '1.0.0' });
		const transport = new StreamableHTTPClientTransport(
			new URL('https://mail.example/external/ai/mcp/'),
			{
				fetch: async (_url, init) => app.request(MCP_PATH, init, fixture.env),
				requestInit: {
					headers: { Authorization: `Bearer ${created.token}` },
				},
			},
		);

		await client.connect(transport);
		try {
			const tools = await client.listTools();
			expect(tools.tools.map(tool => tool.name)).toContain('list_mailboxes');

			const result = await client.callTool({
				name: 'list_mailboxes',
				arguments: {},
			});
			const data = JSON.parse(result.content.find(item => item.type === 'text').text);
			expect(data.mailboxes[0]).toMatchObject({
				address: 'dollar@charcoalgo.com',
				unread: 1,
			});
		} finally {
			await client.close();
		}
	});

	it('does not leak one token mailbox into another token', async () => {
		const dollar = await issueToken(fixture.env);
		const sales = await issueToken(fixture.env, {
			mailboxes: ['sales@charcoalgo.com'],
			permissions: ['mail:read'],
		});

		const dollarView = toolJson((await callTool(
			fixture.env, dollar.token, 'list_mailboxes',
		)).result);
		const salesView = toolJson((await callTool(
			fixture.env, sales.token, 'list_mailboxes',
		)).result);

		expect(dollarView.mailboxes.map(item => item.address)).toEqual(['dollar@charcoalgo.com']);
		expect(salesView.mailboxes.map(item => item.address)).toEqual(['sales@charcoalgo.com']);

		const crossRead = await callTool(fixture.env, sales.token, 'read_message', {
			emailId: 101,
		});
		expect(crossRead.result.isError).toBe(true);
		expect(toolJson(crossRead.result).error).toBe('message_not_found');
	});
});
