import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
	buildRawEmailStorageIdentity,
	readRawMimeBytes,
	storeRawEmail,
} from '../src/service/raw-email-service';

function sha256Hex(value) {
	return createHash('sha256').update(value).digest('hex');
}

function createBucket() {
	const objects = new Map();
	return {
		objects,
		head: vi.fn(async (key) => objects.get(key)?.metadata ?? null),
		put: vi.fn(async (key, body, options) => {
			const bytes = new Uint8Array(await new Response(body).arrayBuffer());
			objects.set(key, {
				bytes,
				metadata: {
					httpMetadata: options.httpMetadata,
					customMetadata: options.customMetadata,
				},
			});
			return { key };
		}),
	};
}

describe('raw email R2 storage', () => {
	let bucket;

	beforeEach(() => {
		bucket = createBucket();
	});

	it('derives source_key from lowercase account email, NUL, and exact MIME bytes', async () => {
		const raw = Uint8Array.from([0x48, 0x00, 0xff, 0x0d, 0x0a]);
		const expected = sha256Hex(Buffer.concat([
			Buffer.from('owner@charcoalgo.com'),
			Buffer.from([0]),
			Buffer.from(raw),
		]));

		const identity = await buildRawEmailStorageIdentity({
			canonicalAccountEmail: 'Owner@CharcoalGo.COM',
			raw,
			receivedAt: new Date('2026-09-03T23:59:58.000Z'),
		});

		expect(identity).toEqual({
			sourceKey: expected,
			rawSha256: sha256Hex(raw),
			rawKey: `raw-mail/2026/09/${expected}.eml`,
		});
	});

	it('stores the original bytes with RFC 822 metadata and SHA-256', async () => {
		const raw = Uint8Array.from([
			0x46, 0x72, 0x6f, 0x6d, 0x3a, 0x20, 0xff, 0x0d, 0x0a, 0x00,
		]);

		const result = await storeRawEmail({
			bucket,
			canonicalAccountEmail: 'owner@charcoalgo.com',
			raw,
			receivedAt: '2026-09-03T12:00:00.000Z',
		});

		expect(result).toMatchObject({ created: true });
		expect(bucket.put).toHaveBeenCalledOnce();
		const [key, writtenBody, options] = bucket.put.mock.calls[0];
		expect(key).toBe(result.rawKey);
		expect(Array.from(writtenBody)).toEqual(Array.from(raw));
		expect(options).toEqual({
			httpMetadata: { contentType: 'message/rfc822' },
			customMetadata: { sha256: sha256Hex(raw), sourceKey: result.sourceKey },
		});
		expect(Array.from(bucket.objects.get(key).bytes)).toEqual(Array.from(raw));
	});

	it('reads a chunked stream without decoding or changing bytes', async () => {
		const chunks = [Uint8Array.from([0xe4]), Uint8Array.from([0xbd, 0xa0, 0xff, 0x00])];
		const stream = new ReadableStream({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(chunk);
				controller.close();
			},
		});
		await expect(readRawMimeBytes(stream)).resolves.toEqual(
			Uint8Array.from([0xe4, 0xbd, 0xa0, 0xff, 0x00]),
		);
	});

	it('treats a repeated source_key as idempotent without rewriting R2', async () => {
		const input = {
			bucket,
			canonicalAccountEmail: 'Owner@CharcoalGo.com',
			raw: new TextEncoder().encode('Subject: test\r\n\r\nbody'),
			receivedAt: '2026-09-03T12:00:00.000Z',
		};

		const first = await storeRawEmail(input);
		const second = await storeRawEmail({
			...input,
			canonicalAccountEmail: 'owner@charcoalgo.COM',
		});

		expect(first).toMatchObject({ created: true });
		expect(second).toEqual({ ...first, created: false });
		expect(bucket.put).toHaveBeenCalledOnce();
	});

	it('rejects an existing object whose digest metadata does not match its key', async () => {
		const raw = new TextEncoder().encode('Subject: collision\r\n\r\nbody');
		const identity = await buildRawEmailStorageIdentity({
			canonicalAccountEmail: 'owner@charcoalgo.com',
			raw,
			receivedAt: '2026-09-03T12:00:00.000Z',
		});
		bucket.objects.set(identity.rawKey, {
			bytes: raw,
			metadata: {
				httpMetadata: { contentType: 'message/rfc822' },
				customMetadata: { sha256: 'not-the-expected-digest' },
			},
		});

		await expect(storeRawEmail({
			bucket,
			canonicalAccountEmail: 'owner@charcoalgo.com',
			raw,
			receivedAt: '2026-09-03T12:00:00.000Z',
		})).rejects.toThrow('RAW_EMAIL_DIGEST_MISMATCH');
		expect(bucket.put).not.toHaveBeenCalled();
	});

	it('validates required inputs before accessing R2', async () => {
		for (const canonicalAccountEmail of ['', '   ']) {
			await expect(storeRawEmail({
				bucket,
				canonicalAccountEmail,
				raw: new Uint8Array(),
				receivedAt: '2026-09-03T12:00:00.000Z',
			})).rejects.toThrow('canonicalAccountEmail');
		}

		await expect(storeRawEmail({
			bucket: {},
			canonicalAccountEmail: 'owner@charcoalgo.com',
			raw: new Uint8Array(),
			receivedAt: '2026-09-03T12:00:00.000Z',
		})).rejects.toThrow('R2 bucket');
	});
});
