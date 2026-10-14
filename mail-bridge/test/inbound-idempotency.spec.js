/**
 * [INPUT]: 入站 SMTP 测试替身、操作账本和 IMAP 核验回调。
 * [OUTPUT]: 验证投递幂等和不确定结果优先核验。
 * [POS]: Bridge 入站状态机的安全回归测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { describe, expect, it, vi } from 'vitest';
import { OperationLedger } from '../src/security/idempotency-store.js';
import { InboundClient } from '../src/stalwart/inbound-client.js';
import { markerForKey } from '../src/stalwart/mail-marker.js';

const input = {
	rawMime: Buffer.from('From: sender@example.com\r\nTo: owner@charcoalgo.com\r\n\r\nhello'),
	envelopeFrom: 'sender@example.com',
	recipient: 'owner@charcoalgo.com',
	idempotencyKey: 'inbound:source-1',
};

describe('Stalwart inbound idempotency', () => {
	it('delivers the same operation only once', async () => {
		const transporter = {
			sendMail: vi.fn().mockResolvedValue({ messageId: 'smtp-1', accepted: [input.recipient] }),
		};
		const client = new InboundClient({ transporter, ledger: new OperationLedger() });

		await expect(client.deliver(input)).resolves.toMatchObject({ duplicate: false, messageId: 'smtp-1' });
		await expect(client.deliver(input)).resolves.toMatchObject({ duplicate: true, messageId: 'smtp-1' });
		expect(transporter.sendMail).toHaveBeenCalledTimes(1);
		const sent = transporter.sendMail.mock.calls[0][0];
		expect(sent.envelope).toEqual({ from: input.envelopeFrom, to: [input.recipient] });
		expect(sent.raw.toString()).toContain(`X-Cloud-Mail-Idempotency: ${markerForKey(input.idempotencyKey)}`);
		expect(sent.raw.subarray(sent.raw.length - input.rawMime.length)).toEqual(input.rawMime);
	});

	it('places an accepted delivery before marking the operation done', async () => {
		const transporter = { sendMail: vi.fn().mockResolvedValue({ messageId: 'smtp-placed' }) };
		const postDeliver = vi.fn().mockResolvedValue({ found: true, moved: true });
		const client = new InboundClient({ transporter, postDeliver, ledger: new OperationLedger() });

		await expect(client.deliver(input)).resolves.toMatchObject({ duplicate: false, messageId: 'smtp-placed' });
		expect(postDeliver).toHaveBeenCalledWith(expect.objectContaining({
			recipient: input.recipient,
			idempotencyKey: input.idempotencyKey,
		}));
	});

	it('rejects reuse of an idempotency key for different MIME', async () => {
		const transporter = { sendMail: vi.fn().mockResolvedValue({}) };
		const client = new InboundClient({ transporter, ledger: new OperationLedger() });
		await client.deliver(input);

		await expect(client.deliver({ ...input, rawMime: Buffer.from('different') }))
			.rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });
		expect(transporter.sendMail).toHaveBeenCalledTimes(1);
	});

	it('marks ambiguous SMTP failures for reconciliation instead of blind resend', async () => {
		const timeout = Object.assign(new Error('socket timeout'), { code: 'ETIMEDOUT' });
		const transporter = { sendMail: vi.fn().mockRejectedValue(timeout) };
		const reconcile = vi.fn().mockResolvedValue({ found: true, messageId: 'reconciled-1' });
		const client = new InboundClient({
			transporter,
			ledger: new OperationLedger(),
			reconcile,
		});

		await expect(client.deliver(input)).rejects.toThrow('socket timeout');
		await expect(client.deliver(input)).resolves.toMatchObject({
			duplicate: true,
			messageId: 'reconciled-1',
		});
		expect(transporter.sendMail).toHaveBeenCalledTimes(1);
		expect(reconcile).toHaveBeenCalledOnce();
	});

	it('releases definitive failures so a retry can deliver', async () => {
		const transporter = {
			sendMail: vi.fn()
				.mockRejectedValueOnce(Object.assign(new Error('rejected'), { code: 'EENVELOPE' }))
				.mockResolvedValueOnce({ messageId: 'smtp-2' }),
		};
		const client = new InboundClient({ transporter, ledger: new OperationLedger() });

		await expect(client.deliver(input)).rejects.toThrow('rejected');
		await expect(client.deliver(input)).resolves.toMatchObject({ duplicate: false, messageId: 'smtp-2' });
		expect(transporter.sendMail).toHaveBeenCalledTimes(2);
	});

	it('keeps accepted-but-unconfirmed delivery uncertain and never sends SMTP twice', async () => {
		const transporter = { sendMail: vi.fn().mockResolvedValue({ messageId: 'accepted' }) };
		const ledger = new OperationLedger();
		const postDeliver = vi.fn().mockResolvedValue({ found: false });
		const reconcile = vi.fn().mockResolvedValue({ found: false });
		const client = new InboundClient({ transporter, ledger, postDeliver, reconcile });
		await expect(client.deliver(input)).rejects.toMatchObject({ code: 'INBOUND_PLACEMENT_PENDING' });
		await expect(client.deliver(input)).rejects.toMatchObject({ code: 'DELIVERY_UNCERTAIN' });
		expect(transporter.sendMail).toHaveBeenCalledOnce();
		expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ rawMime: input.rawMime }));
	});

	it('preserves uncertainty when IMAP fails after SMTP acceptance', async () => {
		const transporter = { sendMail: vi.fn().mockResolvedValue({ messageId: 'accepted' }) };
		const ledger = new OperationLedger();
		const postDeliver = vi.fn().mockRejectedValue(new Error('IMAP unavailable'));
		const reconcile = vi.fn().mockResolvedValue({ found: true, uid: 143 });
		const client = new InboundClient({ transporter, ledger, postDeliver, reconcile });
		await expect(client.deliver(input)).rejects.toThrow('IMAP unavailable');
		expect(ledger.get(input.idempotencyKey).status).toBe('UNCERTAIN');
		await expect(client.deliver(input)).resolves.toMatchObject({ duplicate: true, uid: 143 });
		expect(transporter.sendMail).toHaveBeenCalledOnce();
	});
});
