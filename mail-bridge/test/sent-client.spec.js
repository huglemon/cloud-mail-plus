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
});
