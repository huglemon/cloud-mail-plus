/**
 * [INPUT]: 邮件内容摘要函数和构造的 MIME 样本。
 * [OUTPUT]: 验证传输头变化与正文、附件变化的边界。
 * [POS]: 入站去重的内容安全回归测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { describe, expect, it } from 'vitest';
import { inboundContentIdentity } from '../src/stalwart/inbound-content.js';

function mime({ received = 'one', text = 'hello', attachment = 'file', id = '<same@example.com>' } = {}) {
	return Buffer.from([
		`Received: ${received}`, 'From: Sender <sender@example.com>',
		'To: owner@charcoalgo.com', `Message-ID: ${id}`, 'Subject: report',
		'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="abc"', '',
		'--abc', 'Content-Type: text/plain; charset=utf-8', '', text,
		'--abc', 'Content-Type: application/octet-stream; name="report.bin"',
		'Content-Disposition: attachment; filename="report.bin"',
		'Content-Transfer-Encoding: base64', '', Buffer.from(attachment).toString('base64'),
		'--abc--', '',
	].join('\r\n'));
}

describe('inbound content identity', () => {
	it('accepts only transport-header differences', async () => {
		expect(await inboundContentIdentity(mime({ received: 'one' })))
			.toEqual(await inboundContentIdentity(mime({ received: 'two' })));
	});
	it.each([{ text: 'different body' }, { attachment: 'different bytes' }, { id: '<other@example.com>' }])(
		'rejects changed body, attachment or Message-ID: %j', async (change) => {
			expect(await inboundContentIdentity(mime(change)))
				.not.toEqual(await inboundContentIdentity(mime()));
		},
	);
	it('cannot reconcile a message without Message-ID', async () => {
		expect(await inboundContentIdentity(Buffer.from('From: a@example.com\r\n\r\nbody'))).toBeNull();
	});

	it.each([{ replyTo: 'other@example.com' }, { filename: 'different.eml' }])(
		'preserves nested message headers and filename: %j', async (change) => {
			const nested = ({ replyTo = 'reply@example.com', filename = 'original.eml' } = {}) => Buffer.from([
				'From: sender@example.com', 'To: owner@charcoalgo.com', 'Message-ID: <outer@example.com>',
				'Content-Type: message/rfc822', `Content-Disposition: inline; filename="${filename}"`, '',
				'From: inside@example.com', 'To: other@example.com', `Reply-To: ${replyTo}`,
				'Subject: nested', '', 'same nested body',
			].join('\r\n'));
			expect(await inboundContentIdentity(nested(change)))
				.not.toEqual(await inboundContentIdentity(nested()));
		},
	);

	it('decodes UTF-7 encoded headers deterministically and detects content changes', async () => {
		const utf7Mime = (received, subjectWord, body = 'hello') => Buffer.from([
			`Received: ${received}`,
			'From: Tilda <no-reply@tilda.cc>',
			'To: hi@charcoalgo.com',
			'Message-ID: <utf7-dup@mx13.tildacdn.com>',
			`Subject: Your website is ready, what are the further ${subjectWord}`,
			'Content-Type: text/plain; charset=utf-8',
			'',
			body,
		].join('\r\n'));

		const first = await inboundContentIdentity(utf7Mime('hop-1', '=?UTF-7?Q?steps=3F?='));
		const second = await inboundContentIdentity(utf7Mime('hop-2', '=?UTF-7?Q?steps=3F?='));
		const plainUtf8 = await inboundContentIdentity(utf7Mime('hop-3', 'steps?'));
		const altered = await inboundContentIdentity(utf7Mime('hop-4', '=?UTF-7?Q?steps=3F?=', 'changed'));

		expect(first).toEqual(second);
		expect(first).toEqual(plainUtf8);
		expect(first).not.toEqual(altered);
	});

	it('falls back losslessly for unknown charsets without colliding distinct bodies', async () => {
		const unknownMime = (body) => Buffer.from([
			'From: sender@example.com',
			'To: owner@charcoalgo.com',
			'Message-ID: <unknown-cs@example.com>',
			'Subject: =?x-unknown-999?Q?hello?=',
			'Content-Type: text/plain; charset=x-unknown-999',
			'',
			body,
		].join('\r\n'));

		const a = await inboundContentIdentity(unknownMime('body-a'));
		const aAgain = await inboundContentIdentity(unknownMime('body-a'));
		const b = await inboundContentIdentity(unknownMime('body-b'));

		expect(a).not.toBeNull();
		expect(a).toEqual(aAgain);
		expect(a).not.toEqual(b);
	});
});
