/**
 * [INPUT]: 依赖 accountService、内存 SQLite 与 D1 适配器。
 * [OUTPUT]: 验证邮箱排序、游标分页、搜索与用户隔离。
 * [POS]: account/list 服务层回归测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import accountService from '../src/service/account-service';
import { createProvisioningTestDb } from './helpers/test-db';

describe('accountService.list', () => {
	let sqlite;
	let c;
	beforeEach(() => {
		const fixture = createProvisioningTestDb();
		sqlite = fixture.sqlite;
		c = { env: { db: fixture.d1 } };
		sqlite.exec(`
			ALTER TABLE account ADD COLUMN name TEXT DEFAULT '';
			ALTER TABLE account ADD COLUMN latest_email_time TEXT;
			ALTER TABLE account ADD COLUMN all_receive INTEGER DEFAULT 0;
			ALTER TABLE account ADD COLUMN forward_email TEXT DEFAULT '';
			ALTER TABLE account ADD COLUMN forward_enabled INTEGER DEFAULT 0;
			ALTER TABLE account ADD COLUMN sort INTEGER DEFAULT 0;
			CREATE TABLE mail_principal_link (account_id INTEGER PRIMARY KEY, actual_state TEXT);
			INSERT INTO mail_principal_link VALUES (2, 'ACTIVE');
			INSERT INTO account (account_id, user_id, email, sort, is_del) VALUES
				(1, 7, 'Z@a.test', 0, 0),
				(2, 7, 'b@B.test', 9, 0),
				(3, 7, 'a@A.test', 0, 0),
				(4, 7, 'c_%@a.test', 9, 0),
				(5, 8, 'other@a.test', 10, 0),
				(6, 7, 'deleted@a.test', 10, 1);
		`);
	});
	afterEach(() => sqlite.close());

	it.each([
		['default', [2, 4, 1, 3]],
		['unknown', [2, 4, 1, 3]],
		['emailAsc', [3, 2, 4, 1]],
		['emailDesc', [1, 4, 2, 3]],
		['domain', [3, 4, 1, 2]],
		['newest', [4, 3, 2, 1]],
	])('%s 每次取一条，跨页不重不漏', async (order, expected) => {
		const params = { order, size: '1' };
		for (const id of expected) {
			const rows = await accountService.list(c, params, 7);
			expect(rows.map(row => row.accountId)).toEqual([id]);
			const [last] = rows;
			Object.assign(params, {
				accountId: String(last.accountId), lastSort: String(last.sort), lastValue: last.email,
			});
		}
		expect(await accountService.list(c, params, 7)).toEqual([]);
	});

	it('旧参数保留置顶顺序和邮箱访问状态', async () => {
		const rows = await accountService.list(c, { size: 1 }, 7);
		expect(rows[0]).toMatchObject({ accountId: 2, mailAccessStatus: 'AVAILABLE' });
		const next = await accountService.list(c, { size: 2, accountId: 2, lastSort: 9 }, 7);
		expect(next.map(row => row.accountId)).toEqual([4, 1]);
	});

	it.each([
		[' A.TeSt ', [3, 4, 1]],
		['z@A', [1]],
		['%', [4]],
		['_', [4]],
		["' OR 1=1 --", []],
	])('按字面搜索 %s，先过滤再分页', async (keyword, expected) => {
		const rows = await accountService.list(c, { order: 'emailAsc', keyword, size: 3 }, 7);
		expect(rows.map(row => row.accountId)).toEqual(expected);
	});
});
