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
});
