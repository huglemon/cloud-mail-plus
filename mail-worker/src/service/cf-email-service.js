/**
 * Cloudflare Email Service wrapper — raw-MIME path.
 *
 * Uses `new EmailMessage(from, envelopeTo, rawMime)` so we build the MIME body
 * ourselves and control encoding end-to-end.
 *
 * Why not the structured builder form (`env.EMAIL.send({...attachments:[...]})`):
 *   When `attachment.content` is a string, CF embeds it as TEXT body
 *   (quoted-printable) rather than treating it as base64 to decode and re-encode
 *   as a base64 binary segment. Recipients receive the base64 string AS the
 *   "file content" and downloads cannot be opened. Verified empirically
 *   2026-06-16 — the bug that prompted this rewrite.
 *
 * Docs:
 *   - https://developers.cloudflare.com/email-routing/email-workers/send-email/
 *   - https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
 *
 * Caller contract (unchanged): cfEmailService.send(env, form) where form is
 *   { from, to, subject, html?, text?, attachments?, cc?, bcc?, replyTo?, headers? }
 *   `to`/`cc`/`bcc` accept string or string[].
 *   `attachments[i].content` MUST be a base64-encoded string (binary safe);
 *   Uint8Array/ArrayBuffer also accepted as a fallback.
 */

import { EmailMessage } from 'cloudflare:email';
import { enqueueSentSync } from './sent-sync-outbox-service';

const SENT_APPEND_PATH = '/v1/sent-append';
const DEFAULT_BRIDGE_TIMEOUT_MS = 20_000;
const DEFAULT_BRIDGE_ATTEMPTS = 3;
const encoder = new TextEncoder();

function _bytesView(value) {
	if (typeof value === 'string') return encoder.encode(value);
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	throw new TypeError('raw MIME must be a string or byte buffer');
}

function _hex(bytes) {
	return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function _sha256(value) {
	return _hex(new Uint8Array(await crypto.subtle.digest('SHA-256', _bytesView(value))));
}

async function _hmac(secret, canonical) {
	const key = await crypto.subtle.importKey(
		'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
	);
	return _hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(canonical))));
}

function _positiveNumber(value, fallback) {
	const number = Number(value);
	return Number.isFinite(number) && number > 0 ? number : fallback;
}

function _bridgeBaseUrl(value) {
	const url = new URL(String(value || ''));
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
		throw new TypeError('MAIL_BRIDGE_URL is invalid');
	}
	if (url.pathname !== '/' && url.pathname !== '') throw new TypeError('MAIL_BRIDGE_URL must not contain a path');
	return url.toString().replace(/\/$/, '');
}

function _safeAccount(value) {
	const account = _extractEmail(value)?.toLowerCase();
	if (!account || /[\r\n]/.test(account)) throw new TypeError('from account is invalid');
	return account;
}

async function _wait(milliseconds) {
	await new Promise(resolve => setTimeout(resolve, milliseconds));
}

