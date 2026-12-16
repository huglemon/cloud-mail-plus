/**
 * [INPUT]: 依赖 D1/Drizzle 的 account、ai_access_token、ai_access_token_mailbox、ai_access_audit、ai_access_idempotency 表；依赖 aiAccessConst、AiAccessError、verifyUtils。
 * [OUTPUT]: 导出 aiAccessService：令牌创建/列表/撤销/删除、可管理邮箱更新、Bearer 解析与认证、权限断言、邮箱作用域解析、限流与审计写入。
 * [POS]: 外部 AI 边界的唯一鉴权入口。HTTP 层不得自行解析令牌；所有越权判断必须经过 resolveMailbox、authenticate 或 assertPermission。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import orm from '../entity/orm';
import account from '../entity/account';
import { aiAccessToken, aiAccessTokenMailbox } from '../entity/ai-access-token';
import { aiAccessAudit } from '../entity/ai-access-audit';
import { aiAccessIdempotency } from '../entity/ai-access-idempotency';
import { and, asc, desc, eq, inArray, isNull, like, lt, or, sql } from 'drizzle-orm';
import AiAccessError from '../error/ai-access-error';
import { aiAccessConst } from '../const/ai-access-const';
import { isDel } from '../const/entity-const';
import verifyUtils from '../utils/verify-utils';

const encoder = new TextEncoder();
const TOKEN_PREFIX = 'cmai_';
const LAST_USED_THROTTLE_MS = 5 * 60 * 1000;

function utcNow() {
	return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

function randomToken() {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	const encoded = btoa(binary).replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
	return `${TOKEN_PREFIX}${encoded}`;
}

async function sha256Hex(value) {
	const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
	return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function parsePermissions(raw) {
	try {
		const value = JSON.parse(raw || '[]');
		if (!Array.isArray(value)) return [];
		return [...new Set(value.filter(item => aiAccessConst.allowedPermissions.includes(item)))];
	} catch {
		return [];
	}
}

function normalizePermissions(input) {
	if (input == null) return [...aiAccessConst.defaultPermissions];
	if (!Array.isArray(input) || input.length === 0) {
		throw new AiAccessError('invalid_permission', 'permissions must be a non-empty array', 400);
	}
	const permissions = [...new Set(input.map(item => String(item).trim()))];
	const unknown = permissions.filter(item => !aiAccessConst.allowedPermissions.includes(item));
	if (unknown.length > 0) {
		throw new AiAccessError('invalid_permission', `Unknown permission: ${unknown.join(', ')}`, 400);
	}
	return permissions;
}

function normalizeExpiresAt(value) {
	if (value == null || value === '') return null;
	const text = String(value).trim();
	let date;
	if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
		date = new Date(`${text}T23:59:59.000Z`);
	} else {
		date = new Date(text);
	}
	if (Number.isNaN(date.getTime())) {
		throw new AiAccessError('invalid_expiry', 'expiresAt must be an ISO 8601 date or datetime', 400);
	}
	if (date.getTime() <= Date.now()) {
		throw new AiAccessError('invalid_expiry', 'expiresAt must be in the future', 400);
	}
	return date.toISOString().slice(0, 19).replace('T', ' ');
}

function normalizeRateLimit(value) {
	if (value == null || value === '') return aiAccessConst.defaultRateLimitPerMinute;
	const number = Number(value);
	if (!Number.isInteger(number) || number < 1 || number > aiAccessConst.maxRateLimitPerMinute) {
		throw new AiAccessError(
			'invalid_request',
			`rateLimitPerMinute must be an integer between 1 and ${aiAccessConst.maxRateLimitPerMinute}`,
			400,
		);
	}
	return number;
}

async function loadActiveMailboxes(c, addresses) {
	const normalized = [...new Set(addresses.map(item => String(item).trim().toLowerCase()))];
	if (normalized.length === 0) {
		throw new AiAccessError('mailbox_required', 'At least one mailbox is required', 400);
	}
	if (normalized.length > aiAccessConst.maxMailboxesPerToken) {
		throw new AiAccessError(
			'invalid_request',
			`At most ${aiAccessConst.maxMailboxesPerToken} mailboxes per token`,
			400,
		);
	}
	const invalid = normalized.filter(item => !verifyUtils.isEmail(item));
	if (invalid.length > 0) {
		throw new AiAccessError('invalid_recipient', `Invalid mailbox address: ${invalid.join(', ')}`, 400);
	}

	const rows = await orm(c).select({
		accountId: account.accountId,
		email: account.email,
		name: account.name,
		userId: account.userId,
	}).from(account).where(and(
		eq(account.isDel, isDel.NORMAL),
		or(...normalized.map(address => sql`lower(${account.email}) = ${address}`)),
	)).all();

	const found = new Map(rows.map(row => [row.email.toLowerCase(), row]));
	const missing = normalized.filter(address => !found.has(address));
	if (missing.length > 0) {
		throw new AiAccessError('mailbox_not_found', `Mailbox not found: ${missing.join(', ')}`, 400);
	}
	return normalized.map(address => found.get(address));
}

function toPublicToken(row, mailboxes) {
	return {
		id: row.tokenId,
		name: row.name,
		prefix: row.tokenPrefix,
		mailboxes: mailboxes.map(item => ({ accountId: item.accountId, address: item.email })),
		permissions: parsePermissions(row.permissions),
		rateLimitPerMinute: row.rateLimitPerMinute,
		expiresAt: row.expiresAt || null,
		revokedAt: row.revokedAt || null,
		revoked: Boolean(row.revokedAt),
		expired: Boolean(row.expiresAt && row.expiresAt <= utcNow()),
		lastUsedAt: row.lastUsedAt || null,
		createdBy: row.createdBy,
		createTime: row.createTime,
	};
}

const aiAccessService = {

	async createToken(c, { name, mailboxes, permissions, expiresAt, rateLimitPerMinute, createdBy }) {
		const tokenName = String(name || '').trim();
		if (!tokenName || tokenName.length > aiAccessConst.maxTokenNameLength) {
			throw new AiAccessError(
				'invalid_request',
				`name is required and must be at most ${aiAccessConst.maxTokenNameLength} characters`,
				400,
			);
		}
		if (!Array.isArray(mailboxes)) {
			throw new AiAccessError('mailbox_required', 'mailboxes must be an array of addresses', 400);
		}

		const resolvedMailboxes = await loadActiveMailboxes(c, mailboxes);
		const resolvedPermissions = normalizePermissions(permissions);
		const resolvedExpiry = normalizeExpiresAt(expiresAt);
		const resolvedRateLimit = normalizeRateLimit(rateLimitPerMinute);

		const plaintext = randomToken();
		const tokenHash = await sha256Hex(plaintext);
		const tokenPrefix = plaintext.slice(0, 16);

		const inserted = await orm(c).insert(aiAccessToken).values({
			name: tokenName,
			tokenHash,
			tokenPrefix,
			permissions: JSON.stringify(resolvedPermissions),
			rateLimitPerMinute: resolvedRateLimit,
			expiresAt: resolvedExpiry,
			createdBy,
		}).returning({ tokenId: aiAccessToken.tokenId }).get();

		try {
			await orm(c).insert(aiAccessTokenMailbox).values(resolvedMailboxes.map(mailbox => ({
				tokenId: inserted.tokenId,
				accountId: mailbox.accountId,
				email: mailbox.email,
				userId: mailbox.userId,
			}))).run();
		} catch (error) {
			await orm(c).delete(aiAccessToken).where(eq(aiAccessToken.tokenId, inserted.tokenId)).run();
			throw error;
		}

		const record = await this.getToken(c, inserted.tokenId);
		return { token: plaintext, record };
	},

	async listTokens(c) {
		const tokens = await orm(c).select().from(aiAccessToken)
			.orderBy(desc(aiAccessToken.tokenId)).all();
		if (tokens.length === 0) return [];

		const bindings = await orm(c).select().from(aiAccessTokenMailbox)
			.where(inArray(aiAccessTokenMailbox.tokenId, tokens.map(row => row.tokenId))).all();
		const byToken = new Map();
		for (const binding of bindings) {
			if (!byToken.has(binding.tokenId)) byToken.set(binding.tokenId, []);
			byToken.get(binding.tokenId).push(binding);
		}
		return tokens.map(row => toPublicToken(row, byToken.get(row.tokenId) || []));
	},

	async getToken(c, tokenId) {
		const row = await orm(c).select().from(aiAccessToken)
			.where(eq(aiAccessToken.tokenId, tokenId)).get();
		if (!row) return null;
		const bindings = await orm(c).select().from(aiAccessTokenMailbox)
			.where(eq(aiAccessTokenMailbox.tokenId, tokenId)).all();
		return toPublicToken(row, bindings);
	},

	async revokeToken(c, tokenId) {
		const row = await orm(c).select().from(aiAccessToken)
			.where(eq(aiAccessToken.tokenId, tokenId)).get();
		if (!row) {
			throw new AiAccessError('token_not_found', 'Token not found', 404);
		}
		if (!row.revokedAt) {
			await orm(c).update(aiAccessToken)
				.set({ revokedAt: utcNow() })
				.where(eq(aiAccessToken.tokenId, tokenId)).run();
		}
		return await this.getToken(c, tokenId);
	},

	async updateTokenMailboxes(c, tokenId, mailboxes) {
		const row = await orm(c).select().from(aiAccessToken)
			.where(eq(aiAccessToken.tokenId, tokenId)).get();
		if (!row) {
			throw new AiAccessError('token_not_found', 'Token not found', 404);
		}
		if (row.revokedAt) {
			throw new AiAccessError('token_not_editable', 'Revoked tokens cannot be modified', 409);
		}
		if (!Array.isArray(mailboxes)) {
			throw new AiAccessError('mailbox_required', 'mailboxes must be an array of addresses', 400);
		}

		const resolved = await loadActiveMailboxes(c, mailboxes);
		const previous = await orm(c).select().from(aiAccessTokenMailbox)
			.where(eq(aiAccessTokenMailbox.tokenId, tokenId)).all();

		await orm(c).delete(aiAccessTokenMailbox)
			.where(eq(aiAccessTokenMailbox.tokenId, tokenId)).run();
		try {
			await orm(c).insert(aiAccessTokenMailbox).values(resolved.map(mailbox => ({
				tokenId,
				accountId: mailbox.accountId,
				email: mailbox.email,
				userId: mailbox.userId,
			}))).run();
		} catch (error) {
			try {
				if (previous.length > 0) {
					await orm(c).insert(aiAccessTokenMailbox).values(previous.map(binding => ({
						tokenId: binding.tokenId,
						accountId: binding.accountId,
						email: binding.email,
						userId: binding.userId,
					}))).run();
				}
			} catch (restoreError) {
				console.error('[ai-access] mailbox restore failed', {
					code: restoreError?.code || 'UNKNOWN',
				});
			}
			throw error;
		}

		return await this.getToken(c, tokenId);
	},

	async deleteToken(c, tokenId) {
		const row = await orm(c).select().from(aiAccessToken)
			.where(eq(aiAccessToken.tokenId, tokenId)).get();
		if (!row) {
			throw new AiAccessError('token_not_found', 'Token not found', 404);
		}

		// 删除令牌、邮箱绑定与发送幂等账本；审计记录保留在 ai_access_audit。
		await orm(c).delete(aiAccessTokenMailbox)
			.where(eq(aiAccessTokenMailbox.tokenId, tokenId)).run();
		await orm(c).delete(aiAccessIdempotency)
			.where(eq(aiAccessIdempotency.tokenId, tokenId)).run();
		await orm(c).delete(aiAccessToken)
			.where(eq(aiAccessToken.tokenId, tokenId)).run();

		return { id: tokenId, deleted: true };
	},

	parseBearer(c) {
		const header = String(c.req.header('Authorization') || '').trim();
		const match = /^Bearer\s+(.+)$/i.exec(header);
		if (!match) {
			throw new AiAccessError('missing_token', 'Authorization: Bearer <token> is required', 401);
		}
		const plaintext = match[1].trim();
		if (!plaintext.startsWith(TOKEN_PREFIX) || plaintext.length > 200) {
			throw new AiAccessError('invalid_token', 'Invalid access token', 401);
		}
		return plaintext;
	},

	async authenticateToken(c, plaintext, {
		action,
		touch = true,
		channel = aiAccessConst.auditChannel.REST,
	} = {}) {
		const tokenHash = await sha256Hex(plaintext);
		const row = await orm(c).select().from(aiAccessToken)
			.where(eq(aiAccessToken.tokenHash, tokenHash)).get();
		if (!row) {
			throw new AiAccessError('invalid_token', 'Invalid access token', 401);
		}

		const now = utcNow();
		if (row.revokedAt) {
			await this.audit(c, { tokenRow: row }, {
				action, channel, result: aiAccessConst.auditResult.DENIED, errorCode: 'token_revoked',
			});
			throw new AiAccessError('token_revoked', 'Access token has been revoked', 401);
		}
		if (row.expiresAt && row.expiresAt <= now) {
			await this.audit(c, { tokenRow: row }, {
				action, channel, result: aiAccessConst.auditResult.DENIED, errorCode: 'token_expired',
			});
			throw new AiAccessError('token_expired', 'Access token has expired', 401);
		}

		const mailboxes = await this.loadTokenMailboxes(c, row.tokenId);
		if (mailboxes.length === 0) {
			await this.audit(c, { tokenRow: row }, {
				action, channel, result: aiAccessConst.auditResult.DENIED, errorCode: 'no_mailbox_access',
			});
			throw new AiAccessError('no_mailbox_access', 'No accessible mailbox remains for this token', 403);
		}

		const rate = await this.consumeRateLimit(c, row).catch(async error => {
			await this.audit(c, { tokenRow: row }, {
				action,
				channel,
				result: aiAccessConst.auditResult.DENIED,
				errorCode: error?.error || 'rate_limited',
			});
			throw error;
		});

		if (touch) await this.touchLastUsed(c, row);

		return {
			tokenRow: row,
			tokenId: row.tokenId,
			tokenPrefix: row.tokenPrefix,
			name: row.name,
			permissions: parsePermissions(row.permissions),
			mailboxes,
			rate,
		};
	},

	async assertPermission(c, auth, permission, {
		action,
		channel = aiAccessConst.auditChannel.REST,
		audit = true,
	} = {}) {
		if (auth.permissions.includes(permission)) return;
		if (audit) {
			await this.audit(c, auth, {
				action,
				channel,
				result: aiAccessConst.auditResult.DENIED,
				errorCode: 'insufficient_permission',
			});
		}
		throw new AiAccessError(
			'insufficient_permission',
			`This token does not grant ${permission}`,
			403,
		);
	},

	async authenticate(c, {
		action,
		permission = null,
		touch = true,
		channel = aiAccessConst.auditChannel.REST,
	} = {}) {
		const plaintext = this.parseBearer(c);
		const auth = await this.authenticateToken(c, plaintext, { action, touch, channel });
		if (permission) await this.assertPermission(c, auth, permission, { action, channel });
		return auth;
	},

	async loadTokenMailboxes(c, tokenId) {
		const bindings = await orm(c).select().from(aiAccessTokenMailbox)
			.where(eq(aiAccessTokenMailbox.tokenId, tokenId)).all();
		if (bindings.length === 0) return [];

		const accounts = await orm(c).select({
			accountId: account.accountId,
			email: account.email,
			name: account.name,
			userId: account.userId,
		}).from(account).where(and(
			inArray(account.accountId, bindings.map(item => item.accountId)),
			eq(account.isDel, isDel.NORMAL),
		)).all();
		const byId = new Map(accounts.map(row => [row.accountId, row]));

		const result = [];
		for (const binding of bindings) {
			const current = byId.get(binding.accountId);
			// 绑定的是具体邮箱与创建时的所有者；邮箱删除、改名或转移后令牌自动失效。
			if (!current) continue;
			if (current.userId !== binding.userId) continue;
			if (current.email.toLowerCase() !== binding.email.toLowerCase()) continue;
			result.push(current);
		}
		return result;
	},

	resolveMailbox(auth, requested) {
		const value = requested == null ? '' : String(requested).trim();
		if (!value) {
			if (auth.mailboxes.length === 1) return auth.mailboxes[0];
			throw new AiAccessError('mailbox_required', 'mailbox is required when the token grants multiple mailboxes', 400);
		}
		const normalized = value.toLowerCase();
		const mailbox = auth.mailboxes.find(item =>
			item.email.toLowerCase() === normalized || String(item.accountId) === value);
		if (!mailbox) {
			throw new AiAccessError('mailbox_forbidden', 'This mailbox is not in the token scope', 403);
		}
		return mailbox;
	},

	async consumeRateLimit(c, tokenRow) {
		if (!c.env.kv) {
			return { limit: tokenRow.rateLimitPerMinute, remaining: null };
		}
		const minute = Math.floor(Date.now() / 60000);
		const key = `ai-access:rate:${tokenRow.tokenId}:${minute}`;
		try {
			const current = Number(await c.env.kv.get(key)) || 0;
			if (current >= tokenRow.rateLimitPerMinute) {
				throw new AiAccessError('rate_limited', 'Rate limit exceeded', 429, { retryAfter: 60 });
			}
			await c.env.kv.put(key, String(current + 1), { expirationTtl: 120 });
			return {
				limit: tokenRow.rateLimitPerMinute,
				remaining: Math.max(0, tokenRow.rateLimitPerMinute - current - 1),
			};
		} catch (error) {
			if (error instanceof AiAccessError) throw error;
			// KV 故障不得把只读接口变成不可用；限流退化为关闭并留下告警。
			console.warn('[ai-access] rate limit unavailable', { code: error?.code || 'UNKNOWN' });
			return { limit: tokenRow.rateLimitPerMinute, remaining: null };
		}
	},

	async touchLastUsed(c, tokenRow) {
		try {
			const cutoff = new Date(Date.now() - LAST_USED_THROTTLE_MS)
				.toISOString().slice(0, 19).replace('T', ' ');
			await orm(c).update(aiAccessToken)
				.set({ lastUsedAt: utcNow() })
				.where(and(
					eq(aiAccessToken.tokenId, tokenRow.tokenId),
					or(isNull(aiAccessToken.lastUsedAt), lt(aiAccessToken.lastUsedAt, cutoff)),
				)).run();
		} catch (error) {
			console.warn('[ai-access] last-used update failed', { code: error?.code || 'UNKNOWN' });
		}
	},

	async audit(c, auth, {
		action,
		mailbox,
		accountId,
		emailId,
		result,
		errorCode,
		detail,
		channel = aiAccessConst.auditChannel.REST,
	} = {}) {
		const tokenRow = auth?.tokenRow;
		if (!tokenRow) return;
		const mailboxEmail = typeof mailbox === 'string' ? mailbox : mailbox?.email;
		const mailboxAccountId = mailbox && typeof mailbox === 'object' ? mailbox.accountId : null;
		try {
			await orm(c).insert(aiAccessAudit).values({
				tokenId: tokenRow.tokenId,
				tokenPrefix: tokenRow.tokenPrefix,
				action: action || 'unknown',
				channel: channel === aiAccessConst.auditChannel.MCP
					? aiAccessConst.auditChannel.MCP
					: aiAccessConst.auditChannel.REST,
				accountId: accountId ?? mailboxAccountId ?? null,
				mailbox: mailboxEmail ?? null,
				emailId: emailId ?? null,
				result,
				errorCode: errorCode || '',
				requestId: String(c.get?.('aiRequestId') || ''),
				detail: detail ? JSON.stringify(detail).slice(0, 1000) : '',
			}).run();
		} catch (error) {
			// 审计失败不得泄露正文或令牌；只保留内部错误码。
			console.error('[ai-access] audit write failed', { code: error?.code || 'UNKNOWN' });
		}
	},

	async listAudit(c, { tokenId, limit = 50, cursor } = {}) {
		const pageSize = Math.min(100, Math.max(1, Number(limit) || 50));
		const conditions = [eq(aiAccessAudit.tokenId, tokenId)];
		if (cursor) {
			const cursorId = Number(cursor);
			if (!Number.isInteger(cursorId) || cursorId <= 0) {
				throw new AiAccessError('invalid_cursor', 'cursor must be a positive audit id', 400);
			}
			conditions.push(lt(aiAccessAudit.auditId, cursorId));
		}
		const rows = await orm(c).select().from(aiAccessAudit)
			.where(and(...conditions))
			.orderBy(desc(aiAccessAudit.auditId))
			.limit(pageSize + 1).all();
		const hasMore = rows.length > pageSize;
		const page = rows.slice(0, pageSize);
		return {
			items: page.map(row => ({
				auditId: row.auditId,
				tokenId: row.tokenId,
				tokenPrefix: row.tokenPrefix,
				action: row.action,
				channel: row.channel || aiAccessConst.auditChannel.REST,
				accountId: row.accountId,
				mailbox: row.mailbox,
				emailId: row.emailId,
				result: row.result,
				errorCode: row.errorCode || null,
				requestId: row.requestId || null,
				detail: row.detail || null,
				createTime: row.createTime,
			})),
			nextCursor: hasMore ? page[page.length - 1].auditId : null,
		};
	},

	async listAdminMailboxes(c, { q, limit = 200 } = {}) {
		const pageSize = Math.min(500, Math.max(1, Number(limit) || 200));
		const conditions = [eq(account.isDel, isDel.NORMAL)];
		if (q) conditions.push(like(account.email, `%${String(q).trim()}%`));
		return await orm(c).select({
			accountId: account.accountId,
			email: account.email,
			name: account.name,
			userId: account.userId,
		}).from(account).where(and(...conditions))
			.orderBy(asc(account.email)).limit(pageSize).all();
	},

	verifyAdmin(c) {
		const user = c.get?.('user');
		if (!c.env.admin || !user || user.email !== c.env.admin) {
			throw new AiAccessError('admin_required', 'Administrator access required', 403);
		}
		return user;
	},

	sha256Hex,
	utcNow,
};

export default aiAccessService;
