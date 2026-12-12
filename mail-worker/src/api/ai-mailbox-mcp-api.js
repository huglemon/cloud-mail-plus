/**
 * [INPUT]: 依赖 Hono、aiAccessService 的 Bearer 鉴权、createAiMailboxMcpServer 的按请求工具服务、MCP SDK 的无状态 HTTP 传输。
 * [OUTPUT]: 注册 /external/ai/mcp 端点；同一 cmai_ 令牌同时驱动 MCP 与 REST。
 * [POS]: MCP 的 HTTP 边界。鉴权失败在协议层之前返回 401/429；每个请求新建 server 与 transport，禁止跨请求复用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import app from '../hono/hono';
import AiAccessError from '../error/ai-access-error';
import { aiAccessConst } from '../const/ai-access-const';
import aiAccessService from '../service/ai-access-service';
import { createAiMailboxMcpServer } from '../mcp/ai-mailbox-mcp-server';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

const BASE = '/external/ai/mcp';

function withBoundaryHeaders(response, requestId) {
	const headers = new Headers(response.headers);
	headers.set('Cache-Control', 'no-store, private');
	headers.set('Pragma', 'no-cache');
	headers.set('X-Content-Type-Options', 'nosniff');
	headers.set('X-Request-Id', requestId);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

function authErrorResponse(c, error) {
	if (error instanceof AiAccessError) {
		if (error.retryAfter) c.header('Retry-After', String(error.retryAfter));
		if (error.status === 401) c.header('WWW-Authenticate', 'Bearer realm="cloud-mail"');
		return c.json({
			code: error.status,
			error: error.error,
			message: error.message,
		}, error.status);
	}

	console.error('[ai-mailbox-mcp] authentication failed', {
		name: error?.name || 'Error',
		code: error?.code || 'UNKNOWN',
	});
	return c.json({
		code: 500,
		error: 'internal_error',
		message: 'Internal server error',
	}, 500);
}

async function handleMcp(c) {
	const requestId = crypto.randomUUID();
	c.set('aiRequestId', requestId);
	c.header('Cache-Control', 'no-store, private');
	c.header('Pragma', 'no-cache');
	c.header('X-Content-Type-Options', 'nosniff');
	c.header('X-Request-Id', requestId);

	let auth;
	try {
		const plaintext = aiAccessService.parseBearer(c);
		auth = await aiAccessService.authenticateToken(c, plaintext, {
			action: 'mcp.request',
			channel: aiAccessConst.auditChannel.MCP,
		});
	} catch (error) {
		return authErrorResponse(c, error);
	}

	const server = createAiMailboxMcpServer(c, auth);
	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	});

	try {
		await server.connect(transport);
		const response = await transport.handleRequest(c.req.raw);
		return withBoundaryHeaders(response, requestId);
	} catch (error) {
		console.error('[ai-mailbox-mcp] request failed', {
			name: error?.name || 'Error',
			code: error?.code || 'UNKNOWN',
		});
		return c.json({
			jsonrpc: '2.0',
			error: { code: -32603, message: 'Internal server error' },
			id: null,
		}, 500);
	} finally {
		// 无状态模式：连接、请求与响应在本次调用内闭合，不保留会话或流。
		await server.close().catch(() => {});
	}
}

app.all(BASE, handleMcp);
app.all(`${BASE}/`, handleMcp);
