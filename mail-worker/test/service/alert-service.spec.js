import { describe, expect, it, vi } from 'vitest';
import { alertDlqBatch } from '../../src/service/alert-service';

describe('mail alerts', () => {
	it('reports a DLQ batch and acknowledges messages after delivery', async () => {
		const ack = vi.fn();
		const fetchImpl = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ errcode: 0 }),
		});
		vi.stubGlobal('fetch', fetchImpl);
		const env = { WECOM_ALERT_WEBHOOK: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test', kv: { get: vi.fn().mockResolvedValue(null), put: vi.fn() } };

		await alertDlqBatch(env, { queue: 'cloud-mail-stalwart-inbound-dlq', messages: [{ body: { sourceKey: 'source-1' }, ack }] });

		expect(fetchImpl).toHaveBeenCalledOnce();
		expect(JSON.parse(fetchImpl.mock.calls[0][1].body).markdown.content).toContain('cloud-mail-stalwart-inbound-dlq');
		expect(ack).toHaveBeenCalledOnce();
	});
});
