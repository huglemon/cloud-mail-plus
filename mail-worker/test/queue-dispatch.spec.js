import { describe, expect, it, vi } from 'vitest';

import { dispatchQueue } from '../src/service/queue-dispatcher.js';

describe('Worker queue dispatch', () => {
	it('dispatches the inbound queue by its configured name', async () => {
		const consumeInbound = vi.fn().mockResolvedValue('inbound-result');
		const consumeEmailEvents = vi.fn();

		await expect(dispatchQueue(
			{ queue: 'custom-inbound' },
			{ INBOUND_SYNC_QUEUE_NAME: 'custom-inbound' },
			{ consumeInbound, consumeEmailEvents },
		)).resolves.toBe('inbound-result');
		expect(consumeInbound).toHaveBeenCalledOnce();
		expect(consumeEmailEvents).not.toHaveBeenCalled();
	});

	it('dispatches delivery events without invoking inbound sync', async () => {
		const consumeInbound = vi.fn();
		const consumeEmailEvents = vi.fn().mockResolvedValue('event-result');

		await expect(dispatchQueue(
			{ queue: 'email-events' },
			{},
			{ consumeInbound, consumeEmailEvents },
		)).resolves.toBe('event-result');
		expect(consumeEmailEvents).toHaveBeenCalledOnce();
		expect(consumeInbound).not.toHaveBeenCalled();
	});

	it('dispatches the persistent Sent synchronization queue', async () => {
		const consumeSentSync = vi.fn().mockResolvedValue('sent-result');
		await expect(dispatchQueue(
			{ queue: 'custom-sent-sync' },
			{ SENT_SYNC_QUEUE_NAME: 'custom-sent-sync' },
			{ consumeInbound: vi.fn(), consumeEmailEvents: vi.fn(), consumeSentSync },
		)).resolves.toBe('sent-result');
		expect(consumeSentSync).toHaveBeenCalledOnce();
	});

	it('throws for an unknown queue instead of acknowledging it as an email event', async () => {
		await expect(dispatchQueue(
			{ queue: 'unknown' },
			{},
			{ consumeInbound: vi.fn(), consumeEmailEvents: vi.fn() },
		)).rejects.toThrow('Unsupported queue: unknown');
	});
});
