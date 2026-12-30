/**
 * [INPUT]: 依赖 accountService、内存 SQLite 与 D1 适配器。
 * [OUTPUT]: 验证邮箱置顶、排序、游标分页、搜索与用户隔离。
 * [POS]: account/list 与 setAsTop 服务层回归测试。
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

	describe('setAsTop', () => {
		beforeEach(() => {
			sqlite.exec(`
				CREATE TABLE user (user_id INTEGER PRIMARY KEY, email TEXT, is_del INTEGER);
				INSERT INTO user VALUES (7, 'z@a.test', 0);
				UPDATE account SET sort = 10 WHERE account_id = 1;
			`);
		});

		function sorts() {
			return sqlite.prepare('SELECT sort FROM account ORDER BY account_id').pluck().all();
		}

		it('旧请求默认置顶，重复置顶不改变优先级，主邮箱始终在前', async () => {
			await accountService.setAsTop(c, { accountId: '3' }, 7);
			expect(sorts()).toEqual([11, 9, 10, 9, 10, 10]);
			await accountService.setAsTop(c, { accountId: 3, pinned: true }, 7);
			await accountService.setAsTop(c, { accountId: 2, pinned: true }, 7);
			expect(sorts()).toEqual([11, 9, 10, 9, 10, 10]);
		});

		it('首次置顶分配主邮箱和目标邮箱的排序值', async () => {
			sqlite.exec('UPDATE account SET sort = 0 WHERE user_id = 7 AND is_del = 0');
			await accountService.setAsTop(c, { accountId: 4, pinned: true }, 7);
			expect(sorts()).toEqual([2, 0, 0, 1, 10, 10]);
		});

		it('重复取消只清零目标邮箱，按默认排序回到普通邮箱区', async () => {
			const params = { accountId: 2, pinned: false };
			await accountService.setAsTop(c, params, 7);
			await accountService.setAsTop(c, params, 7);
			expect(sorts()).toEqual([10, 0, 0, 9, 10, 10]);
			const rows = await accountService.list(c, { size: 4 }, 7);
			expect(rows.map(row => row.accountId)).toEqual([1, 4, 2, 3]);
		});

		it.each([1, 5, 6, 99])('拒绝修改主邮箱、其他用户、软删除或不存在的邮箱 %i', async accountId => {
			const before = sorts();
			for (const pinned of [true, false]) {
				await expect(accountService.setAsTop(c, { accountId, pinned }, 7)).rejects.toMatchObject({ code: 404 });
			}
			expect(sorts()).toEqual(before);
		});

		it('拒绝字符串布尔值，避免误置顶', async () => {
			const before = sorts();
			await expect(accountService.setAsTop(c, { accountId: 3, pinned: 'false' }, 7)).rejects.toMatchObject({ code: 400 });
			expect(sorts()).toEqual(before);
		});
	});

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
