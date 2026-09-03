import { describe, expect, it } from 'vitest';
import PostalMime from 'postal-mime';
import {
	buildRawEmailStorageIdentity,
	readRawMimeBytes,
} from '../../src/service/raw-email-service.js';

function chunked(bytes, boundaries) {
	let offset = 0;
	return new ReadableStream({
		start(controller) {
			for (const size of boundaries) {
				controller.enqueue(bytes.slice(offset, offset + size));
				offset += size;
			}
			if (offset < bytes.length) controller.enqueue(bytes.slice(offset));
			controller.close();
		},
	});
}

describe('raw MIME byte preservation', () => {
	it('preserves binary, 8bit and UTF-8 bytes split across stream chunks', async () => {
		const prefix = new TextEncoder().encode(
			'Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: 8bit\r\n\r\n',
		);
		const payload = Uint8Array.from([0xe4, 0xbd, 0xa0, 0x00, 0xff, 0x80, 0x0d, 0x0a]);
		const original = new Uint8Array(prefix.length + payload.length);
		original.set(prefix);
		original.set(payload, prefix.length);
		const result = await readRawMimeBytes(chunked(original, [prefix.length + 1, 1]));
		expect(result).toEqual(original);
	});

	it('lets PostalMime parse a non-UTF-8 charset from the same untouched bytes', async () => {
		const headers = new TextEncoder().encode(
			'From: a@example.com\r\nTo: b@example.com\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n\r\n',
		);
		const raw = new Uint8Array(headers.length + 4);
		raw.set(headers);
		raw.set([0x63, 0x61, 0x66, 0xe9], headers.length);
		const bytes = await readRawMimeBytes(chunked(raw, [headers.length + 3]));
		const parsed = await PostalMime.parse(bytes);
		expect(parsed.text).toContain('café');
		expect(bytes).toEqual(raw);
	});

	it('does not depend on Message-ID and distinguishes equal Message-ID bodies', async () => {
		const first = new TextEncoder().encode('Message-ID: <same@example.com>\r\n\r\nfirst');
		const second = new TextEncoder().encode('Message-ID: <same@example.com>\r\n\r\nsecond');
		const withoutId = new TextEncoder().encode('Subject: no id\r\n\r\nbody');
		const inputs = [first, second, withoutId];
		const identities = await Promise.all(inputs.map((raw) => buildRawEmailStorageIdentity({
			canonicalAccountEmail: 'owner@charcoalgo.com',
			raw,
			receivedAt: '2026-09-03T00:00:00Z',
		})));
		expect(new Set(identities.map(({ sourceKey }) => sourceKey)).size).toBe(3);
	});
});