export async function syncToStalwartSent(env, fromEmail, rawMime, {
	fetchImpl = globalThis.fetch,
	now = Date.now,
	randomUUID = crypto.randomUUID.bind(crypto),
	wait = _wait,
	idempotencyKey: suppliedIdempotencyKey = null,
} = {}) {
	const baseUrl = _bridgeBaseUrl(env?.MAIL_BRIDGE_URL);
	const secret = String(env?.MAIL_BRIDGE_HMAC_KEY || '').trim();
	if (!secret || /[\r\n]/.test(secret)) throw new TypeError('MAIL_BRIDGE_HMAC_KEY is required');
	const account = _safeAccount(fromEmail);
	const body = _bytesView(rawMime);
	const bodyHash = await _sha256(body);
	const accountHash = await _sha256(`${account}\0${bodyHash}`);
	const idempotencyKey = suppliedIdempotencyKey || `sent:${accountHash}`;
	const timeoutMs = _positiveNumber(env?.MAIL_BRIDGE_TIMEOUT_MS, DEFAULT_BRIDGE_TIMEOUT_MS);
	const attempts = Math.min(5, Math.floor(_positiveNumber(env?.MAIL_BRIDGE_SENT_ATTEMPTS, DEFAULT_BRIDGE_ATTEMPTS)));
	let lastError;

	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		const timestamp = String(Math.floor(Number(now()) / 1000));
		const nonce = String(randomUUID());
		if (!/^\d+$/.test(timestamp) || !nonce || /[\r\n]/.test(nonce)) throw new TypeError('invalid signing input');
		const canonical = ['POST', SENT_APPEND_PATH, timestamp, nonce, bodyHash].join('\n');
		const signature = await _hmac(secret, canonical);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetchImpl(`${baseUrl}${SENT_APPEND_PATH}`, {
				method: 'POST',
				redirect: 'manual',
				headers: {
					'content-type': 'message/rfc822',
					'x-bridge-timestamp': timestamp,
					'x-bridge-nonce': nonce,
					'x-bridge-content-sha256': bodyHash,
					'x-bridge-signature': signature,
					'x-idempotency-key': idempotencyKey,
					'x-mail-account': account,
				},
				body,
				signal: controller.signal,
			});
			if (response.ok) {
				await response.arrayBuffer();
				return { idempotencyKey, attempts: attempt };
			}
			const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
			lastError = Object.assign(new Error(`Bridge Sent append rejected with status ${response.status}`), {
				code: `BRIDGE_HTTP_${response.status}`,
				retryable,
			});
			if (!retryable) throw lastError;
		} catch (error) {
			if (controller.signal.aborted || error?.name === 'AbortError') {
				lastError = Object.assign(new Error('Bridge Sent append timed out'), { code: 'BRIDGE_TIMEOUT', retryable: true });
			} else if (error === lastError) {
				// 已完成脱敏和分类。
			} else {
				lastError = Object.assign(new Error('Bridge Sent append network failure'), {
					code: 'BRIDGE_NETWORK_ERROR', retryable: true,
				});
			}
			if (!lastError.retryable) throw lastError;
		} finally {
			clearTimeout(timer);
		}
		if (attempt < attempts) await wait(Math.min(1_000, 100 * (2 ** (attempt - 1))));
	}
	throw lastError;
}

