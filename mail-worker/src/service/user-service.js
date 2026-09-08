import BizError from '../error/biz-error';
import accountService from './account-service';
import orm from '../entity/orm';
import user from '../entity/user';
import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { emailConst, isDel, roleConst, userConst } from '../const/entity-const';
import kvConst from '../const/kv-const';
import KvConst from '../const/kv-const';
import cryptoUtils from '../utils/crypto-utils';
import emailService from './email-service';
import dayjs from 'dayjs';
import permService from './perm-service';
import roleService from './role-service';
import emailUtils from '../utils/email-utils';
import saltHashUtils from '../utils/crypto-utils';
import constant from '../const/constant';
import { t } from '../i18n/i18n'
import reqUtils from '../utils/req-utils';
import verifyUtils from '../utils/verify-utils';
import {oauth} from "../entity/oauth";
import {
	createUserWithAccount,
	enqueueProvisioningJob,
	requestUserAction,
	restoreUser,
} from './account-lifecycle-service';

async function dispatchProvisioningJobs(c, lifecycleRows) {
	const results = [];
	for (const lifecycle of lifecycleRows) {
		try {
			await enqueueProvisioningJob(c.env, lifecycle.provisioning);
			results.push({ ...lifecycle, queueDispatched: true });
		} catch (error) {
			console.error(`[provisioning] queue dispatch failed job=${lifecycle.provisioning.jobId}`);
			results.push({ ...lifecycle, queueDispatched: false });
		}
	}
	return results;
}

