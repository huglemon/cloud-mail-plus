/**
 * [INPUT]: 依赖 D1、邮箱实体、用户权限与邮箱生命周期服务。
 * [OUTPUT]: 导出 accountService，提供邮箱查询、配置与生命周期操作。
 * [POS]: account-api 的业务入口，按用户隔离邮箱列表。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import BizError from '../error/biz-error';
import verifyUtils from '../utils/verify-utils';
import emailUtils from '../utils/email-utils';
import userService from './user-service';
import orm from '../entity/orm';
import account from '../entity/account';
import mailPrincipalLink from '../entity/mail-principal-link';
import { and, asc, eq, gt, inArray, count, sql, ne, or, lt, desc, getTableColumns } from 'drizzle-orm';
import {accountConst, isDel, settingConst} from '../const/entity-const';
import settingService from './setting-service';
import turnstileService from './turnstile-service';
import roleService from './role-service';
import { t } from '../i18n/i18n';
import verifyRecordService from './verify-record-service';
import forwardDestinationService, { normalizeEmail } from './forward-destination-service';
import permService from './perm-service';
import {
	createAccount,
	enqueueProvisioningJob,
	requestAccountAction,
	restoreAccount,
} from './account-lifecycle-service';

async function dispatchProvisioning(c, lifecycle) {
	try {
		await enqueueProvisioningJob(c.env, lifecycle.provisioning);
		return { ...lifecycle, queueDispatched: true };
	} catch (error) {
		// D1 outbox 已持久化，定时恢复任务会重新投递；HTTP 请求无需回滚成功的本地事务。
		console.error(`[provisioning] queue dispatch failed job=${lifecycle.provisioning.jobId}`);
		return { ...lifecycle, queueDispatched: false };
	}
}

function accountPage({ order, accountId, lastSort, lastValue }) {
	const id = Number(accountId);
	const hasCursor = Number.isSafeInteger(id) && id > 0;
	const key = account.accountId;
	const email = sql`${account.email} COLLATE NOCASE`;
	const value = hasCursor && lastValue;
	// 元组比较与 ORDER BY 共用排序键，邮箱大小写相同时用主键消除歧义。
	switch (order) {
		case 'emailAsc':
			return {
				orderBy: [asc(email), asc(key)],
				after: value ? sql`(${email}, ${key}) > (${value}, ${id})` : undefined,
			};
		case 'emailDesc':
			return {
				orderBy: [desc(email), desc(key)],
				after: value ? sql`(${email}, ${key}) < (${value}, ${id})` : undefined,
			};
		case 'domain': {
			const domain = sql`substr(${account.email}, instr(${account.email}, '@') + 1) COLLATE NOCASE`;
			return {
				orderBy: [asc(domain), asc(email), asc(key)],
				after: value ? sql`(${domain}, ${email}, ${key}) >
					(${value.slice(value.indexOf('@') + 1)}, ${value}, ${id})` : undefined,
			};
		}
		case 'newest':
			return { orderBy: [desc(key)], after: hasCursor ? lt(key, id) : undefined };
		default: {
			const sort = Number(lastSort);
			return {
				orderBy: [desc(account.sort), asc(key)],
				after: hasCursor && Number.isFinite(sort) ? or(
					lt(account.sort, sort),
					and(eq(account.sort, sort), gt(key, id)),
				) : undefined,
			};
		}
	}
}

const accountService = {

	async add(c, params, userId) {

		const { addEmailVerify , addEmail, manyEmail, addVerifyCount, minEmailPrefix, emailPrefixFilter } = await settingService.query(c);

		let { email, token } = params;


		if (!(addEmail === settingConst.addEmail.OPEN && manyEmail === settingConst.manyEmail.OPEN)) {
			throw new BizError(t('addAccountDisabled'));
		}


		if (!email) {
			throw new BizError(t('emptyEmail'));
		}

		if (!verifyUtils.isEmail(email)) {
			throw new BizError(t('notEmail'));
		}

		if (!c.env.domain.includes(emailUtils.getDomain(email))) {
			throw new BizError(t('notExistDomain'));
		}

		if (emailUtils.getName(email).length < minEmailPrefix) {
			throw new BizError(t('minEmailPrefix', { msg: minEmailPrefix } ));
		}

		if (emailPrefixFilter.some(content => emailUtils.getName(email).includes(content))) {
			throw new BizError(t('banEmailPrefix'));
		}

		let accountRow = await this.selectByEmailIncludeDel(c, email);

		if (accountRow && accountRow.isDel === isDel.DELETE) {
			throw new BizError(t('isDelAccount'));
		}

		if (accountRow) {
			throw new BizError(t('isRegAccount'));
		}

		const userRow = await userService.selectById(c, userId);
		const roleRow = await roleService.selectById(c, userRow.type);

		if (userRow.email !== c.env.admin) {

			if (roleRow.accountCount > 0) {
				const userAccountCount = await accountService.countUserAccount(c, userId)
				if(userAccountCount >= roleRow.accountCount) throw new BizError(t('accountLimit'), 403);
			}

			if(!roleService.hasAvailDomainPerm(roleRow.availDomain, email)) {
				throw new BizError(t('noDomainPermAdd'),403)
			}

		}

		let addVerifyOpen = false

		if (addEmailVerify === settingConst.addEmailVerify.OPEN) {
			addVerifyOpen = true
			await turnstileService.verify(c, token);
		}

		if (addEmailVerify === settingConst.addEmailVerify.COUNT) {
			addVerifyOpen = await verifyRecordService.isOpenAddVerify(c, addVerifyCount);
			if (addVerifyOpen) {
				await turnstileService.verify(c,token)
			}
		}


		const lifecycle = await createAccount(c, {
			email,
			userId,
			name: emailUtils.getName(email),
		});
		accountRow = lifecycle.account;

		if (addEmailVerify === settingConst.addEmailVerify.COUNT && !addVerifyOpen) {
			const row = await verifyRecordService.increaseAddCount(c);
			addVerifyOpen = row.count >= addVerifyCount
		}

		accountRow.addVerifyOpen = addVerifyOpen
		return dispatchProvisioning(c, { ...lifecycle, account: accountRow });
	},

	selectByEmailIncludeDel(c, email) {
		return orm(c).select().from(account).where(sql`${account.email} COLLATE NOCASE = ${email}`).get();
	},

	list(c, params, userId) {
		const { orderBy, after } = accountPage(params);
		const keyword = params.keyword?.trim();
		const size = Math.min(30, Math.max(1, Math.trunc(Number(params.size)) || 30));

		return orm(c).select({
			...getTableColumns(account),
			mailAccessStatus: sql`CASE ${mailPrincipalLink.actualState}
				WHEN 'ACTIVE' THEN 'AVAILABLE'
				WHEN 'PENDING' THEN 'CONFIGURING'
				WHEN 'PROVISIONING' THEN 'CONFIGURING'
				WHEN 'SUSPEND_PENDING' THEN 'CONFIGURING'
				WHEN 'RESUME_PENDING' THEN 'CONFIGURING'
				WHEN 'RETRY_WAIT' THEN 'RETRYING'
				WHEN 'SUSPENDED' THEN 'DISABLED'
				WHEN 'DELETE_PENDING' THEN 'DISABLED'
				WHEN 'DELETING' THEN 'DISABLED'
				ELSE 'FAILED'
			END`.mapWith(String),
		}).from(account)
			.leftJoin(mailPrincipalLink, eq(mailPrincipalLink.accountId, account.accountId))
			.where(and(
				eq(account.userId, userId),
				eq(account.isDel, isDel.NORMAL),
				keyword ? sql`instr(lower(${account.email}), lower(${keyword})) > 0` : undefined,
				after,
			))
			.orderBy(...orderBy)
			.limit(size)
			.all();
	},

	async delete(c, params, userId) {

		let { accountId } = params;

		const user = await userService.selectById(c, userId);
		const accountRow = await this.selectById(c, accountId);
		if (!accountRow || !user) {
			throw new BizError(t('noUserAccount'), 404);
		}

		if (accountRow.email === user.email) {
			throw new BizError(t('delMyAccount'));
		}

		if (accountRow.userId !== user.userId) {
			throw new BizError(t('noUserAccount'));
		}

		return dispatchProvisioning(c, await requestAccountAction(c, {
			accountId,
			action: 'DELETE',
		}));
	},

	selectById(c, accountId) {
		return orm(c).select().from(account).where(
			and(eq(account.accountId, accountId),
				eq(account.isDel, isDel.NORMAL)))
			.get();
	},

	async insert(c, params) {
		const lifecycle = await createAccount(c, params);
		return dispatchProvisioning(c, lifecycle);
	},

	async selectUserAccountCountList(c, userIds, del = isDel.NORMAL) {
		const result = await orm(c)
			.select({
				userId: account.userId,
				count: count(account.accountId)
			})
			.from(account)
			.where(and(
				inArray(account.userId, userIds),
				eq(account.isDel, del)
			))
			.groupBy(account.userId)
		return result;
	},

	async countUserAccount(c, userId) {
		const { num } = await orm(c).select({num: count()}).from(account).where(and(eq(account.userId, userId),eq(account.isDel, isDel.NORMAL))).get();
		return num;
	},

	async setName(c, params, userId) {
		const { name, accountId } = params
		if (name.length > 30) {
			throw new BizError(t('usernameLengthLimit'));
		}
		await orm(c).update(account).set({name}).where(and(eq(account.userId, userId),eq(account.accountId, accountId))).run();
	},

	async setForward(c, params, userId) {
		const { accountId, enabled } = params;
		const accountRow = await this.selectById(c, Number(accountId));
		if (!accountRow || accountRow.userId !== userId) {
			throw new BizError(t('noUserAccount'), 403);
		}

		const [userRow, permKeys] = await Promise.all([
			userService.selectById(c, userId),
			permService.userPermKeys(c, userId)
		]);
		const roleRow = await roleService.selectById(c, userRow.type);
		if (!permKeys.includes('email:forward') || !roleRow.forwardCount) {
			throw new BizError(t('forwardNotAllowed'), 403);
		}

		const forwardEnabled = Number(enabled) === 1;
		const forwardEmail = normalizeEmail(params.forwardEmail);
		if (!forwardEmail) {
			await orm(c).update(account).set({ forwardEnabled: 0, forwardEmail: '' }).where(eq(account.accountId, accountRow.accountId)).run();
			return;
		}

		if (!verifyUtils.isEmail(forwardEmail)) {
			throw new BizError(t('notEmail'));
		}
		if (!await forwardDestinationService.isEnabled(c, forwardEmail)) {
			throw new BizError(t('forwardDestinationUnavailable'), 403);
		}

		await orm(c).update(account).set({ forwardEnabled: forwardEnabled ? 1 : 0, forwardEmail }).where(eq(account.accountId, accountRow.accountId)).run();
	},

	async allAccount(c, params) {

		let { userId, num, size } = params

		userId = Number(userId)

		num = Number(num)
		size = Number(size)

		if (size > 30) {
			size = 30;
		}

		num = (num - 1) * size;

		const userRow = await userService.selectByIdIncludeDel(c, userId);

		const list = await orm(c).select().from(account).where(and(eq(account.userId, userId),ne(account.email,userRow.email))).limit(size).offset(num);
		const { total } = await orm(c).select({ total: count() }).from(account).where(eq(account.userId, userId)).get();

		return { list, total }
	},

	async physicsDelete(c, params, operatorUserId) {
		const accountId = Number(params.accountId);
		if (!Number.isInteger(accountId) || accountId <= 0) {
			throw new BizError(t('noUserAccount'), 404);
		}

		const [accountRow, operator] = await Promise.all([
			orm(c).select().from(account).where(eq(account.accountId, accountId)).get(),
			userService.selectById(c, operatorUserId),
		]);
		if (!accountRow || !operator) {
			throw new BizError(t('noUserAccount'), 404);
		}

		const owner = await userService.selectByIdIncludeDel(c, accountRow.userId);
		if (!owner) {
			throw new BizError(t('noUserAccount'), 404);
		}

		const accountEmail = accountRow.email.trim().toLowerCase();
		const ownerEmail = owner.email.trim().toLowerCase();
		const adminEmail = String(c.env.admin || '').trim().toLowerCase();
		if (accountEmail === ownerEmail || accountEmail === adminEmail) {
			throw new BizError(t('delMyAccount'), 403);
		}

		return dispatchProvisioning(c, await requestAccountAction(c, {
			accountId,
			action: 'DELETE',
		}));
	},

	async restore(c, accountId) {
		return dispatchProvisioning(c, await restoreAccount(c, { accountId }));
	},

	async setAllReceive(c, params, userId) {
		let a = null
		const { accountId } = params;
		const accountRow = await this.selectById(c, accountId);
		if (accountRow.userId !== userId) {
			return;
		}
		await orm(c).update(account).set({ allReceive: accountConst.allReceive.CLOSE }).where(eq(account.userId, userId)).run();
		await orm(c).update(account).set({ allReceive: accountRow.allReceive ? 0 : 1 }).where(eq(account.accountId, accountId)).run();
	},

	async setAsTop(c, params, userId) {
		const { accountId } = params;
		console.log(accountId);
		const userRow = await userService.selectById(c, userId);
		const mainAccountRow = await accountService.selectByEmailIncludeDel(c, userRow.email);
		let mainSort = mainAccountRow.sort === 0 ? 2 : mainAccountRow.sort + 1;
		await orm(c).update(account).set({ sort: mainSort }).where(eq(account.email, userRow.email )).run();
		await orm(c).update(account).set({ sort: mainSort - 1 }).where(and(eq(account.accountId, accountId),eq(account.userId,userId))).run();
	}
};

export default accountService;
