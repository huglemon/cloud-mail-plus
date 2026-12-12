/**
 * [INPUT]: 依赖 email/att/account 的 D1 表、attService 的存储读取、settingService 的 r2Domain、HTML 清洗与纯文本工具。
 * [OUTPUT]: 导出 aiMailboxService：邮箱未读汇总、邮件列表/详情/附件读取、草稿创建/读取/修改，以及发送前的草稿装载与落账。
 * [POS]: 外部 AI 的唯一邮件数据面。所有查询强制按令牌邮箱作用域过滤；草稿复用 email 表的 SEND+SAVING 行，发送交给 emailService。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import orm from '../entity/orm';
import email from '../entity/email';
import { att } from '../entity/att';
import { emailConst, isDel, attConst } from '../const/entity-const';
import { and, asc, desc, eq, gt, gte, inArray, like, lt, lte, ne, or, sql } from 'drizzle-orm';
import AiAccessError from '../error/ai-access-error';
import { aiAccessConst } from '../const/ai-access-const';
import aiAccessService from './ai-access-service';
import attService from './att-service';
import settingService from './setting-service';
import domainUtils from '../utils/domain-uitls';
import { htmlToPlainText } from '../utils/html-utils';
import { sanitizeOutgoingHtml } from '../utils/ai-html-sanitizer';
import fileUtils from '../utils/file-utils';
import verifyUtils from '../utils/verify-utils';

const encoder = new TextEncoder();
const ATTACHMENT_PATH = '/api/external/ai/v1/messages';

function parseJsonArray(value) {
	try {
		const parsed = JSON.parse(value || '[]');
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function sanitizeHeaderText(value, max = 200) {
	return String(value || '').replace(/[\r\n]/g, ' ').trim().slice(0, max);
}

function sanitizeMessageId(value) {
	return String(value || '').replace(/[\r\n]/g, '').trim().slice(0, 998);
}

function toAddress(address, name = '') {
	const value = String(address || '').trim();
	if (!value) return null;
	return { address: value, name: sanitizeHeaderText(name, 100) };
}

function addressList(value) {
	return parseJsonArray(value)
		.map(item => (typeof item === 'string' ? toAddress(item) : toAddress(item?.address, item?.name)))
		.filter(Boolean);
}

function normalizeAddressList(value, field, { required = true } = {}) {
	if (value == null) {
		if (required) throw new AiAccessError('recipients_required', `${field} is required`, 400);
		return null;
	}
	const source = Array.isArray(value) ? value : [value];
	const seen = new Set();
	const result = [];
	for (const item of source) {
		const address = typeof item === 'string' ? item : item?.address;
		const name = typeof item === 'string' ? '' : (item?.name || '');
		const trimmed = String(address || '').trim();
		if (!trimmed || !verifyUtils.isEmail(trimmed)) {
			throw new AiAccessError('invalid_recipient', `Invalid recipient in ${field}: ${trimmed || '(empty)'}`, 400);
		}
		const key = trimmed.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		result.push({ address: trimmed, name: sanitizeHeaderText(name, 100) });
	}
	if (result.length === 0) {
		if (required) {
			throw new AiAccessError('recipients_required', `${field} must contain at least one recipient`, 400);
		}
		return null;
	}
	if (result.length > aiAccessConst.maxRecipientsPerDraft) {
		throw new AiAccessError(
			'too_many_recipients',
			`At most ${aiAccessConst.maxRecipientsPerDraft} recipients per message`,
			400,
		);
	}
	return result;
}

function storedAddressList(row) {
	const recipient = addressList(row.recipient);
	if (recipient.length > 0) return recipient;
	if (row.toEmail) return [toAddress(row.toEmail, row.toName)];
	return [];
}

function normalizeSubject(value, { required = true } = {}) {
	if (value == null || String(value).trim() === '') {
		if (required) throw new AiAccessError('subject_required', 'subject is required', 400);
		return null;
	}
	const subject = String(value).trim();
	if (subject.length > aiAccessConst.maxSubjectLength) {
		throw new AiAccessError(
			'subject_too_long',
			`subject must be at most ${aiAccessConst.maxSubjectLength} characters`,
			400,
		);
	}
	if (/[\r\n]/.test(subject)) {
		throw new AiAccessError('invalid_request', 'subject must not contain line breaks', 400);
	}
	return subject;
}

function normalizeBodyText(value, field) {
	const text = String(value || '');
	if (encoder.encode(text).byteLength > aiAccessConst.maxBodyBytes) {
		throw new AiAccessError('body_too_large', `${field} exceeds ${aiAccessConst.maxBodyBytes} bytes`, 413);
	}
	return text;
}

function normalizeBody(htmlValue, textValue, existing = {}) {
	const hasHtml = htmlValue !== undefined;
	const hasText = textValue !== undefined;

	if (!hasHtml && !hasText) {
		return {
			html: existing.content || '',
			text: existing.text || '',
		};
	}

	let html = hasHtml ? String(htmlValue || '') : (existing.content || '');
	if (hasHtml && encoder.encode(html).byteLength > aiAccessConst.maxBodyBytes) {
		throw new AiAccessError('body_too_large', `html exceeds ${aiAccessConst.maxBodyBytes} bytes`, 413);
	}
	if (hasHtml) html = sanitizeOutgoingHtml(html);

	let text = hasText ? normalizeBodyText(textValue, 'text') : (existing.text || '');
	if (hasHtml && !hasText) text = htmlToPlainText(html);

	if (!html && !text) {
		throw new AiAccessError('body_required', 'At least one of html or text is required', 400);
	}
	return { html, text };
}

function normalizeAttachments(value) {
	if (value == null) return null;
	if (!Array.isArray(value)) {
		throw new AiAccessError('invalid_attachment', 'attachments must be an array', 400);
	}
	if (value.length > aiAccessConst.maxAttachmentsPerDraft) {
		throw new AiAccessError(
			'too_many_attachments',
			`At most ${aiAccessConst.maxAttachmentsPerDraft} attachments per draft`,
			400,
		);
	}

	let total = 0;
	const result = [];
	for (const item of value) {
		const filename = sanitizeHeaderText(
			String(item?.filename || '').trim().split(/[\\/]/).pop(),
			255,
		);
		if (!filename) {
			throw new AiAccessError('invalid_attachment', 'Each attachment needs a filename', 400);
		}
		const raw = item?.content;
		if (typeof raw !== 'string' || raw.trim() === '') {
			throw new AiAccessError('invalid_attachment', `Attachment ${filename} has no base64 content`, 400);
		}
		let bytes;
		try {
			bytes = fileUtils.base64ToUint8Array(fileUtils.base64ToDataStr(raw).replace(/\s/g, ''));
		} catch {
			throw new AiAccessError('invalid_attachment', `Attachment ${filename} is not valid base64`, 400);
		}
		if (bytes.byteLength === 0) {
			throw new AiAccessError('invalid_attachment', `Attachment ${filename} is empty`, 400);
		}
		if (bytes.byteLength > aiAccessConst.maxAttachmentBytes) {
			throw new AiAccessError(
				'attachment_too_large',
				`Attachment ${filename} exceeds ${aiAccessConst.maxAttachmentBytes} bytes`,
				413,
			);
		}
		total += bytes.byteLength;
		if (total > aiAccessConst.maxTotalAttachmentBytes) {
			throw new AiAccessError(
				'attachments_too_large',
				`Attachments exceed ${aiAccessConst.maxTotalAttachmentBytes} bytes`,
				413,
			);
		}
		const mimeType = String(item?.mimeType || item?.type || 'application/octet-stream').trim();
		if (!/^[\w.+-]+\/[\w.+-]+$/.test(mimeType)) {
			throw new AiAccessError('invalid_attachment', `Attachment ${filename} has an invalid MIME type`, 400);
		}
		result.push({ filename, content: fileUtils.buffToBase64(bytes), type: mimeType, size: bytes.byteLength });
	}
	return result;
}

function parseDelivery(row) {
	if (!row.message) return null;
	try {
		return JSON.parse(row.message);
	} catch {
		return null;
	}
}

export function statusLabel(status) {
	const labels = {
		[emailConst.status.RECEIVE]: 'received',
		[emailConst.status.SENT]: 'sent',
		[emailConst.status.DELIVERED]: 'delivered',
		[emailConst.status.BOUNCED]: 'bounced',
		[emailConst.status.COMPLAINED]: 'complained',
		[emailConst.status.DELAYED]: 'delayed',
		[emailConst.status.SAVING]: 'saving',
		[emailConst.status.NOONE]: 'no_recipient',
		[emailConst.status.FAILED]: 'failed',
	};
	return labels[status] || 'unknown';
}

function toUtcSecond(value, field, { endOfDay = false } = {}) {
	const text = String(value).trim();
	const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
	const date = isDateOnly
		? new Date(`${text}T${endOfDay ? '23:59:59' : '00:00:00'}.000Z`)
		: new Date(text);
	if (Number.isNaN(date.getTime())) {
		throw new AiAccessError('invalid_date', `${field} must be an ISO 8601 date or datetime`, 400);
	}
	return date.toISOString().slice(0, 19).replace('T', ' ');
}

function attachmentDto(row, { downloadable = true } = {}) {
	const inline = Boolean(row.contentId) || row.disposition === 'inline';
	return {
		attachmentId: row.attId,
		filename: row.filename || '',
		mimeType: row.mimeType || 'application/octet-stream',
		size: row.size || 0,
		inline,
		contentId: row.contentId || null,
		downloadPath: downloadable ? `${ATTACHMENT_PATH}/${row.emailId}/attachments/${row.attId}` : null,
	};
}

async function resolveContentDomain(c, html) {
	if (!html || !html.includes('{{domain}}')) return html;
	try {
		const { r2Domain } = await settingService.query(c);
		const ossDomain = domainUtils.toOssDomain(r2Domain);
		return ossDomain ? html.replace(/{{domain}}/g, `${ossDomain}/`) : html;
	} catch {
		return html;
	}
}

function messageVisibility(mailbox) {
	return and(
		eq(email.accountId, mailbox.accountId),
		eq(email.userId, mailbox.userId),
		eq(email.isDel, isDel.NORMAL),
		ne(email.status, emailConst.status.SAVING),
	);
}

function scopePairCondition(auth) {
	return or(...auth.mailboxes.map(mailbox => and(
		eq(email.accountId, mailbox.accountId),
		eq(email.userId, mailbox.userId),
	)));
}

function draftVisibility(mailbox) {
	return and(
		eq(email.accountId, mailbox.accountId),
		eq(email.userId, mailbox.userId),
		eq(email.type, emailConst.type.SEND),
		eq(email.status, emailConst.status.SAVING),
		eq(email.isDel, isDel.NORMAL),
	);
}

async function loadAttachments(c, emailId, accountId) {
	return await orm(c).select().from(att).where(and(
		eq(att.emailId, emailId),
		eq(att.accountId, accountId),
	)).all();
}

async function findDraft(c, auth, draftId) {
	const rows = await orm(c).select().from(email).where(and(
		eq(email.emailId, draftId),
		eq(email.type, emailConst.type.SEND),
		eq(email.status, emailConst.status.SAVING),
		eq(email.isDel, isDel.NORMAL),
	)).all();
	const row = rows[0];
	if (!row) throw new AiAccessError('draft_not_found', 'Draft not found', 404);
	const mailbox = auth.mailboxes.find(item =>
		item.accountId === row.accountId && item.userId === row.userId);
	if (!mailbox) throw new AiAccessError('draft_not_found', 'Draft not found', 404);
	return { draft: row, mailbox };
}

function draftDto(draft, attachments, mailbox) {
	let metadata = {};
	try {
		metadata = JSON.parse(draft.aiMetadata || '{}');
	} catch {
		metadata = {};
	}
	return {
		draftId: draft.emailId,
		accountId: mailbox.accountId,
		mailbox: mailbox.email,
		to: storedAddressList(draft),
		subject: draft.subject || '',
		text: draft.text || '',
		html: draft.content || '',
		thread: {
			inReplyTo: draft.inReplyTo || '',
			references: draft.relation || '',
		},
		replyToEmailId: metadata.replyToEmailId || null,
		attachments: attachments.map(row => attachmentDto(row, { downloadable: false })),
		status: 'draft',
		createdAt: draft.createTime,
	};
}

function messageSummary(row, attachmentCount) {
	const inbound = row.type !== emailConst.type.SEND;
	return {
		emailId: row.emailId,
		direction: inbound ? 'inbound' : 'outbound',
		from: toAddress(row.sendEmail, row.name),
		to: storedAddressList(row),
		subject: row.subject || '',
		preview: (row.text || htmlToPlainText(row.content || '')).slice(0, 200),
		unread: inbound && row.unread === emailConst.unread.UNREAD,
		hasAttachments: attachmentCount > 0,
		thread: {
			messageId: row.messageId || '',
			inReplyTo: row.inReplyTo || '',
		},
		createdAt: row.createTime,
	};
}

const aiMailboxService = {

	async listMailboxSummaries(c, auth) {
		const rows = await orm(c).select({
			accountId: email.accountId,
			unread: sql`count(*)`,
		}).from(email).where(and(
			scopePairCondition(auth),
			eq(email.type, emailConst.type.RECEIVE),
			eq(email.unread, emailConst.unread.UNREAD),
			eq(email.isDel, isDel.NORMAL),
			ne(email.status, emailConst.status.SAVING),
		)).groupBy(email.accountId).all();
		const unreadByAccount = new Map(rows.map(row => [row.accountId, Number(row.unread) || 0]));

		return auth.mailboxes.map(mailbox => ({
			accountId: mailbox.accountId,
			address: mailbox.email,
			name: mailbox.name || '',
			unread: unreadByAccount.get(mailbox.accountId) || 0,
		}));
	},

	async listMessages(c, auth, query = {}) {
		const mailbox = aiAccessService.resolveMailbox(auth, query.mailbox);
		const direction = String(query.direction || 'all').toLowerCase();
		if (!['all', 'inbound', 'outbound'].includes(direction)) {
			throw new AiAccessError('invalid_request', 'direction must be inbound, outbound or all', 400);
		}

		const conditions = [messageVisibility(mailbox)];

		if (direction === 'inbound') conditions.push(eq(email.type, emailConst.type.RECEIVE));
		if (direction === 'outbound') conditions.push(eq(email.type, emailConst.type.SEND));

		if (query.unread != null) {
			const unread = String(query.unread).toLowerCase();
			if (!['true', 'false'].includes(unread)) {
				throw new AiAccessError('invalid_request', 'unread must be true or false', 400);
			}
			if (unread === 'true') {
				conditions.push(eq(email.type, emailConst.type.RECEIVE));
				conditions.push(eq(email.unread, emailConst.unread.UNREAD));
			}
		}

		if (query.since != null) conditions.push(gte(email.createTime, toUtcSecond(query.since, 'since')));
		if (query.until != null) conditions.push(lte(email.createTime, toUtcSecond(query.until, 'until', { endOfDay: true })));

		const search = String(query.q || '').trim();
		if (search) {
			if (search.length > aiAccessConst.maxSearchLength) {
				throw new AiAccessError('invalid_request', `q must be at most ${aiAccessConst.maxSearchLength} characters`, 400);
			}
			const pattern = `%${search}%`;
			conditions.push(or(
				like(email.subject, pattern),
				like(email.text, pattern),
				like(email.sendEmail, pattern),
				like(email.toEmail, pattern),
			));
		}

		const order = String(query.order || 'desc').toLowerCase();
		if (!['asc', 'desc'].includes(order)) {
			throw new AiAccessError('invalid_request', 'order must be asc or desc', 400);
		}
		let cursor = null;
		if (query.cursor != null && query.cursor !== '') {
			cursor = Number(query.cursor);
			if (!Number.isInteger(cursor) || cursor <= 0) {
				throw new AiAccessError('invalid_cursor', 'cursor must be a positive email id', 400);
			}
			conditions.push(order === 'asc' ? gt(email.emailId, cursor) : lt(email.emailId, cursor));
		}

		const limit = Math.min(50, Math.max(1, Number(query.limit) || 20));
		const rows = await orm(c).select().from(email)
			.where(and(...conditions))
			.orderBy(order === 'asc' ? asc(email.emailId) : desc(email.emailId))
			.limit(limit + 1).all();

		const hasMore = rows.length > limit;
		const page = rows.slice(0, limit);
		const ids = page.map(row => row.emailId);
		const attachmentRows = ids.length === 0 ? [] : await orm(c).select({
			emailId: att.emailId,
			attId: att.attId,
		}).from(att).where(and(
			inArray(att.emailId, ids),
			eq(att.accountId, mailbox.accountId),
		)).all();
		const counts = new Map();
		for (const row of attachmentRows) {
			counts.set(row.emailId, (counts.get(row.emailId) || 0) + 1);
		}

		return {
			mailbox: mailbox.email,
			accountId: mailbox.accountId,
			items: page.map(row => messageSummary(row, counts.get(row.emailId) || 0)),
			nextCursor: hasMore ? page[page.length - 1].emailId : null,
		};
	},

	async getMessage(c, auth, emailId) {
		const row = await orm(c).select().from(email).where(and(
			eq(email.emailId, emailId),
			eq(email.isDel, isDel.NORMAL),
			ne(email.status, emailConst.status.SAVING),
			scopePairCondition(auth),
		)).get();
		if (!row) throw new AiAccessError('message_not_found', 'Message not found', 404);
		const mailbox = auth.mailboxes.find(item =>
			item.accountId === row.accountId && item.userId === row.userId);
		if (!mailbox) throw new AiAccessError('message_not_found', 'Message not found', 404);

		const attachments = await loadAttachments(c, row.emailId, mailbox.accountId);
		const delivery = parseDelivery(row);
		const html = await resolveContentDomain(c, row.content || '');

		return {
			emailId: row.emailId,
			accountId: mailbox.accountId,
			mailbox: mailbox.email,
			direction: row.type === emailConst.type.SEND ? 'outbound' : 'inbound',
			from: toAddress(row.sendEmail, row.name),
			to: storedAddressList(row),
			cc: addressList(row.cc),
			bcc: addressList(row.bcc),
			subject: row.subject || '',
			text: row.text || '',
			html,
			htmlTrust: 'untrusted',
			unread: row.type !== emailConst.type.SEND && row.unread === emailConst.unread.UNREAD,
			thread: {
				messageId: row.messageId || '',
				inReplyTo: row.inReplyTo || '',
				references: row.relation || '',
			},
			attachments: attachments.map(attachmentDto),
			delivery: row.type === emailConst.type.SEND ? {
				status: statusLabel(row.status),
				hardBounce: row.status === emailConst.status.BOUNCED && delivery?.bounceType === 'hard',
				terminal: delivery?.terminal === true,
			} : null,
			createdAt: row.createTime,
		};
	},

	async getAttachment(c, auth, emailId, attachmentId) {
		const message = await orm(c).select().from(email).where(and(
			eq(email.emailId, emailId),
			eq(email.isDel, isDel.NORMAL),
			ne(email.status, emailConst.status.SAVING),
			scopePairCondition(auth),
		)).get();
		if (!message) throw new AiAccessError('attachment_not_found', 'Attachment not found', 404);
		const mailbox = auth.mailboxes.find(item =>
			item.accountId === message.accountId && item.userId === message.userId);
		if (!mailbox) throw new AiAccessError('attachment_not_found', 'Attachment not found', 404);

		const attachment = await orm(c).select().from(att).where(and(
			eq(att.attId, attachmentId),
			eq(att.emailId, emailId),
			eq(att.accountId, mailbox.accountId),
		)).get();
		if (!attachment) throw new AiAccessError('attachment_not_found', 'Attachment not found', 404);

		const bytes = await attService.fetchBytes(c, attachment);
		if (attachment.size > 0 && bytes.byteLength === 0) {
			throw new AiAccessError('attachment_unavailable', 'Attachment is no longer available', 409);
		}
		return { mailbox, message, attachment, bytes };
	},

	async createDraft(c, auth, body = {}) {
		const mailbox = aiAccessService.resolveMailbox(auth, body.mailbox);

		let replyTarget = null;
		if (body.replyToEmailId != null) {
			const replyId = Number(body.replyToEmailId);
			if (!Number.isInteger(replyId) || replyId <= 0) {
				throw new AiAccessError('invalid_request', 'replyToEmailId must be a positive email id', 400);
			}
			replyTarget = await orm(c).select().from(email).where(and(
				messageVisibility(mailbox),
				eq(email.emailId, replyId),
			)).get();
			if (!replyTarget) {
				throw new AiAccessError('reply_target_not_found', 'Reply target not found', 404);
			}
		}

		let to = normalizeAddressList(body.to, 'to', { required: !replyTarget });
		if (!to && replyTarget) {
			const replyAddress = String(replyTarget.sendEmail || '').trim();
			if (!verifyUtils.isEmail(replyAddress)) {
				throw new AiAccessError('invalid_recipient', 'Reply target has no valid sender address', 409);
			}
			to = [{ address: replyAddress, name: sanitizeHeaderText(replyTarget.name, 100) }];
		}

		let subject = normalizeSubject(body.subject, { required: !replyTarget });
		if (!subject && replyTarget) {
			const original = sanitizeHeaderText(replyTarget.subject, aiAccessConst.maxSubjectLength);
			subject = normalizeSubject(/^re:/i.test(original) ? original : `Re: ${original || '(no subject)'}`);
		}

		const normalizedBody = normalizeBody(body.html, body.text);
		const attachments = normalizeAttachments(body.attachments);
		const inReplyTo = sanitizeMessageId(replyTarget?.messageId);
		const relation = sanitizeMessageId(replyTarget ? (replyTarget.relation || replyTarget.messageId) : '');

		const inserted = await orm(c).insert(email).values({
			sendEmail: mailbox.email,
			name: mailbox.name || '',
			accountId: mailbox.accountId,
			userId: mailbox.userId,
			subject,
			text: normalizedBody.text,
			content: normalizedBody.html,
			cc: '[]',
			bcc: '[]',
			recipient: JSON.stringify(to),
			toEmail: to[0].address,
			toName: to[0].name || '',
			inReplyTo,
			relation,
			messageId: '',
			envelopeFrom: '',
			type: emailConst.type.SEND,
			status: emailConst.status.SAVING,
			aiMetadata: JSON.stringify({
				source: 'external-ai',
				tokenId: auth.tokenId,
				replyToEmailId: replyTarget?.emailId || null,
			}),
			isDel: isDel.NORMAL,
		}).returning().get();

		try {
			if (attachments && attachments.length > 0) {
				await attService.saveSendAtt(c, attachments, mailbox.userId, mailbox.accountId, inserted.emailId);
			}
		} catch (error) {
			await attService.removeByEmailIds(c, [inserted.emailId]).catch(() => {});
			await orm(c).delete(email).where(eq(email.emailId, inserted.emailId)).run();
			throw error;
		}

		const storedAttachments = await loadAttachments(c, inserted.emailId, mailbox.accountId);
		return draftDto(inserted, storedAttachments, mailbox);
	},

	async getDraft(c, auth, draftId) {
		const { draft, mailbox } = await findDraft(c, auth, draftId);
		const attachments = await loadAttachments(c, draft.emailId, mailbox.accountId);
		return draftDto(draft, attachments, mailbox);
	},

	async updateDraft(c, auth, draftId, body = {}) {
		const { draft, mailbox } = await findDraft(c, auth, draftId);
		const updates = {};

		if (body.to !== undefined) {
			const to = normalizeAddressList(body.to, 'to');
			updates.recipient = JSON.stringify(to);
			updates.toEmail = to[0].address;
			updates.toName = to[0].name || '';
		}
		if (body.subject !== undefined) {
			updates.subject = normalizeSubject(body.subject);
		}
		if (body.html !== undefined || body.text !== undefined) {
			const normalizedBody = normalizeBody(body.html, body.text, draft);
			updates.content = normalizedBody.html;
			updates.text = normalizedBody.text;
		}

		if (body.replyToEmailId === null) {
			updates.inReplyTo = '';
			updates.relation = '';
			updates.aiMetadata = JSON.stringify({
				source: 'external-ai',
				tokenId: auth.tokenId,
				replyToEmailId: null,
			});
		} else if (body.replyToEmailId !== undefined) {
			const replyId = Number(body.replyToEmailId);
			if (!Number.isInteger(replyId) || replyId <= 0) {
				throw new AiAccessError('invalid_request', 'replyToEmailId must be a positive email id', 400);
			}
			const replyTarget = await orm(c).select().from(email).where(and(
				messageVisibility(mailbox),
				eq(email.emailId, replyId),
			)).get();
			if (!replyTarget) {
				throw new AiAccessError('reply_target_not_found', 'Reply target not found', 404);
			}
			updates.inReplyTo = sanitizeMessageId(replyTarget.messageId);
			updates.relation = sanitizeMessageId(replyTarget.relation || replyTarget.messageId);
			updates.aiMetadata = JSON.stringify({
				source: 'external-ai',
				tokenId: auth.tokenId,
				replyToEmailId: replyTarget.emailId,
			});
		}

		if (Object.keys(updates).length > 0) {
			const updated = await orm(c).update(email).set(updates).where(and(
				draftVisibility(mailbox),
				eq(email.emailId, draftId),
			)).returning({ emailId: email.emailId }).get();
			if (!updated) {
				throw new AiAccessError('draft_not_editable', 'Draft can no longer be edited', 409);
			}
		}

		if (body.attachments !== undefined) {
			const attachments = normalizeAttachments(body.attachments) || [];
			await attService.removeByEmailIds(c, [draftId]);
			if (attachments.length > 0) {
				await attService.saveSendAtt(c, attachments, mailbox.userId, mailbox.accountId, draftId);
			}
		}

		return await this.getDraft(c, auth, draftId);
	},

	async loadDraftForSend(c, auth, draftId) {
		const { draft, mailbox } = await findDraft(c, auth, draftId);
		const attachmentRows = await orm(c).select().from(att).where(and(
			eq(att.emailId, draft.emailId),
			eq(att.accountId, draft.accountId),
			eq(att.type, attConst.type.ATT),
		)).all();

		const attachments = [];
		for (const row of attachmentRows) {
			const bytes = await attService.fetchBytes(c, row);
			if (row.size > 0 && bytes.byteLength === 0) {
				throw new AiAccessError(
					'attachment_unavailable',
					`Attachment ${row.filename || row.attId} is no longer available`,
					409,
				);
			}
			attachments.push({
				filename: row.filename || `attachment-${row.attId}`,
				content: fileUtils.buffToBase64(bytes),
				type: row.mimeType || 'application/octet-stream',
			});
		}

		const recipients = storedAddressList(draft);
		if (recipients.length === 0) {
			throw new AiAccessError('recipients_required', 'Draft has no recipients', 409);
		}

		const sanitized = sanitizeOutgoingHtml(draft.content || '');
		const content = await resolveContentDomain(c, sanitized);
		return {
			draft: {
				...draft,
				content,
				inReplyTo: sanitizeMessageId(draft.inReplyTo),
				relation: sanitizeMessageId(draft.relation),
			},
			mailbox,
			attachments,
			recipients,
		};
	},

	async markDraftSent(c, draftId, sent) {
		const updated = await orm(c).update(email).set({
			status: emailConst.status.SENT,
			isDel: isDel.DELETE,
			messageId: sent?.messageId || '',
		}).where(and(
			eq(email.emailId, draftId),
			eq(email.status, emailConst.status.SAVING),
			eq(email.isDel, isDel.NORMAL),
		)).returning({ emailId: email.emailId }).get();

		if (updated) {
			await attService.removeByEmailIds(c, [draftId]);
		}
		return Boolean(updated);
	},
};

export default aiMailboxService;