const userService = {

	async loginUserInfo(c, userId) {

		const userRow = await userService.selectById(c, userId);

		if (!userRow) {
			throw new BizError(t('authExpired'), 401);
		}

		const [account, roleRow, permKeys] = await Promise.all([
			accountService.selectByEmailIncludeDel(c, userRow.email),
			roleService.selectById(c, userRow.type),
			userRow.email === c.env.admin ? Promise.resolve(['*']) : permService.userPermKeys(c, userId)
		]);

		const user = {};
		user.userId = userRow.userId;
		user.sendCount = userRow.sendCount;
		user.forwardCount = userRow.forwardCount;
		user.email = userRow.email;
		user.account = account;
		user.name = account.name;
		user.permKeys = permKeys;
		user.role = roleRow;
		user.type = userRow.type;

		if (c.env.admin === userRow.email) {
			user.role = constant.ADMIN_ROLE
			user.type = 0;
		}

		return user;
	},


	async resetPassword(c, params, userId) {

		const { password } = params;

		if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
			throw new BizError(t('pwdMinLength'));
		}
		const { salt, hash } = await cryptoUtils.hashPassword(password);
		await orm(c).update(user).set({ password: hash, salt: salt }).where(eq(user.userId, userId)).run();
		await c.env.kv.delete(KvConst.AUTH_INFO + userId);
	},

	selectByEmail(c, email) {
		return orm(c).select().from(user).where(
			and(
				eq(user.email, email),
				eq(user.isDel, isDel.NORMAL)))
			.get();
	},

	async createWithAccount(c, params) {
		const lifecycle = await createUserWithAccount(c, params);
		const [dispatched] = await dispatchProvisioningJobs(c, [lifecycle]);
		return dispatched;
	},

	selectByEmailIncludeDel(c, email) {
		return orm(c).select().from(user).where(sql`${user.email} COLLATE NOCASE = ${email}`).get();
	},

	selectByIdIncludeDel(c, userId) {
		return orm(c).select().from(user).where(eq(user.userId, userId)).get();
	},

	selectById(c, userId) {
		return orm(c).select().from(user).where(
			and(
				eq(user.userId, userId),
				eq(user.isDel, isDel.NORMAL)))
			.get();
	},

	async delete(c, userId) {
		const target = await this.selectByIdIncludeDel(c, userId);
		if (!target || target.email.toLowerCase() === String(c.env.admin).toLowerCase()) {
			throw new BizError(t('notAdmin'), 403);
		}
		const lifecycle = await requestUserAction(c, { userId, action: 'DELETE' });
		await c.env.kv.delete(kvConst.AUTH_INFO + userId)
		return dispatchProvisioningJobs(c, lifecycle);
	},

	async physicsDelete(c, params) {
		let { userIds } = params;
		userIds = userIds.split(',').map(Number);
		const output = [];
		const affectedUserIds = [];
		for (const userId of userIds) {
			const target = await this.selectByIdIncludeDel(c, userId);
			if (!target || target.email.toLowerCase() === String(c.env.admin).toLowerCase()) {
				output.push({ userId, status: 'REJECTED' });
				continue;
			}
			try {
				const lifecycle = await requestUserAction(c, { userId, action: 'DELETE' });
				affectedUserIds.push(userId);
				output.push({ userId, status: 'PENDING', lifecycle: await dispatchProvisioningJobs(c, lifecycle) });
			} catch {
				output.push({ userId, status: 'FAILED' });
			}
		}
		// principal 删除完成前保留本地 tombstone，避免失去 reconcile 所需的身份映射。
		await Promise.all(affectedUserIds.map(userId => c.env.kv.delete(KvConst.AUTH_INFO + userId)));
		return output;
	},

	async list(c, params) {

		let { num, size, email, timeSort, status } = params;

		size = Number(size);
		num = Number(num);
		timeSort = Number(timeSort);
		params.isDel = Number(params.isDel);
		if (size > 50) {
			size = 50;
		}

		num = (num - 1) * size;

		const conditions = [];

		if (status > -1) {
			conditions.push(eq(user.status, status));
			conditions.push(eq(user.isDel, isDel.NORMAL));
		}


		if (email) {
			conditions.push(sql`${user.email} COLLATE NOCASE LIKE ${'%'+ email + '%'}`);
		}


		if (params.isDel) {
			conditions.push(eq(user.isDel, params.isDel));
		}


		const query = orm(c).select({
			...user,
			username: oauth.username,
			trustLevel: oauth.trustLevel,
			avatar: oauth.avatar,
			name: oauth.name
		}).from(user).leftJoin(oauth, eq(oauth.userId, user.userId))
			.where(and(...conditions));


		if (timeSort) {
			query.orderBy(asc(user.userId));
		} else {
			query.orderBy(desc(user.userId));
		}

		const list = await query.limit(size).offset(num);

		const { total } = await orm(c)
			.select({ total: count() })
			.from(user)
			.where(and(...conditions)).get();
		const userIds = list.map(user => user.userId);

		const types = [...new Set(list.map(user => user.type))];

		const [emailCounts, delEmailCounts, sendCounts, delSendCounts, accountCounts, delAccountCounts, roleList] = await Promise.all([
			emailService.selectUserEmailCountList(c, userIds, emailConst.type.RECEIVE),
			emailService.selectUserEmailCountList(c, userIds, emailConst.type.RECEIVE, isDel.DELETE),
			emailService.selectUserEmailCountList(c, userIds, emailConst.type.SEND),
			emailService.selectUserEmailCountList(c, userIds, emailConst.type.SEND, isDel.DELETE),
			accountService.selectUserAccountCountList(c, userIds),
			accountService.selectUserAccountCountList(c, userIds, isDel.DELETE),
			roleService.selectByIdsHasPermKey(c, types,'email:send')
		]);

		const receiveMap = Object.fromEntries(emailCounts.map(item => [item.userId, item.count]));
		const sendMap = Object.fromEntries(sendCounts.map(item => [item.userId, item.count]));
		const accountMap = Object.fromEntries(accountCounts.map(item => [item.userId, item.count]));

		const delReceiveMap = Object.fromEntries(delEmailCounts.map(item => [item.userId, item.count]));
		const delSendMap = Object.fromEntries(delSendCounts.map(item => [item.userId, item.count]));
		const delAccountMap = Object.fromEntries(delAccountCounts.map(item => [item.userId, item.count]));

		for (const user of list) {

			const userId = user.userId;

			user.receiveEmailCount = receiveMap[userId] || 0;
			user.sendEmailCount = sendMap[userId] || 0;
			user.accountCount = accountMap[userId] || 0;

			user.delReceiveEmailCount = delReceiveMap[userId] || 0;
			user.delSendEmailCount = delSendMap[userId] || 0;
			user.delAccountCount = delAccountMap[userId] || 0;

			const roleIndex = roleList.findIndex(roleRow => user.type === roleRow.roleId);
			let sendAction = {};

			if (roleIndex > -1) {
				sendAction.sendType = roleList[roleIndex].sendType;
				sendAction.sendCount = roleList[roleIndex].sendCount;
				sendAction.hasPerm = true;
			} else {
				sendAction.hasPerm = false;
			}

			if (user.email === c.env.admin) {
				sendAction.sendType = constant.ADMIN_ROLE.sendType;
				sendAction.sendCount = constant.ADMIN_ROLE.sendCount;
				sendAction.hasPerm = true;
				user.type = 0
			}

			user.sendAction = sendAction;
		}

		return { list, total };
	},

	async updateUserInfo(c, userId, recordCreateIp = false) {



		const activeIp = reqUtils.getIp(c);

		const {os, browser, device} = reqUtils.getUserAgent(c);

		const params = {
			os,
			browser,
			device,
			activeIp,
			activeTime: dayjs().format('YYYY-MM-DD HH:mm:ss')
		};

		if (recordCreateIp) {
			params.createIp = activeIp;
		}

		await orm(c)
			.update(user)
			.set(params)
			.where(eq(user.userId, userId))
			.run();
	},

	async setPwd(c, params) {

		const { password, userId } = params;
		await this.resetPassword(c, { password }, userId);
	},

	async setStatus(c, params) {

		const { userId } = params;
		if (
			!['number', 'string'].includes(typeof params.status)
			|| String(params.status).trim() === ''
		) {
			throw new BizError('Invalid user status');
		}
		const status = Number(params.status);

		if (!Number.isInteger(status) || ![userConst.status.NORMAL, userConst.status.BAN].includes(status)) {
			throw new BizError('Invalid user status');
		}
		const target = await this.selectByIdIncludeDel(c, userId);
		if (!target || target.email.toLowerCase() === String(c.env.admin).toLowerCase()) {
			throw new BizError(t('notAdmin'), 403);
		}

		const lifecycle = await requestUserAction(c, {
			userId,
			action: status === userConst.status.BAN ? 'SUSPEND' : 'RESUME',
		});

		if (status === userConst.status.BAN) {
			await c.env.kv.delete(KvConst.AUTH_INFO + userId);
		}
		return dispatchProvisioningJobs(c, lifecycle);
	},

	async setType(c, params) {

		const { type, userId } = params;

		const roleRow = await roleService.selectById(c, type);

		if (!roleRow) {
			throw new BizError(t('roleNotExist'));
		}

		await orm(c)
			.update(user)
			.set({ type })
			.where(eq(user.userId, userId))
			.run();

	},

	async incrUserSendCount(c, quantity, userId) {
		await orm(c).update(user).set({
			sendCount: sql`${user.sendCount}
	  +
	  ${quantity}`
		}).where(eq(user.userId, userId)).run();
	},

	async updateAllUserType(c, type, curType) {
		await orm(c)
			.update(user)
			.set({ type })
			.where(eq(user.type, curType))
			.run();
	},

	async add(c, params) {

		const { email, type, password } = params;

		if (!verifyUtils.isEmail(email)) {
			throw new BizError(t('notEmail'));
		}

		if (!c.env.domain.includes(emailUtils.getDomain(email))) {
			throw new BizError(t('notEmailDomain'));
		}

		if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
			throw new BizError(t('pwdMinLength'));
		}

		const accountRow = await accountService.selectByEmailIncludeDel(c, email);

		if (accountRow && accountRow.isDel === isDel.DELETE) {
			throw new BizError(t('isDelUser'));
		}

		if (accountRow) {
			throw new BizError(t('isRegAccount'));
		}

		const role = await roleService.selectById(c, type);

		if (!role) {
			throw new BizError(t('roleNotExist'));
		}

		const { salt, hash } = await saltHashUtils.hashPassword(password);

		const lifecycle = await userService.createWithAccount(c, {
			email,
			passwordHash: hash,
			salt,
			type,
			name: emailUtils.getName(email),
		});
		await userService.updateUserInfo(c, lifecycle.userId, true);
		return lifecycle;
	},

	async resetDaySendCount(c) {
		const roleList = await roleService.selectByIdsAndSendType(c, 'email:send', roleConst.sendType.DAY);
		const roleIds = roleList.map(action => action.roleId);
		await orm(c).update(user).set({ sendCount: 0 }).where(inArray(user.type, roleIds)).run();
	},

	async resetDayForwardCount(c) {
		await orm(c).update(user).set({ forwardCount: 0 }).run();
	},

	async resetSendCount(c, params) {
		await orm(c).update(user).set({ sendCount: 0 }).where(eq(user.userId, params.userId)).run();
	},

	async restore(c, params) {
		const { userId, type } = params
		const lifecycle = await restoreUser(c, { userId, includeAll: Boolean(type) });
		if (type) await emailService.restoreByUserId(c, userId);
		return dispatchProvisioningJobs(c, lifecycle);

	},

	listByRegKeyId(c, regKeyId) {
		return orm(c)
			.select({email: user.email,createTime: user.createTime})
			.from(user)
			.where(eq(user.regKeyId, regKeyId))
			.orderBy(desc(user.userId))
			.all();
	},

	async findById(c, userId) {
		return orm(c).select().from(user)
			.where(and(eq(user.userId, userId), eq(user.isDel, isDel.NORMAL)))
			.get();
	},

	async updateAgentSettings(c, userId, { agentEnabled, agentAutoDraft, agentPersona }) {
		await orm(c).update(user)
			.set({ agentEnabled, agentAutoDraft, agentPersona })
			.where(eq(user.userId, userId))
			.run();
	}
};

export default userService;
