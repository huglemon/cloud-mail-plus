import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import accountService from '../../src/service/account-service';
import userService from '../../src/service/user-service';
import { createD1Adapter } from '../helpers/test-db';

function source(relativePath) {
	return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

function createSecurityContext() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE user (
			user_id INTEGER PRIMARY KEY AUTOINCREMENT,
			email TEXT NOT NULL,
			type INTEGER NOT NULL DEFAULT 1,
			password TEXT NOT NULL,
			salt TEXT NOT NULL,
			status INTEGER NOT NULL DEFAULT 0,
			create_time TEXT DEFAULT CURRENT_TIMESTAMP,
			active_time TEXT,
			create_ip TEXT,
			active_ip TEXT,
			os TEXT,
			browser TEXT,
			device TEXT,
			sort TEXT DEFAULT 0,
			send_count TEXT DEFAULT 0,
			forward_count INTEGER NOT NULL DEFAULT 0,
			reg_key_id INTEGER NOT NULL DEFAULT 0,
			agent_enabled INTEGER NOT NULL DEFAULT 0,
			agent_auto_draft INTEGER NOT NULL DEFAULT 0,
			agent_persona TEXT NOT NULL DEFAULT '',
			is_del INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE account (
			account_id INTEGER PRIMARY KEY AUTOINCREMENT,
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
		CREATE TABLE mail_principal_link (
			account_id INTEGER PRIMARY KEY,
			stalwart_principal_id TEXT UNIQUE,
			desired_state TEXT NOT NULL,
			actual_state TEXT NOT NULL,
			generation INTEGER NOT NULL DEFAULT 1,
			credential_version INTEGER NOT NULL DEFAULT 0,
			last_error TEXT NOT NULL DEFAULT '',
			retry_at TEXT,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		);
		CREATE TABLE provisioning_job (
			job_id TEXT PRIMARY KEY,
			account_id INTEGER NOT NULL,
			action TEXT NOT NULL,
			generation INTEGER NOT NULL,
			idempotency_key TEXT NOT NULL UNIQUE,
			status TEXT NOT NULL,
			attempts INTEGER NOT NULL DEFAULT 0,
			next_attempt_at TEXT,
			last_error TEXT NOT NULL DEFAULT '',
			claim_token TEXT,
			lease_until TEXT,
			create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			update_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			completed_time TEXT
		);
		CREATE UNIQUE INDEX idx_provisioning_job_one_active
			ON provisioning_job(account_id, generation)
			WHERE status IN ('PENDING', 'RUNNING', 'RETRY_WAIT');
	`);

	const deletedKeys = [];
	const c = {
		env: {
			admin: 'admin@charcoalgo.com',
			db: createD1Adapter(sqlite),
			kv: {
				delete: vi.fn(async key => deletedKeys.push(key)),
			},
		},
	};
	return { c, deletedKeys, sqlite };
}

function insertUser(sqlite, { userId, email, isDel = 0 }) {
	sqlite.prepare(`
		INSERT INTO user (user_id, email, password, salt, is_del)
		VALUES (?, ?, 'old-hash', 'old-salt', ?)
	`).run(userId, email, isDel);
}

describe.sequential('账户权限与会话安全', () => {
	let fixture;

	beforeEach(() => {
		fixture = createSecurityContext();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		fixture.sqlite.close();
	});

	it('将恢复接口明确绑定到 user:delete 权限', () => {
		const security = source('../../src/security/security.js');
		expect(security).toMatch(/requirePerms[\s\S]*['"]\/user\/restore['"]/);
		expect(security).toMatch(/['"]user:delete['"]\s*:\s*\[[^\]]*['"]\/user\/restore['"]/);
	});

	it('等待角色查询完成后再判断角色是否存在', () => {
		const users = source('../../src/service/user-service.js');
		const regKeys = source('../../src/service/reg-key-service.js');
		expect(users).toMatch(/const role = await roleService\.selectById\(c, type\)/);
		expect(regKeys).toMatch(/const roleRow = await roleService\.selectById\(c, roleId\)/);
	});

	it.each([undefined, null, 123456, '', 'short', 'x'.repeat(129)])(
		'拒绝不符合 6-128 字符约束的密码：%s',
		async password => {
			await expect(userService.resetPassword(fixture.c, { password }, 1)).rejects.toThrow();
			expect(fixture.c.env.kv.delete).not.toHaveBeenCalled();
		},
	);

	it('修改密码后撤销该用户的全部 KV 会话', async () => {
		insertUser(fixture.sqlite, { userId: 7, email: 'owner@charcoalgo.com' });

		await userService.resetPassword(fixture.c, { password: 'new-secure-password' }, 7);

		expect(fixture.c.env.kv.delete).toHaveBeenCalledWith('auth-uid:7');
		expect(fixture.sqlite.prepare('SELECT password FROM user WHERE user_id = 7').get().password)
			.not.toBe('old-hash');
	});

	it('只接受数值化后的 0/1 状态，并在禁用时撤销会话', async () => {
		insertUser(fixture.sqlite, { userId: 8, email: 'status@charcoalgo.com' });

		await userService.setStatus(fixture.c, { userId: 8, status: '1' });
		expect(fixture.sqlite.prepare('SELECT status FROM user WHERE user_id = 8').get().status).toBe(1);
		expect(fixture.c.env.kv.delete).toHaveBeenCalledWith('auth-uid:8');

		await expect(userService.setStatus(fixture.c, { userId: 8, status: 2 })).rejects.toThrow('Invalid user status');
		await expect(userService.setStatus(fixture.c, { userId: 8, status: null })).rejects.toThrow('Invalid user status');
	});

	it('请求删除用户后保留 tombstone 并逐个撤销 KV 会话', async () => {
		insertUser(fixture.sqlite, { userId: 10, email: 'one@charcoalgo.com' });
		insertUser(fixture.sqlite, { userId: 11, email: 'two@charcoalgo.com' });
		await userService.physicsDelete(fixture.c, { userIds: '10,11' });

		expect(fixture.deletedKeys).toEqual(expect.arrayContaining(['auth-uid:10', 'auth-uid:11']));
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM user WHERE is_del = 1').get().count).toBe(2);
	});

	it('拒绝永久删除用户主邮箱和管理员主邮箱', async () => {
		insertUser(fixture.sqlite, { userId: 1, email: 'admin@charcoalgo.com' });
		insertUser(fixture.sqlite, { userId: 2, email: 'owner@charcoalgo.com' });
		fixture.sqlite.prepare('INSERT INTO account (account_id, email, user_id) VALUES (1, ?, 2)')
			.run('owner@charcoalgo.com');
		fixture.sqlite.prepare('INSERT INTO account (account_id, email, user_id) VALUES (2, ?, 1)')
			.run('admin@charcoalgo.com');

		await expect(accountService.physicsDelete(fixture.c, { accountId: 1 }, 1)).rejects.toMatchObject({ code: 403 });
		await expect(accountService.physicsDelete(fixture.c, { accountId: 2 }, 1)).rejects.toMatchObject({ code: 403 });
	});

	it('只在 account 与 owner 都存在时删除附属邮箱', async () => {
		insertUser(fixture.sqlite, { userId: 1, email: 'admin@charcoalgo.com' });
		insertUser(fixture.sqlite, { userId: 2, email: 'owner@charcoalgo.com' });
		fixture.sqlite.prepare('INSERT INTO account (account_id, email, user_id) VALUES (3, ?, 2)')
			.run('alias@charcoalgo.com');
		fixture.sqlite.prepare(`
			INSERT INTO mail_principal_link (
				account_id, stalwart_principal_id, desired_state, actual_state, generation
			) VALUES (3, 'principal-3', 'ACTIVE', 'ACTIVE', 1)
		`).run();

		await accountService.physicsDelete(fixture.c, { accountId: 3 }, 1);

		expect(fixture.sqlite.prepare('SELECT is_del FROM account WHERE account_id = 3').get().is_del).toBe(1);
		expect(fixture.sqlite.prepare("SELECT action FROM provisioning_job WHERE account_id = 3").get().action)
			.toBe('DELETE');
		await expect(accountService.physicsDelete(fixture.c, { accountId: 999 }, 1)).rejects.toMatchObject({ code: 404 });
	});
});