const cfEmailService = {
	buildRawMime,
	syncToStalwartSent,

	async sendRaw(env, { from, to, rawMime }) {
		if (!env.EMAIL) {
			const error = new Error('EMAIL binding not configured');
			error.code = 'E_NO_BINDING';
			throw error;
		}
		const fromEmail = _extractEmail(from);
		const recipients = _arrayify(to).map(_extractEmail).filter(Boolean);
		if (!fromEmail || recipients.length !== 1) {
			const error = new Error('Invalid raw email envelope');
			error.code = 'E_INVALID_ENVELOPE';
			throw error;
		}
		const bytes = rawMime instanceof ArrayBuffer
			? new Uint8Array(rawMime)
			: new Uint8Array(rawMime.buffer, rawMime.byteOffset, rawMime.byteLength);
		const results = [];
		for (const recipient of recipients) {
			try {
				const message = new EmailMessage(fromEmail, recipient, new Response(bytes).body);
				const response = await env.EMAIL.send(message);
				results.push({ ok: true, messageId: response?.messageId || null });
			} catch (error) {
				// 地址、MIME 和底层异常文本都不进入日志。
				console.warn('[CF Email] raw delivery failed', { code: error?.code || 'UNKNOWN' });
				results.push({ ok: false, errorCode: error?.code || 'UNKNOWN' });
			}
		}
		if (!results.some(item => item.ok)) {
			const error = new Error('Raw email delivery failed');
			error.code = 'E_RAW_DELIVERY';
			throw error;
		}
		return { success: true, results };
	},

	async send(env, form) {

		if (!env.EMAIL) {
			const err = new Error('EMAIL binding not configured in wrangler.toml');
			err.code = 'E_NO_BINDING';
			throw err;
		}

		const toList = _arrayify(form.to);
		const ccList = _arrayify(form.cc);
		const bccList = _arrayify(form.bcc);

		const envelopeRecipients = [...toList, ...ccList, ...bccList]
			.map(_extractEmail)
			.filter(Boolean);

		if (envelopeRecipients.length === 0) {
			const err = new Error('No recipients specified');
			err.code = 'E_NO_RECIPIENTS';
			throw err;
		}
		if (envelopeRecipients.length > 50) {
			const err = new Error(
				`CF Email: ${envelopeRecipients.length} recipients exceeds the 50-recipient limit`
			);
			err.code = 'E_TOO_MANY_RECIPIENTS';
			throw err;
		}

		const fromEmail = _extractEmail(form.from);
		if (!fromEmail) {
			const err = new Error('Invalid from address');
			err.code = 'E_INVALID_FROM';
			throw err;
		}

		const rawMime = _buildRawMime(form, fromEmail);

		const results = [];
		let lastErr = null;
		for (const rcpt of envelopeRecipients) {
			try {
				const msg = new EmailMessage(fromEmail, rcpt, rawMime);
				const r = await env.EMAIL.send(msg);
				results.push({ rcpt, ok: true, messageId: r?.messageId || null });
			} catch (e) {
				console.error(`[CF Email] send to ${rcpt} failed:`, e.code || '', e.message || e);
				results.push({ rcpt, ok: false, error: e.message || String(e) });
				lastErr = e;
			}
		}

		const okCount = results.filter(r => r.ok).length;
		if (okCount === 0) {
			throw lastErr || new Error('All recipients failed');
		}

		console.log(`[CF Email] sent to ${okCount}/${results.length} recipients`);

		// Sync to Stalwart "Sent Items" so Web UI / API / Agent sends are also
		// visible alongside Outlook's IMAP-APPEND'd copies. Non-fatal: the email
		// is already delivered to the recipient — Sent sync is a convenience.
		// Skipped when the caller (e.g. Mail Bridge SMTP relay) tells us the
		// originating client already APPEND'd a copy.
		//
		// The APPEND'd copy MUST carry CF's Message-ID, not the one we built into
		// rawMime: CF rewrites that header on the way out, so the recipient — and
		// therefore the `In-Reply-To` of any reply — references CF's id. Keeping
		// our own id here would leave every reply unable to thread against the
		// sent message in Outlook. Verified 2026-07-28 by round-trip probe.
		// Multi-recipient sends get one id per recipient; we use the first, which
		// is also the one persisted on the email row.
		if (env.MAIL_BRIDGE_URL && env.MAIL_BRIDGE_HMAC_KEY && !form.skipSentSync) {
			const firstOk = results.find(r => r.ok && r.messageId);
			if (!firstOk) {
				console.warn('[CF Email] no messageId returned; Sent copy keeps the local Message-ID (replies may not thread)');
			}
			const sentMime = firstOk ? _replaceMessageId(rawMime, firstOk.messageId) : rawMime;
			try {
				await enqueueSentSync(env, { account: fromEmail, rawMime: sentMime }, {
					deliver: syncToStalwartSent,
				});
			} catch (e) {
				console.warn(`[CF Email] Stalwart Sent sync failed (non-fatal): ${e.message}`);
			}
		}

		return { success: true, results };
	}
};

/**
 * Swap the top-level `Message-ID:` header for the one CF actually sent under.
 * Scoped to the header block on purpose — a forwarded message quoted in the
 * body can legitimately contain its own `Message-ID:` line, and rewriting that
 * would corrupt the quoted original.
 */
function _replaceMessageId(rawMime, messageId) {
	const id = String(messageId || '').trim().replace(/^<|>$/g, '');
	if (!id) return rawMime;

	const sep = rawMime.indexOf('\r\n\r\n');
	if (sep < 0) return rawMime;

	const head = rawMime.slice(0, sep);
	// `[^\r\n]*` rather than `.*$` so the CRLF terminator survives the swap.
	const swapped = head.replace(/^Message-ID:[^\r\n]*/im, `Message-ID: <${id}>`);
	return swapped + rawMime.slice(sep);
}

// ============================================================================
// Raw MIME builder
// ============================================================================

