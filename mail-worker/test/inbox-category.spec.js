/**
 * [INPUT]: createTestDb 内存 SQLite 夹具和 inboxCategoryFilter。
 * [OUTPUT]: 验证收件分类互斥性、优先级和 D1 参数余量。
 * [POS]: 分类条件回归测试，与 email-service-list 的分页测试互补。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { describe, expect, it } from 'vitest';
import email from '../src/entity/email';
import { inboxCategoryFilter } from '../src/service/inbox-category';
import { createTestDb } from './helpers/test-db';

const cases = {
	primary: [
		['forms-noreply@site.test', 'Contact form submission'],
		['notifications+123@platform.test', 'RFQ for 20 tons'],
		['no_reply@site.test', '新询盘通知'],
		['buyer@test.com', 'Re: Payment failed'],
		['buyer@test.com', 'Weekly newsletter', '<previous@test>'],
		['alice@github.com', 'Deployment failed', '', '<thread@test>'],
		['alice@notifications.example.com', 'Hello'],
		['support@mybusiness.test', 'Meeting'],
		['joannalert@example.com', null],
		[null, null],
	],
	notifications: [
		['Google-Ads-NoReply@accounts.google.com', 'Campaign update'],
		['no_reply+token@mail.example.org', null],
		['noreply-ci@build.example.org', 'Finished'],
		['project.notifications+123@updates.example.org', 'Activity'],
		['notifications@github.com', 'Re: [org/project] Issue #1', '<issue@test>'],
		['gitlab-notify@sub.example.org', 'Re: Merge request', '', '<thread@test>'],
		['team@vercel.com', 'Project update'],
		['service@paypal.com', 'Account update'],
		['security@github.com', 'Account update'],
		['updates@linkedin.com', 'Your network has grown'],
		['account-security-noreply@accountprotection.microsoft.com', 'Activity report'],
		['service@example.org', 'New sign-in detected'],
		['service@example.org', '请重置密码'],
		[null, 'Your verification code'],
	],
	promotions: [
		['no-reply@store.test', '限时优惠'],
		['alerts@shop.test', 'Summer sale: 20% off'],
		['newsletter@brand.test', null],
	],
};

describe('inboxCategoryFilter', () => {
	it('每封邮件只出现在预期分类，并为外围查询保留至少 15 个绑定参数', () => {
		const { sqlite, db } = createTestDb();
		try {
			const insert = sqlite.prepare(`
				INSERT INTO email(user_id, account_id, send_email, subject, in_reply_to, relation)
				VALUES (7, 11, ?, ?, ?, ?)
			`);
			const expected = {};
			for (const [category, rows] of Object.entries(cases)) {
				expected[category] = rows.map(([sender, subject, reply = '', relation = '']) =>
					insert.run(sender, subject, reply, relation).lastInsertRowid);
			}
			for (const [category, ids] of Object.entries(expected)) {
				const query = db.select({ id: email.emailId }).from(email)
					.where(inboxCategoryFilter(category)).orderBy(email.emailId);
				expect(query.toSQL().params.length).toBeLessThanOrEqual(85);
				expect(query.all().map(row => row.id), category).toEqual(ids);
			}
		} finally {
			sqlite.close();
		}
	});

	it('全部和未知分类不添加条件', () => {
		for (const category of [undefined, 'all', 'unknown']) {
			expect(inboxCategoryFilter(category)).toBeUndefined();
		}
	});
});
