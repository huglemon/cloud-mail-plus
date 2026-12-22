/**
 * [INPUT]: PostalMime 解码 MIME；node:crypto 计算内容摘要。
 * [OUTPUT]: inboundContentIdentity 提供消息标识和语义内容摘要（兼容 UTF-7 等非常见字符集）。
 * [POS]: 入站重复核验边界；忽略传输头，保留正文和全部附件，不修改原始 MIME。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import PostalMime from 'postal-mime';

const charsetSupportCache = new Map();

function isSupportedCharset(charset) {
	const key = String(charset || '').trim().toLowerCase();
	if (!key) return false;
	if (charsetSupportCache.has(key)) return charsetSupportCache.get(key);
	let supported = false;
	try {
		new TextDecoder(key);
		supported = true;
	} catch {
		supported = false;
	}
	charsetSupportCache.set(key, supported);
	return supported;
}

/** RFC 2152 UTF-7 解码，仅用于计算语义摘要，不改写投递的原始 MIME。 */
function decodeUtf7(input) {
	return String(input || '').replace(/\+([A-Za-z0-9+/]*)-?/g, (_match, encoded) => {
		if (!encoded) return '+';
		const padded = encoded + '='.repeat((4 - (encoded.length % 4)) % 4);
		const bytes = Buffer.from(padded, 'base64');
		let out = '';
		for (let i = 0; i + 1 < bytes.length; i += 2) {
			out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
		}
		return out;
	});
}

function decodeRfc2047Payload(encoding, payload) {
	if (encoding.toUpperCase() === 'B') {
		return Buffer.from(payload, 'base64');
	}
	const bytes = [];
	for (let i = 0; i < payload.length; i += 1) {
		const ch = payload[i];
		if (ch === '_') {
			bytes.push(0x20);
		} else if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(payload.slice(i + 1, i + 3))) {
			bytes.push(Number.parseInt(payload.slice(i + 1, i + 3), 16));
			i += 2;
		} else {
			bytes.push(ch.charCodeAt(0) & 0xff);
		}
	}
	return Buffer.from(bytes);
}

function normalizeUnsupportedCharsets(rawMime) {
	const source = Buffer.isBuffer(rawMime) ? rawMime : Buffer.from(rawMime);
	const latin1 = source.toString('latin1');
	const normalizedWords = latin1.replace(
		/=\?([^?\s]+)\?([QqBb])\?([^?\s]*)\?=/g,
		(match, charset, encoding, payload) => {
			if (isSupportedCharset(charset)) return match;
			const lower = charset.trim().toLowerCase();
			if (lower === 'utf-7' || lower === 'utf7' || lower === 'csunicode11utf7') {
				const ascii = decodeRfc2047Payload(encoding, payload).toString('latin1');
				const decoded = decodeUtf7(ascii);
				return `=?UTF-8?B?${Buffer.from(decoded, 'utf8').toString('base64')}?=`;
			}
			// 未知字符集降级为 iso-8859-1 单字节无损映射，确保不同字节仍产生不同摘要。
			return `=?iso-8859-1?${encoding}?${payload}?=`;
		},
	);
	const normalizedParams = normalizedWords.replace(
		/(charset\s*=\s*"?)([A-Za-z0-9._-]+)("?)/gi,
		(match, prefix, charset, suffix) => (
			isSupportedCharset(charset) ? match : `${prefix}iso-8859-1${suffix}`
		),
	);
	return Buffer.from(normalizedParams, 'latin1');
}

function sha256(value) {
	return createHash('sha256').update(value).digest('hex');
}

/** 仅统一换行；不裁剪正文空格或改写 HTML。 */
function text(value) {
	return value == null ? null : String(value).replace(/\r\n/g, '\n');
}

function address(value) {
	if (!value) return null;
	return {
		name: value.name || '',
		address: value.address || null,
		group: value.group?.map(address) || null,
	};
}

async function parseMimeForIdentity(rawMime) {
	const options = { attachmentEncoding: 'arraybuffer', forceRfc822Attachments: true };
	try {
		return await PostalMime.parse(rawMime, options);
	} catch (error) {
		if (error?.code !== 'ERR_ENCODING_NOT_SUPPORTED') throw error;
		return await PostalMime.parse(normalizeUnsupportedCharsets(rawMime), options);
	}
}

export async function inboundContentIdentity(rawMime) {
	// 内嵌邮件必须作为完整附件核验，不能展开后丢失内层邮件头。
	const email = await parseMimeForIdentity(rawMime);
	const messageId = email.messageId?.trim();
	if (!messageId || !email.from?.address) return null;
	const content = {
		messageId,
		from: address(email.from), sender: address(email.sender),
		to: (email.to || []).map(address), cc: (email.cc || []).map(address),
		bcc: (email.bcc || []).map(address), replyTo: (email.replyTo || []).map(address),
		subject: email.subject ?? null, date: email.date ?? null,
		inReplyTo: email.inReplyTo ?? null, references: email.references ?? null,
		text: text(email.text), html: text(email.html),
		attachments: email.attachments.map((attachment) => ({
			filename: attachment.filename, mimeType: attachment.mimeType,
			disposition: attachment.disposition, related: attachment.related ?? false,
			contentId: attachment.contentId ?? null, description: attachment.description ?? null,
			method: attachment.method ?? null,
			digest: sha256(Buffer.from(attachment.content)),
		})),
	};
	return { messageId, digest: sha256(JSON.stringify(content)) };
}