export function buildRawMime(form, fromEmail = _extractEmail(form?.from)) {

	const fromHeader = _formatAddress(form.from);
	const toList = _arrayify(form.to).map(_formatAddress);
	const ccList = _arrayify(form.cc).map(_formatAddress);

	const html = form.html || '';
	const text = form.text || '';
	const attachments = Array.isArray(form.attachments)
		? form.attachments.filter(a => a && a.content && a.filename)
		: [];

	const hasHtml = !!html;
	const hasText = !!text;
	const hasAttachments = attachments.length > 0;

	const lines = [];

	// ---- Top-level headers ----
	lines.push(`From: ${fromHeader}`);
	if (toList.length) lines.push(`To: ${toList.join(', ')}`);
	if (ccList.length) lines.push(`Cc: ${ccList.join(', ')}`);
	// Bcc must NOT appear in the rendered MIME headers.
	lines.push(`Subject: ${_encodeHeaderWord(form.subject || '')}`);
	lines.push(`Date: ${new Date().toUTCString()}`);
	lines.push(`Message-ID: ${_generateMessageId(fromEmail)}`);
	lines.push('MIME-Version: 1.0');

	if (form.replyTo) {
		lines.push(`Reply-To: ${_formatAddress(form.replyTo)}`);
	}

	// Custom headers (In-Reply-To, References, X-*) — reject anything we own
	if (form.headers && typeof form.headers === 'object') {
		const reserved = new Set([
			'from', 'to', 'cc', 'bcc', 'subject', 'date',
			'message-id', 'mime-version', 'reply-to',
			'content-type', 'content-transfer-encoding', 'content-disposition',
		]);
		for (const [k, v] of Object.entries(form.headers)) {
			if (v == null) continue;
			if (reserved.has(k.toLowerCase())) continue;
			lines.push(`${k}: ${v}`);
		}
	}

	// ---- Body ----
	if (!hasAttachments) {
		_appendBody(lines, hasHtml, hasText, html, text, /*nestedUnderMixed*/ false, null);
	} else {
		const mix = _randomBoundary('mix');
		lines.push(`Content-Type: multipart/mixed; boundary="${mix}"`);
		lines.push('');
		_appendBody(lines, hasHtml, hasText, html, text, /*nestedUnderMixed*/ true, mix);
		for (const att of attachments) {
			_appendAttachment(lines, att, mix);
		}
		lines.push(`--${mix}--`);
	}

	return lines.join('\r\n');
}

const _buildRawMime = buildRawMime;

function _appendBody(lines, hasHtml, hasText, html, text, nested, mixBoundary) {

	if (!hasHtml && !hasText) {
		// CF requires a body. Emit a minimal text/plain placeholder.
		if (nested) {
			lines.push(`--${mixBoundary}`);
			lines.push('Content-Type: text/plain; charset=utf-8');
			lines.push('Content-Transfer-Encoding: 7bit');
			lines.push('');
			lines.push('');
		} else {
			lines.push('Content-Type: text/plain; charset=utf-8');
			lines.push('Content-Transfer-Encoding: 7bit');
			lines.push('');
			lines.push('');
		}
		return;
	}

	if (hasHtml && hasText) {
		const alt = _randomBoundary('alt');
		if (nested) {
			lines.push(`--${mixBoundary}`);
			lines.push(`Content-Type: multipart/alternative; boundary="${alt}"`);
			lines.push('');
		} else {
			lines.push(`Content-Type: multipart/alternative; boundary="${alt}"`);
			lines.push('');
		}
		lines.push(`--${alt}`);
		lines.push('Content-Type: text/plain; charset=utf-8');
		lines.push('Content-Transfer-Encoding: base64');
		lines.push('');
		lines.push(_splitBase64(_utf8ToBase64(text)));
		lines.push(`--${alt}`);
		lines.push('Content-Type: text/html; charset=utf-8');
		lines.push('Content-Transfer-Encoding: base64');
		lines.push('');
		lines.push(_splitBase64(_utf8ToBase64(html)));
		lines.push(`--${alt}--`);
		return;
	}

	const ct = hasHtml ? 'text/html' : 'text/plain';
	const body = hasHtml ? html : text;
	if (nested) {
		lines.push(`--${mixBoundary}`);
		lines.push(`Content-Type: ${ct}; charset=utf-8`);
		lines.push('Content-Transfer-Encoding: base64');
		lines.push('');
		lines.push(_splitBase64(_utf8ToBase64(body)));
	} else {
		lines.push(`Content-Type: ${ct}; charset=utf-8`);
		lines.push('Content-Transfer-Encoding: base64');
		lines.push('');
		lines.push(_splitBase64(_utf8ToBase64(body)));
	}
}

