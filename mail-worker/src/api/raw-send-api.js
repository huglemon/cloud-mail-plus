import app from '../hono/hono';
import result from '../model/result';
import {
	RawSendError,
	rawSendMaxBytes,
	sendRawMime,
	verifyRawSendHmac,
} from '../service/raw-send-service';

function noStore(c) {
	c.header('Cache-Control', 'no-store, private');
	c.header('Pragma', 'no-cache');
	c.header('Referrer-Policy', 'no-referrer');
}

export async function readRawMimeBody(request, maxBytes) {
	const contentLength = request.headers.get('content-length');
	if (contentLength !== null) {
		if (!/^\d+$/.test(contentLength)) {
			throw new RawSendError('RAW_SEND_BAD_CONTENT_LENGTH', 'Content-Length is invalid');
		}
		if (Number(contentLength) > maxBytes) {
			throw new RawSendError('RAW_SEND_BODY_SIZE', 'raw MIME body size is invalid', { status: 413 });
		}
	}

	if (!request.body) return new Uint8Array();
	const reader = request.body.getReader();
	const chunks = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
			total += chunk.byteLength;
			if (total > maxBytes) {
				await reader.cancel('raw MIME body exceeds configured limit');
				throw new RawSendError('RAW_SEND_BODY_SIZE', 'raw MIME body size is invalid', { status: 413 });
			}
			chunks.push(chunk);
		}
	} finally {
		reader.releaseLock();
	}

	const body = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

app.post('/external/send-raw', async (c) => {
	noStore(c);
	try {
		const contentType = (c.req.header('content-type') || '').split(';', 1)[0].trim().toLowerCase();
		if (contentType !== 'message/rfc822') {
			throw new RawSendError('RAW_SEND_CONTENT_TYPE', 'Content-Type must be message/rfc822', { status: 415 });
		}
		const rawMime = await readRawMimeBody(c.req.raw, rawSendMaxBytes(c.env));
		const verified = await verifyRawSendHmac({ env: c.env, headers: c.req.raw.headers, rawMime });
		const delivery = await sendRawMime({
			env: c.env,
			rawMime,
			envelopeFrom: verified.envelopeFrom,
			recipients: verified.recipients,
			idempotencyKey: verified.idempotencyKey,
		});
		return c.json(result.ok(delivery));
	} catch (error) {
		if (error instanceof RawSendError) {
			return c.json({ ...result.fail(error.message, error.status), error: error.code }, error.status);
		}
		console.error('[raw-send] request failed', { name: error?.name, code: error?.code });
		return c.json(result.fail('raw send failed', 500), 500);
	}
});

export default app;
