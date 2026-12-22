/**
 * [INPUT]: IMAP 测试替身、入站 MIME 和操作账本。
 * [OUTPUT]: 验证归档、垃圾箱移入与重复副本内容核验。
 * [POS]: Stalwart IMAP 适配器的安全回归测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { describe, expect, it, vi } from 'vitest';
import { OperationLedger } from '../src/security/idempotency-store.js';
import { SentClient } from '../src/stalwart/sent-client.js';
import { markerForKey } from '../src/stalwart/mail-marker.js';

describe('Stalwart Sent append', () => {
	it('uses an impersonating IMAP account and appends once to the special-use Sent mailbox', async () => {
		const fake = {
			connect: vi.fn(),
			list: vi.fn().mockResolvedValue([{ path: 'Sent Items', specialUse: '\\Sent' }]),
			append: vi.fn().mockResolvedValue({ uid: 42 }),
			logout: vi.fn(),
		};
		const factory = vi.fn(() => fake);
		const client = new SentClient({
			host: 'stalwart',
			port: 143,
			impersonator: 'bridge@aigenerateall.com',
			password: 'secret',
			ledger: new OperationLedger(),
			clientFactory: factory,
		});
		const input = {
			account: 'owner@charcoalgo.com',
			rawMime: Buffer.from('Subject: sent\r\n\r\nbody'),
			idempotencyKey: 'sent:1',
		};

		await expect(client.append(input)).resolves.toMatchObject({ duplicate: false, uid: 42 });
		await expect(client.append(input)).resolves.toMatchObject({ duplicate: true, uid: 42 });
		expect(factory).toHaveBeenCalledWith(expect.objectContaining({
			auth: { user: 'owner@charcoalgo.com%bridge@aigenerateall.com', pass: 'secret' },
		}));
		expect(fake.append).toHaveBeenCalledOnce();
		const appended = fake.append.mock.calls[0][1];
		expect(fake.append.mock.calls[0][0]).toBe('Sent Items');
		expect(appended.toString()).toContain(`X-Cloud-Mail-Idempotency: ${markerForKey('sent:1')}`);
		expect(fake.append.mock.calls[0][2]).toEqual(['\\Seen']);
	});

	it('reconciles an ambiguous APPEND before allowing a retry', async () => {
		const appendClient = {
			connect: vi.fn(),
			list: vi.fn().mockResolvedValue([{ path: 'Sent', specialUse: '\\Sent' }]),
			append: vi.fn().mockRejectedValue(Object.assign(new Error('reset'), { code: 'ECONNRESET' })),
			logout: vi.fn(),
		};
		const searchClient = {
			connect: vi.fn(),
			list: vi.fn().mockResolvedValue([{ path: 'Sent', specialUse: '\\Sent' }]),
			getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
			search: vi.fn().mockResolvedValue([77]),
			logout: vi.fn(),
		};
		const factory = vi.fn().mockReturnValueOnce(appendClient).mockReturnValueOnce(searchClient);
		const client = new SentClient({
			host: 'stalwart', impersonator: 'bridge@example.com', password: 'secret',
			ledger: new OperationLedger(), clientFactory: factory,
		});
		const input = { account: 'owner@charcoalgo.com', rawMime: Buffer.from('Subject: x\r\n\r\ny'), idempotencyKey: 'sent:uncertain' };

		await expect(client.append(input)).rejects.toThrow('reset');
		await expect(client.append(input)).resolves.toMatchObject({ duplicate: true, uid: 77 });
		expect(appendClient.append).toHaveBeenCalledOnce();
		expect(searchClient.search).toHaveBeenCalledWith({
			header: { 'X-Cloud-Mail-Idempotency': markerForKey(input.idempotencyKey) },
		}, { uid: true });
	});

	it('moves a marked Cloud Mail delivery from Junk to INBOX', async () => {
		const fake = {
			mailbox: { exists: 100 },
			connect: vi.fn(),
			list: vi.fn().mockResolvedValue([
				{ path: 'INBOX', specialUse: '\\Inbox' },
				{ path: 'Junk Mail', specialUse: '\\Junk' },
			]),
			getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
			search: vi.fn()
				.mockResolvedValueOnce([])
				.mockResolvedValueOnce([])
				.mockResolvedValueOnce([88]),
			fetch: vi.fn(async function* () {}),
			messageMove: vi.fn().mockResolvedValue(true),
			logout: vi.fn(),
		};
		const client = new SentClient({
			host: 'stalwart', impersonator: 'bridge@example.com', password: 'secret',
			ledger: new OperationLedger(), clientFactory: () => fake,
		});

		await expect(client.ensureInInbox({ account: 'owner@charcoalgo.com', idempotencyKey: 'inbound:1' }))
			.resolves.toMatchObject({ found: true, uid: 88, mailbox: 'INBOX', moved: true });
		expect(fake.messageMove).toHaveBeenCalledWith(88, 'INBOX', { uid: true });
	});

	it.each([
		['same decoded content', 'hello', true],
		['same Message-ID with different body', 'changed', false],
	])('reconciles %s without trusting Message-ID alone', async (_label, storedBody, expectedFound) => {
		const raw = (body, received) => Buffer.from([
			`Received: ${received}`, 'From: sender@example.com', 'To: owner@charcoalgo.com',
			'Message-ID: <duplicate@example.com>', 'Subject: test', '', body,
		].join('\r\n'));
		let mailbox;
		const fake = {
			mailbox: { exists: 100000 },
			connect: vi.fn(),
			list: vi.fn().mockResolvedValue([
				{ path: 'INBOX', specialUse: '\\Inbox' }, { path: 'Junk', specialUse: '\\Junk' },
			]),
			getMailboxLock: vi.fn(async (path) => { mailbox = path; return { release: vi.fn() }; }),
			search: vi.fn(async (criteria) => (
				mailbox === 'INBOX' && !criteria.header?.['X-Cloud-Mail-Idempotency'] ? [143] : []
			)),
			fetch: vi.fn(async function* (uids) {
				if (uids.length) yield { uid: 143, source: raw(storedBody, 'old-route') };
			}),
			messageMove: vi.fn(), logout: vi.fn(),
		};
		const client = new SentClient({
			host: 'stalwart', impersonator: 'bridge@example.com', password: 'secret',
			ledger: new OperationLedger(), clientFactory: () => fake,
		});
		await expect(client.ensureInInbox({
			account: 'owner@charcoalgo.com', idempotencyKey: 'inbound:new-copy',
			rawMime: raw('hello', 'new-route'), attempts: 1, delayMs: 0,
		})).resolves.toMatchObject({ found: expectedFound });
		expect(fake.messageMove).not.toHaveBeenCalled();
		expect(fake.search.mock.calls.every(([query]) => !query.all)).toBe(true);
		expect(fake.search.mock.calls.filter(([query]) => query.seq)
			.every(([query]) => query.seq === '99951:100000')).toBe(true);
	});

	it('places a marked message with unsupported MIME charset (e.g. UTF-7) from Junk to INBOX without throwing', async () => {
		const utf7Raw = Buffer.from([
			'From: Tilda <no-reply@tilda.cc>',
			'To: hi@charcoalgo.com',
			'Message-ID: <utf7-case@mx13.tildacdn.com>',
			'Subject: Your website is ready, what are the further =?UTF-7?Q?steps=3F?=',
			'',
			'hello',
		].join('\r\n'));
		let mailbox;
		const fake = {
			mailbox: { exists: 10 },
			connect: vi.fn(),
			list: vi.fn().mockResolvedValue([
				{ path: 'INBOX', specialUse: '\\Inbox' },
				{ path: 'Junk Mail', specialUse: '\\Junk' },
			]),
			getMailboxLock: vi.fn(async (path) => { mailbox = path; return { release: vi.fn() }; }),
			search: vi.fn(async (criteria) => (
				mailbox === 'Junk Mail' && criteria.header?.['X-Cloud-Mail-Idempotency'] ? [91] : []
			)),
			fetch: vi.fn(async function* () {}),
			messageMove: vi.fn().mockResolvedValue(true),
			logout: vi.fn(),
		};
		const client = new SentClient({
			host: 'stalwart', impersonator: 'bridge@example.com', password: 'secret',
			ledger: new OperationLedger(), clientFactory: () => fake,
		});

		await expect(client.ensureInInbox({
			account: 'hi@charcoalgo.com',
			idempotencyKey: 'inbound:utf7-case',
			rawMime: utf7Raw,
			attempts: 1,
			delayMs: 0,
		})).resolves.toMatchObject({ found: true, uid: 91, mailbox: 'INBOX', moved: true });
		expect(fake.messageMove).toHaveBeenCalledWith(91, 'INBOX', { uid: true });
	});

	it('returns found=false rather than throwing when marker is absent and MIME charset is unsupported', async () => {
		const utf7Raw = Buffer.from([
			'From: Tilda <no-reply@tilda.cc>',
			'To: hi@charcoalgo.com',
			'Message-ID: <utf7-missing@mx13.tildacdn.com>',
			'Subject: =?UTF-7?Q?steps=3F?=',
			'',
			'hello',
		].join('\r\n'));
		const fake = {
			mailbox: { exists: 10 },
			connect: vi.fn(),
			list: vi.fn().mockResolvedValue([
				{ path: 'INBOX', specialUse: '\\Inbox' },
				{ path: 'Junk Mail', specialUse: '\\Junk' },
			]),
			getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
			search: vi.fn().mockResolvedValue([]),
			fetch: vi.fn(async function* () {}),
			messageMove: vi.fn(),
			logout: vi.fn(),
		};
		const client = new SentClient({
			host: 'stalwart', impersonator: 'bridge@example.com', password: 'secret',
			ledger: new OperationLedger(), clientFactory: () => fake,
		});

		await expect(client.ensureInInbox({
			account: 'hi@charcoalgo.com',
			idempotencyKey: 'inbound:utf7-missing',
			rawMime: utf7Raw,
			attempts: 1,
			delayMs: 0,
		})).resolves.toMatchObject({ found: false, uid: null, mailbox: 'INBOX', moved: false });
		expect(fake.messageMove).not.toHaveBeenCalled();
	});
});
