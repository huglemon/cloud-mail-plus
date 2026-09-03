import { createHash } from 'node:crypto';

export const IDEMPOTENCY_HEADER = 'X-Cloud-Mail-Idempotency';

export function markerForKey(idempotencyKey) {
	return createHash('sha256').update(idempotencyKey).digest('hex');
}

export function addIdempotencyHeader(rawMime, idempotencyKey) {
	const raw = Buffer.isBuffer(rawMime) ? rawMime : Buffer.from(rawMime);
	const header = Buffer.from(`${IDEMPOTENCY_HEADER}: ${markerForKey(idempotencyKey)}\r\n`, 'ascii');
	return Buffer.concat([header, raw]);
}

export function isAmbiguousSocketError(error) {
	return ['ETIMEDOUT', 'ESOCKET', 'ECONNRESET', 'EPIPE', 'ECONNECTION'].includes(error?.code);
}
