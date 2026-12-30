/**
 * [INPUT]: 内存 D1 邮箱夹具与会话服务。
 * [OUTPUT]: 验证引用、投递别名、权限边界与纯文本读取。
 * [POS]: Webmail 会话查询回归测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { createAiAccessFixture } from './helpers/ai-access-fixture';
import { listThread, threadText } from '../src/service/email-thread-service';

import emailService from '../src/service/email-service';
import settingService from '../src/service/setting-service';
import userService from '../src/service/user-service';
import roleService from '../src/service/role-service';

let db, sqlite, c;
beforeEach(async () => {
	({ db, sqlite, c } = await createAiAccessFixture());
});
afterEach(() => {
	vi.restoreAllMocks();
	sqlite?.close();
});

it('从中间邮件双向查找，兼容裸标识、多引用、分支和环路', async () => {
	sqlite.exec(`
		UPDATE email SET in_reply_to='m105@example.com' WHERE email_id=101;
		UPDATE email SET relation='<gone@test>' || char(10) || '<m103@example.com>' WHERE email_id=105;
		INSERT INTO email(email_id,account_id,user_id,in_reply_to,create_time)
		VALUES (106,11,7,'m101@example.com','2026-11-05 10:00:00');
	`);
	const rows = await listThread(db, 7, 103);
	expect(rows.map(row => row.emailId)).toEqual([101,103,105,106]);
	expect(rows[0]).not.toHaveProperty('content');
});

it('隔离同主题、其他邮箱、其他用户、草稿和删除记录', async () => {
	sqlite.exec(`
		UPDATE email SET subject='Inquiry' WHERE email_id=105;
		UPDATE email SET relation='<m101@example.com>' WHERE email_id IN (102,104);
		INSERT INTO account(account_id,user_id,email) VALUES (14,7,'another@test');
		INSERT INTO email(account_id,user_id,in_reply_to,is_del)
		VALUES (14,7,'m101@example.com',0),(11,7,'m101@example.com',1),(11,8,'m101@example.com',0);
	`);
	expect((await listThread(db,7,101)).map(row => row.emailId)).toEqual([101,103]);
	expect(await listThread(db,7,102)).toEqual([]);
	expect(await threadText(db,7,104)).toBeNull();
	expect(await threadText(db,8,101)).toBeNull();
	sqlite.exec('UPDATE account SET is_del=1 WHERE account_id=11');
	expect(await listThread(db,7,101)).toEqual([]);
	expect(await threadText(db,7,101)).toBeNull();
});

it('匹配其他收件人的投递标识，HTML 邮件仅读取文本', async () => {
	sqlite.exec(`
		CREATE TABLE outbound_message_id(email_id INTEGER, provider_message_id TEXT);
		INSERT INTO outbound_message_id VALUES (103,'other@test');
		UPDATE email SET in_reply_to='<other@test>', text='', content='<p>Hello</p><script>bad()</script>' WHERE email_id=105;
	`);
	expect((await listThread(db,7,105)).map(row => row.emailId)).toEqual([101,103,105]);
	expect(await threadText(db,7,105)).toBe('Hello');
});

it('忽略引用头中的相同注释，保留缺失父信的同级回复', async () => {
	sqlite.exec(`
		UPDATE email SET in_reply_to='<missing@test> (original message)' WHERE email_id=101;
		UPDATE email SET in_reply_to='<other@test> (original message)' WHERE email_id=105;
		INSERT INTO email(email_id,account_id,user_id,relation,create_time)
		VALUES (106,11,7,'<missing@test>','2026-11-06');
	`);
	expect((await listThread(db,7,101)).map(row => row.emailId)).toEqual([101,103,106]);
});

it('站内投递共享标识，回复可从收发双方各自的邮箱查到', async () => {
	const buyer = 'sales@charcoalgo.com';
	const seller = 'dollar@charcoalgo.com';
	c.env.kv = { get: vi.fn(), put: vi.fn() };
	vi.spyOn(settingService, 'query').mockResolvedValue({
		domainList: ['@charcoalgo.com'], resendTokens: {}, send: 0,
	});
	vi.spyOn(userService, 'selectById').mockResolvedValue({ email: c.env.admin });
	vi.spyOn(roleService, 'selectById').mockResolvedValue({});
	vi.spyOn(roleService, 'selectByUserIds').mockResolvedValue([{ userId: 7 }, { userId: 8 }]);
	vi.spyOn(roleService, 'hasAvailDomainPerm').mockReturnValue(true);
	vi.spyOn(roleService, 'isBanEmail').mockReturnValue(false);
	const form = { subject: 'Hello', content: '<p>Hello</p>', text: 'Hello', attachments: [] };
	const [sent] = await emailService.send(c, { ...form, accountId: 11, receiveEmail: [buyer] }, 7);
	expect(sent.messageId).toMatch(/^<.+@charcoalgo.com>$/);
	const received = sqlite.prepare('SELECT email_id FROM email WHERE user_id=8 AND message_id=?').get(sent.messageId);
	const [reply] = await emailService.send(c, {
		...form, accountId: 12, receiveEmail: [seller], sendType: 'reply', emailId: received.email_id,
	}, 8);
	expect((await listThread(db,7,sent.emailId)).map(row => row.type)).toEqual([1,0]);
	expect((await listThread(db,8,reply.emailId)).map(row => row.type)).toEqual([0,1]);
});
