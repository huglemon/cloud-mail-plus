/**
 * [INPUT]: 依赖 aiMailboxService 的草稿装载/落账、emailService.send 的既有发送链路、ai_access_idempotency 幂等账本。
 * [OUTPUT]: 导出 aiSendService.sendDraft 与 defaultDeliver；发送只接受已保存草稿，返回可重放结果。
 * [POS]: 外部 AI 唯一能触发真实投递的入口。幂等键与草稿级 PROCESSING 锁共同阻挡超时重试和并发双发。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import orm from '../entity/orm';
import { aiAccessIdempotency } from '../entity/ai-access-idempotency';
import { and, eq, inArray, lt } from 'drizzle-orm';
import AiAccessError from '../error/ai-access-error';
import { aiAccessConst } from '../const/ai-access-const';
import aiMailboxService, { statusLabel } from './ai-mailbox-service';
import emailService from './email-service';

function utcNow() {
	return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

function normalizeIdempotencyKey(value, draftId) {
	const supplied = String(value || '').trim();
	const key = supplied || `draft:${draftId}`;
	if (key.length > 128) {
		throw new AiAccessError('invalid_request', 'Idempotency-Key must be at most 128 characters', 400);
	}
	if (/[\x00-\x1f]/.test(key)) {
		throw new AiAccessError('invalid_request', 'Idempotency-Key must not contain control characters', 400);
	}
	return key;
}

function parseResult(row) {
	try {
		const parsed = JSON.parse(row.result || '{}');
		return parsed && typeof parsed === 'object' ? parsed : null;
	} catch {
		return null;
	}
}

const aiSendService = {

	async defaultDeliver(c, { draft, mailbox, attachments, recipients }) {
		const sent = await emailService.send(c, {
			accountId: draft.accountId,
			name: mailbox.name || undefined,
			sendType: draft.inReplyTo ? 'reply' : 'normal',
			inReplyTo: draft.inReplyTo || undefined,
			references: draft.relation || undefined,
			receiveEmail: recipients.map(item => item.address),
			text: draft.text || '',
			content: draft.content || '',
			subject: draft.subject || '',
			attachments: attachments || [],
		}, mailbox.userId);

		const row = Array.isArray(sent) ? sent[0] : sent;
		const stored = await emailService.selectById(c, row.emailId);
		return {
			emailId: row.emailId,
			status: statusLabel(stored?.status ?? row.status),
			messageId: stored?.messageId || row.messageId || '',
		};
	},

	async sendDraft(c, auth, draftId, { idempotencyKey, deliver = this.defaultDeliver } = {}) {
		if (!auth.permissions.includes(aiAccessConst.permission.MAIL_SEND)) {
			throw new AiAccessError(
				'insufficient_permission',
				`This token does not grant ${aiAccessConst.permission.MAIL_SEND}`,
				403,
			);
		}

		const key = normalizeIdempotencyKey(idempotencyKey, draftId);

		// 先验作用域再写幂等账本：无效令牌不能靠猜草稿 ID 占住全局发送锁。
		// 草稿已发后会被移出可见集合，因此同一幂等键的重放必须在作用域检查之前识别。
		let scopeError = null;
		try {
			await aiMailboxService.getDraft(c, auth, draftId);
		} catch (error) {
			scopeError = error;
		}

		const existing = await this.findExisting(c, auth.tokenId, draftId, key);
		if (existing?.replayed) {
			return { ...existing.result, replayed: true };
		}
		if (existing?.busy) {
			throw new AiAccessError('send_in_progress', 'This draft is already being sent', 409);
		}
		if (scopeError) throw scopeError;

		const claim = await this.claim(c, auth.tokenId, draftId, key);
		if (claim.replayed) {
			return { ...claim.result, replayed: true };
		}
		if (claim.busy) {
			throw new AiAccessError('send_in_progress', 'This draft is already being sent', 409);
		}

		let loaded;
		try {
			loaded = await aiMailboxService.loadDraftForSend(c, auth, draftId);
		} catch (error) {
			await this.release(c, auth.tokenId, key);
			throw error;
		}

		let sent;
		try {
			sent = await deliver(c, loaded);
		} catch (error) {
			// 投递失败或结果不确定前，先释放闸门，允许调用方修正后重试。
			await this.release(c, auth.tokenId, key);
			throw error;
		}

		const result = {
			draftId,
			accountId: loaded.mailbox.accountId,
			mailbox: loaded.mailbox.email,
			emailId: sent.emailId,
			status: sent.status || 'sent',
			messageId: sent.messageId || '',
			sentAt: utcNow(),
		};

		try {
			await orm(c).update(aiAccessIdempotency).set({
				state: 'SUCCEEDED',
				result: JSON.stringify(result),
				updateTime: utcNow(),
			}).where(and(
				eq(aiAccessIdempotency.tokenId, auth.tokenId),
				eq(aiAccessIdempotency.idempotencyKey, key),
			)).run();
		} catch (error) {
			// 邮件已经离开本系统；优先把草稿标记为已发，避免任何后续重试再发一次。
			console.error('[ai-send] idempotency result write failed', { code: error?.code || 'UNKNOWN' });
			try {
				await aiMailboxService.markDraftSent(c, draftId, sent);
			} catch (markError) {
				console.error('[ai-send] draft cleanup failed', { code: markError?.code || 'UNKNOWN' });
			}
			return result;
		}

		try {
			await aiMailboxService.markDraftSent(c, draftId, sent);
		} catch (error) {
			// 幂等结果已持久化，重试会安全重放；草稿清理失败只影响本地状态。
			console.error('[ai-send] draft cleanup failed', { code: error?.code || 'UNKNOWN' });
		}

		return result;
	},

	async findExisting(c, tokenId, draftId, key) {
		const row = await orm(c).select().from(aiAccessIdempotency).where(and(
			eq(aiAccessIdempotency.tokenId, tokenId),
			eq(aiAccessIdempotency.idempotencyKey, key),
		)).get();
		if (!row) return null;
		if (row.draftId !== draftId) {
			throw new AiAccessError(
				'idempotency_key_reused',
				'Idempotency-Key was already used for a different draft',
				409,
			);
		}
		if (row.state === 'SUCCEEDED') {
			const result = parseResult(row);
			if (result) return { replayed: true, result };
			throw new AiAccessError('draft_already_sent', 'This draft has already been sent', 409);
		}
		const cutoff = new Date(Date.now() - aiAccessConst.idempotencyProcessingStaleMs)
			.toISOString().slice(0, 19).replace('T', ' ');
		if (row.updateTime >= cutoff) return { busy: true };
		return null;
	},

	async claim(c, tokenId, draftId, key) {
		const cutoff = new Date(Date.now() - aiAccessConst.idempotencyProcessingStaleMs)
			.toISOString().slice(0, 19).replace('T', ' ');

		// 超过 5 分钟的 PROCESSING 视为进程中断，允许接管；正常发送不应持续这么久。
		await orm(c).delete(aiAccessIdempotency).where(and(
			eq(aiAccessIdempotency.draftId, draftId),
			eq(aiAccessIdempotency.state, 'PROCESSING'),
			lt(aiAccessIdempotency.updateTime, cutoff),
		)).run();

		try {
			await orm(c).insert(aiAccessIdempotency).values({
				tokenId,
				idempotencyKey: key,
				draftId,
				state: 'PROCESSING',
				result: '',
				createTime: utcNow(),
				updateTime: utcNow(),
			}).run();
			return { claimed: true };
		} catch (error) {
			const byKey = await orm(c).select().from(aiAccessIdempotency).where(and(
				eq(aiAccessIdempotency.tokenId, tokenId),
				eq(aiAccessIdempotency.idempotencyKey, key),
			)).get();

			if (byKey) {
				if (byKey.draftId !== draftId) {
					throw new AiAccessError(
						'idempotency_key_reused',
						'Idempotency-Key was already used for a different draft',
						409,
					);
				}
				if (byKey.state === 'SUCCEEDED') {
					const result = parseResult(byKey);
					if (result) return { replayed: true, result };
					throw new AiAccessError('draft_already_sent', 'This draft has already been sent', 409);
				}
				return { busy: true };
			}

			const byDraft = await orm(c).select().from(aiAccessIdempotency).where(and(
				eq(aiAccessIdempotency.draftId, draftId),
				inArray(aiAccessIdempotency.state, ['PROCESSING', 'SUCCEEDED']),
			)).get();
			if (byDraft) {
				if (byDraft.state === 'SUCCEEDED') {
					throw new AiAccessError('draft_already_sent', 'This draft has already been sent', 409);
				}
				return { busy: true };
			}

			throw error;
		}
	},

	async release(c, tokenId, key) {
		try {
			await orm(c).delete(aiAccessIdempotency).where(and(
				eq(aiAccessIdempotency.tokenId, tokenId),
				eq(aiAccessIdempotency.idempotencyKey, key),
				eq(aiAccessIdempotency.state, 'PROCESSING'),
			)).run();
		} catch (error) {
			console.error('[ai-send] idempotency release failed', { code: error?.code || 'UNKNOWN' });
		}
	},
};

export default aiSendService;
