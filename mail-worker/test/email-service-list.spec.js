/**
 * [INPUT]: 依赖 ai-access-fixture 的内存 D1 夹具与 emailService.list。
 * [OUTPUT]: 验证邮箱星标隔离、发件箱草稿与收件分类的分页、计数和增量刷新。
 * [POS]: 邮件列表边界的回归测试；防止 SEND+SAVING 服务端草稿混入已发送列表。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAiAccessFixture } from './helpers/ai-access-fixture';
import emailService from '../src/service/email-service.js';

describe('emailService.list', () => {
	let fixture;

	beforeEach(async () => {
		fixture = await createAiAccessFixture();
		fixture.sqlite.exec(`
			CREATE TABLE star (
				star_id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
				user_id INTEGER NOT NULL,
				email_id INTEGER NOT NULL,
				create_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
			);
		`);
	});

	afterEach(() => {
		fixture.sqlite.close();
	});

	it('excludes SAVING server drafts when HTTP query parameters arrive as strings', async () => {
		const result = await emailService.list(fixture.c, {
			accountId: '11',
			allReceive: '0',
			emailId: '',
			timeSort: '0',
			size: '50',
			type: '1',
		}, 7);

		expect(result.list.map(row => row.emailId)).toEqual([103]);
		expect(result.total).toBe(1);
	});

	const inbox = { accountId: '11', allReceive: '0', type: '0', size: '50', timeSort: '0' };

	function seedInbox() {
		const insert = fixture.sqlite.prepare(`
			INSERT INTO email(email_id, user_id, account_id, send_email, subject, in_reply_to)
			VALUES (?, 7, 11, ?, ?, ?)
		`);
		insert.run(106, 'no-reply@website.test', 'New contact form submission', '');
		insert.run(107, 'notification@website.test', 'RFQ - 100 tons', '');
		insert.run(108, 'noreply@website.test', '新询盘通知', '');
		insert.run(109, 'no-reply@website.test', 'Your verification code', '');
		insert.run(110, 'news@brand.test', 'Summer sale: 20% off', '');
		insert.run(111, 'newsletter@brand.test', 'Weekly newsletter', '');
		insert.run(112, 'buyer@test.com', 'Re: Weekly newsletter', '<sent@test>');
		insert.run(113, 'customer@test.com', 'Something new', '');
		insert.run(114, 'service@bank.test', '安全提醒', '');
		insert.run(115, 'noreply@store.test', '限时优惠', '');
		insert.run(116, 'customer@test.com', null, '');
		fixture.sqlite.exec('UPDATE email SET is_del=1 WHERE email_id=114');
	}

	it('分类互斥且覆盖全部邮件，回复、表单、询盘和未知邮件留在主要', async () => {
		seedInbox();
		for (const [category, ids] of Object.entries({
			primary: [116,113,112,108,107,106,105,101],
			notifications: [109],
			promotions: [115,111,110],
		})) {
			const result = await emailService.list(fixture.c, { ...inbox, category }, 7);
			expect(result.list.map(item => item.emailId)).toEqual(ids);
			expect(result.total).toBe(ids.length);
			expect(result.latestEmail.emailId).toBe(ids[0]);
		}
		for (const category of [undefined, 'all', 'unknown']) {
			const result = await emailService.list(fixture.c, { ...inbox, category, allReceive: '1' }, 7);
			expect(result.total).toBe(12);
		}
	});

	it('分页、正序与增量轮询共用分类条件，空分类从零开始', async () => {
		const query = { ...inbox, category: 'promotions', size: '2' };
		const empty = await emailService.list(fixture.c, query, 7);
		expect(empty.latestEmail.emailId).toBe(0);
		seedInbox();
		const page = await emailService.list(fixture.c, { ...query, emailId: '111' }, 7);
		expect(page.list.map(row => row.emailId)).toEqual([110]);
		expect(page.total).toBe(3);
		const asc = await emailService.list(fixture.c, { ...query, timeSort: '1' }, 7);
		expect(asc.list.map(row => row.emailId)).toEqual([110,111]);
		const latest = await emailService.latest(fixture.c, { ...query, emailId: '110' }, 7);
		expect(latest.map(row => row.emailId)).toEqual([111,115]);
	});

	it('一次收到超过一页的通知时，增量游标不跳过较早邮件', async () => {
		const insert = fixture.sqlite.prepare(`
			INSERT INTO email(email_id, user_id, account_id, send_email, subject)
			VALUES (?, 7, 11, 'no-reply@system.test', 'Login')
		`);
		const ids = Array.from({ length: 23 }, (_, i) => 200 + i);
		ids.forEach(id => insert.run(id));
		const params = { ...inbox, category: 'notifications', emailId: 0 };
		const first = await emailService.latest(fixture.c, params, 7);
		const next = await emailService.latest(fixture.c, { ...params, emailId: first.at(-1).emailId }, 7);
		expect(first).toHaveLength(20);
		expect([...first, ...next].map(row => row.emailId)).toEqual(ids);
	});

	it('聚合模式下星标只显示当前邮箱自己的收发邮件，排除草稿与删除记录', async () => {
		fixture.sqlite.exec(`
			INSERT INTO account(account_id,user_id,email) VALUES (14,7,'second@test');
			INSERT INTO email(email_id,user_id,account_id,is_del) VALUES (106,7,14,0),(107,7,11,1);
			INSERT INTO star(email_id,user_id) VALUES (101,7),(102,8),(103,7),(104,7),(105,8),(106,7),(107,7);
		`);
		const query = { ...inbox, category: 'starred', allReceive: '1', size: '1' };
		const page = await emailService.list(fixture.c, query, 7);
		expect(page.total).toBe(2);
		expect(page.list[0]).toMatchObject({ emailId: 103, isStar: 1, type: 1 });
		expect(page.latestEmail.emailId).toBe(103);
		const next = await emailService.list(fixture.c, { ...query, emailId: 103 }, 7);
		expect(next.list.map(row => row.emailId)).toEqual([101]);
		const latest = await emailService.latest(fixture.c, { ...query, emailId: 0 }, 7);
		expect(latest.map(row => [row.emailId, row.isStar])).toEqual([[101,1],[103,1]]);
		const other = await emailService.list(fixture.c, { ...query, accountId: '14' }, 7);
		expect(other.list.map(row => row.emailId)).toEqual([106]);
		const foreign = await emailService.list(fixture.c, { ...query, accountId: '12' }, 7);
		expect(foreign.total).toBe(0);
		fixture.sqlite.exec('DELETE FROM star WHERE email_id=103');
		expect((await emailService.list(fixture.c, query, 7)).total).toBe(1);
	});

	it('跨页批量已读仅更新本人选中的未读收件，跳过删除、发件和其他用户', async () => {
		const insert = fixture.sqlite.prepare('INSERT INTO email(email_id,user_id,account_id) VALUES (?,7,11)');
		const ids = Array.from({ length: 120 }, (_, i) => 200 + i);
		ids.forEach(id => insert.run(id));
		fixture.sqlite.exec('UPDATE email SET is_del=1 WHERE email_id=200');
		await emailService.read(fixture.c, { emailIds: [...ids,102,103] }, 7);
		const read = fixture.sqlite.prepare('SELECT email_id FROM email WHERE unread=1 ORDER BY email_id').all();
		expect(read.map(row => row.email_id)).toEqual([105, ...ids.slice(1)]);
		await expect(emailService.read(fixture.c, { emailIds: [101,null] }, 7)).rejects.toMatchObject({code:400});
		expect(fixture.sqlite.prepare('SELECT unread FROM email WHERE email_id=101').get().unread).toBe(0);
	});
});
