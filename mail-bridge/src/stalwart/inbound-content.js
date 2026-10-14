/**
 * [INPUT]: PostalMime 解码 MIME；node:crypto 计算内容摘要。
 * [OUTPUT]: inboundContentIdentity 提供消息标识和语义内容摘要。
 * [POS]: 入站重复核验边界；忽略传输头，保留正文和全部附件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import PostalMime from 'postal-mime';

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

export async function inboundContentIdentity(rawMime) {
	// 内嵌邮件必须作为完整附件核验，不能展开后丢失内层邮件头。
	const email = await PostalMime.parse(rawMime, {
		attachmentEncoding: 'arraybuffer', forceRfc822Attachments: true,
	});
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
