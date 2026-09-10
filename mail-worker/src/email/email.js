import PostalMime from 'postal-mime';
import emailService from '../service/email-service';
import accountService from '../service/account-service';
import settingService from '../service/setting-service';
import attService from '../service/att-service';
import constant from '../const/constant';
import fileUtils from '../utils/file-utils';
import { emailConst, isDel, settingConst } from '../const/entity-const';
import emailUtils from '../utils/email-utils';
import roleService from '../service/role-service';
import userService from '../service/user-service';
import telegramService from '../service/telegram-service';
import forwardService from '../service/forward-service';
import { readRawMimeBytes, storeRawEmail } from '../service/raw-email-service';
import { enqueueInboundSync } from '../service/inbound-sync-service';
import { normalizeContentId, normalizeDisposition } from '../utils/mime-utils';
import { isManagedMailDomain } from '../utils/mail-domain-utils.js';
import { selectPrincipalState } from '../service/account-provisioning-service.js';

export async function email(message, env, ctx) {
	let postReceiveClaimed = false;
	let postReceiveEmailId = null;

	try {

		const {
			receive,
			tgChatId,
			tgBotStatus,
			ruleEmail,
			ruleType,
			r2Domain,
			noRecipient
		} = await settingService.query({ env });

		if (receive === settingConst.receive.CLOSE) {
			message.setReject('Service suspended');
			return;
		}


		const rawMime = await readRawMimeBytes(message.raw);

		let account = await accountService.selectByEmailIncludeDel({ env: env }, message.to);

		// Plus-addressing fallback: strip "+suffix" so jane.doe+anything@domain
		// delivers into jane.doe@domain mailbox (Gmail/Outlook-style).
		if (!account) {
			const canonical = message.to.replace(/^([^@+]+)\+[^@]*@/, '$1@');
			if (canonical !== message.to) {
				account = await accountService.selectByEmailIncludeDel({ env: env }, canonical);
			}
		}

		if (!account && noRecipient === settingConst.noRecipient.CLOSE) {
			message.setReject('Recipient not found');
			return;
		}

		const canonicalAccountEmail = (account?.email || message.to).trim().toLowerCase();
		const dateHeader = message.headers?.get?.('date');
		const parsedDate = dateHeader ? new Date(dateHeader) : null;
		const receivedAt = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : new Date(0);
		const rawStored = await storeRawEmail({
			bucket: env.r2,
			canonicalAccountEmail,
			raw: rawMime,
			receivedAt,
		});

		// 原始字节必须先可靠落盘；解析失败时仍可从 R2 重放或排查。
		const email = await PostalMime.parse(rawMime);

		let userRow = {}

		if (account) {
			 userRow = await userService.selectByIdIncludeDel({ env: env }, account.userId);
		}
		const accountDomain = account ? emailUtils.getDomain(account.email).toLowerCase() : '';
		const domainManaged = isManagedMailDomain(env, accountDomain);
		const principal = account ? await selectPrincipalState(env, account.accountId) : null;
		const principalActive = principal?.desiredState === 'ACTIVE'
			&& principal?.actualState === 'ACTIVE' && Boolean(principal?.principalId);
		const isStalwartAccount = Boolean(account && (domainManaged || principalActive));
		const isAdminMailbox = Boolean(account && String(account.email || '').trim().toLowerCase()
			=== String(env.admin || '').trim().toLowerCase());
		if (principalActive && !domainManaged) {
			console.error(`[inbound-sync] domain-config-mismatch accountId=${account.accountId} domain=${accountDomain}`);
		}

		if (account && userRow.email !== env.admin) {

			let { banEmail, availDomain } = await roleService.selectByUserId({ env: env }, account.userId);

			if (!roleService.hasAvailDomainPerm(availDomain, message.to)) {
				message.setReject('The recipient is not authorized to use this domain.');
				return;
			}

			if(roleService.isBanEmail(banEmail, email.from.address)) {
				message.setReject('The recipient is disabled from receiving emails.');
				return;
			}

		}


		if (!email.to) {
			email.to = [{ address: message.to, name: emailUtils.getName(message.to)}]
		}

		const toName = email.to.find(item => item.address === message.to)?.name || '';

		const params = {
			toEmail: message.to,
			toName: toName,
			sendEmail: email.from.address,
			name: email.from.name || emailUtils.getName(email.from.address),
			subject: email.subject,
			content: email.html,
			text: email.text,
			cc: email.cc ? JSON.stringify(email.cc) : '[]',
			bcc: email.bcc ? JSON.stringify(email.bcc) : '[]',
			recipient: JSON.stringify(email.to),
			inReplyTo: email.inReplyTo,
			relation: email.references,
			messageId: email.messageId,
			envelopeFrom: message.from || '',
			userId: account ? account.userId : 0,
			accountId: account ? account.accountId : 0,
			rawKey: rawStored.rawKey,
			sourceKey: rawStored.sourceKey,
			// 仅管理员邮箱本身是后台控制邮箱；管理员名下的业务邮箱仍可同步。
			// 邮件仍保存在 Cloud Mail，但不应进入 Stalwart 同步队列。
			stalwartSyncStatus: isStalwartAccount && !isAdminMailbox ? 'PENDING' : 'SKIPPED',
			stalwartSyncError: account
				? (isStalwartAccount && !isAdminMailbox ? '' : 'UNMANAGED_DOMAIN')
				: 'ACCOUNT_NOT_FOUND',
			ingestState: 'RAW_STORED',
			postReceiveState: 'PENDING',
			isDel: isDel.DELETE,
			status: emailConst.status.SAVING
		};

		const attachments = [];
		const cidAttachments = [];

		for (const [mimePartIndex, item] of email.attachments.entries()) {
			let attachment = { ...item };
			attachment.contentId = normalizeContentId(item.contentId) || null;
			attachment.disposition = normalizeDisposition(item.contentDisposition || item.disposition) || null;
			attachment.key = constant.ATTACHMENT_PREFIX + await fileUtils.getBuffHash(attachment.content) + fileUtils.getExtFileName(item.filename);
			attachment.size = item.content.length ?? item.content.byteLength;
			attachment.mimePartIndex = mimePartIndex;
			attachments.push(attachment);
			if (attachment.contentId) {
				cidAttachments.push(attachment);
			}
		}

		let emailRow = await emailService.receive({ env }, params, cidAttachments, r2Domain);
		const completedDuplicate = emailRow.duplicate && emailRow.status !== emailConst.status.SAVING;
		if (completedDuplicate) {
			if (isStalwartAccount && !isAdminMailbox) await enqueueInboundSync(env, emailRow);
			if (emailRow.postReceiveState === 'COMPLETE') return;
		} else {
			attachments.forEach(attachment => {
				attachment.emailId = emailRow.emailId;
				attachment.userId = emailRow.userId;
				attachment.accountId = emailRow.accountId;
			});

			if (attachments.length > 0) {
				await attService.addAtt({ env }, attachments);
			}

			emailRow = await emailService.completeReceive({ env }, account ? emailConst.status.RECEIVE : emailConst.status.NOONE, emailRow.emailId);
			if (!emailRow) throw new Error('Email cannot be completed before raw MIME is stored');
			if (isStalwartAccount && !isAdminMailbox) await enqueueInboundSync(env, emailRow);
		}

		const postReceiveRow = await emailService.claimPostReceive({ env }, emailRow.emailId);
		if (!postReceiveRow) throw new Error('POST_RECEIVE_BUSY');
		emailRow = { ...emailRow, ...postReceiveRow };
		postReceiveClaimed = true;
		postReceiveEmailId = emailRow.emailId;

		// AI auto-draft hook (no-op if user has agent.autoDraft disabled or bindings missing)
		try {
			const { maybeAutoDraft } = await import('../agent/auto-draft.js');
			await maybeAutoDraft({ env, executionCtx: { waitUntil: (p) => p } }, { emailId: emailRow.emailId, userId: emailRow.userId });
		} catch (err) { console.error('[auto-draft hook]', err); }

		const shouldSendTelegram = ruleType !== settingConst.ruleType.RULE || ruleEmail.split(',').includes(message.to);
		if (shouldSendTelegram && tgBotStatus === settingConst.tgBotStatus.OPEN && tgChatId) {
			await telegramService.sendEmailToBot({ env }, emailRow)
		}

		if (account) {
			await forwardService.forward({ env }, message, account);
		}

		await emailService.completePostReceive({ env }, emailRow.emailId);
		postReceiveClaimed = false;

	} catch (e) {
		if (postReceiveClaimed && postReceiveEmailId) {
			try {
				await emailService.releasePostReceive({ env }, postReceiveEmailId);
			} catch {
				console.error(`[post-receive] failed to release emailId=${postReceiveEmailId}`);
			}
		}
		console.error('邮件接收异常: ', e);
		throw e
	}
}
