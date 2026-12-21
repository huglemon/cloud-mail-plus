/**
 * [INPUT]: 依赖 ai-access-fixture 的内存 D1 夹具与 emailService.list。
 * [OUTPUT]: 验证 /email/list 查询参数 type 为字符串时仍按数值类型过滤。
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
});