function _appendAttachment(lines, att, mixBoundary) {

	const type = att.contentType || att.mimeType || att.mime_type || att.type || 'application/octet-stream';
	const filename = att.filename || 'attachment';
	const encodedName = _encodeFilenameParam(filename);
	const isInline = att.contentId || att.disposition === 'inline';

	lines.push(`--${mixBoundary}`);
	lines.push(`Content-Type: ${type}; name="${encodedName}"`);
	if (isInline) {
		lines.push(`Content-Disposition: inline; filename="${encodedName}"`);
	} else {
		lines.push(`Content-Disposition: attachment; filename="${encodedName}"`);
	}
	lines.push('Content-Transfer-Encoding: base64');
	if (att.contentId) {
		const cid = String(att.contentId).replace(/^<|>$/g, '');
		lines.push(`Content-ID: <${cid}>`);
	}
	lines.push('');
	lines.push(_splitBase64(_attachmentContentToBase64(att.content)));
}

// ============================================================================
// Encoding helpers
// ============================================================================

function _arrayify(v) {
	if (v == null) return [];
	return Array.isArray(v) ? v : [v];
}

function _extractEmail(addr) {
	if (!addr) return null;
	if (typeof addr === 'object' && addr.email) return String(addr.email).trim();
	const s = String(addr).trim();
	const m = s.match(/<([^>]+)>/);
	return m ? m[1].trim() : s;
}

function _formatAddress(addr) {
	if (!addr) return '';
	if (typeof addr === 'object' && addr.email) {
		const email = String(addr.email).trim();
		return addr.name ? `${_encodeHeaderWord(String(addr.name))} <${email}>` : email;
	}
	const s = String(addr).trim();
	const m = s.match(/^(.+?)\s*<(.+?)>\s*$/);
	if (m) return `${_encodeHeaderWord(m[1].trim())} <${m[2].trim()}>`;
	return s;
}

function _encodeHeaderWord(text) {
	if (!text) return '';
	if (/^[\x20-\x7E]*$/.test(text)) return text;
	return `=?UTF-8?B?${_utf8ToBase64(text)}?=`;
}

function _encodeFilenameParam(filename) {
	if (!filename) return 'attachment';
	if (/^[\x20-\x7E]*$/.test(filename)) return filename;
	return `=?UTF-8?B?${_utf8ToBase64(filename)}?=`;
}

function _utf8ToBase64(text) {
	if (!text) return '';
	return btoa(unescape(encodeURIComponent(text)));
}

function _splitBase64(b64) {
	if (!b64) return '';
	const out = [];
	for (let i = 0; i < b64.length; i += 76) out.push(b64.slice(i, i + 76));
	return out.join('\r\n');
}

function _attachmentContentToBase64(content) {
	// String → assumed to be base64 already (per caller contract).
	if (typeof content === 'string') {
		return content.replace(/\s+/g, '');
	}
	// Binary → encode to base64.
	let bytes;
	if (content instanceof Uint8Array) {
		bytes = content;
	} else if (content instanceof ArrayBuffer) {
		bytes = new Uint8Array(content);
	} else if (ArrayBuffer.isView(content)) {
		bytes = new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
	} else {
		throw new Error('Unsupported attachment content type');
	}
	// btoa requires a latin1 string; chunked conversion avoids the call-stack blowup
	// from String.fromCharCode(...largeArray).
	let binary = '';
	const CHUNK = 0x8000;
	for (let i = 0; i < bytes.length; i += CHUNK) {
		binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
	}
	return btoa(binary);
}

function _randomBoundary(prefix) {
	const rand = crypto.randomUUID().replace(/-/g, '');
	return `_CM_${prefix}_${rand}`;
}

function _generateMessageId(fromEmail) {
	const domain = (fromEmail.split('@')[1] || 'localhost').trim();
	const rand = crypto.randomUUID();
	return `<${rand}@${domain}>`;
}

export default cfEmailService;
