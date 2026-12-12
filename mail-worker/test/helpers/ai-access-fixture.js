/**
 * [INPUT]: 依赖 better-sqlite3、test-db 的 D1 适配器、ai-access-schema 的迁移与 aiAccessService。
 * [OUTPUT]: 导出 serviceContext、createAiAccessFixture、issueToken、authenticateWithToken，供 REST 与 MCP 边界测试共用。
 * [POS]: 外部 AI 测试的唯一夹具。夹具数据覆盖两个用户、三个邮箱、跨邮箱邮件与附件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import Database from 'better-sqlite3';
import { vi } from 'vitest';

import { createD1Adapter } from './test-db';
import { migrateAiAccessSchema } from '../../src/init/ai-access-schema.js';
import aiAccessService from '../../src/service/ai-access-service.js';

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

export function serviceContext(env, { headers = {}, query = {}, params = {}, body } = {}) {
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

export async function createAiAccessFixture() {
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

export async function issueToken(env, overrides = {}) {
	return await aiAccessService.createToken(serviceContext(env), {
		name: 'Dollar',
		mailboxes: ['dollar@charcoalgo.com'],
		permissions: ['mail:read', 'draft:write', 'mail:send'],
		createdBy: 1,
		...overrides,
	});
}

export async function authenticateWithToken(env, token, permission = null) {
	return await aiAccessService.authenticate(
		serviceContext(env, { headers: { authorization: `Bearer ${token}` } }),
		{ action: 'test', permission },
	);
}
