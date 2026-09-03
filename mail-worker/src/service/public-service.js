import BizError from '../error/biz-error';
import orm from '../entity/orm';
import { v4 as uuidv4 } from 'uuid';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import cryptoUtils from '../utils/crypto-utils';
import roleService from './role-service';
import { t } from '../i18n/i18n';
import { isDel, roleConst } from '../const/entity-const';
import email from '../entity/email';
import userService from './user-service';
import KvConst from '../const/kv-const';
import verifyUtils from '../utils/verify-utils';
import emailUtils from '../utils/email-utils';
import accountService from './account-service';

const publicService = {

	async emailList(c, params) {

		let { toEmail, content, subject, sendName, sendEmail, timeSort, num, size, type , isDel } = params

		const query = orm(c).select({
				emailId: email.emailId,
				sendEmail: email.sendEmail,
				sendName: email.name,
				subject: email.subject,
				toEmail: email.toEmail,
				toName: email.toName,
				type: email.type,
				createTime: email.createTime,
				content: email.content,
				text: email.text,
				isDel: email.isDel,
		}).from(email)

		if (!size) {
			size = 20
		}

		if (!num) {
			num = 1
		}

		size = Number(size);
		num = Number(num);

		num = (num - 1) * size;

		let conditions = []

		if (toEmail) {
			conditions.push(sql`${email.toEmail} COLLATE NOCASE LIKE ${toEmail}`)
		}

		if (sendEmail) {
			conditions.push(sql`${email.sendEmail} COLLATE NOCASE LIKE ${sendEmail}`)
		}

		if (sendName) {
			conditions.push(sql`${email.name} COLLATE NOCASE LIKE ${sendName}`)
		}

		if (subject) {
			conditions.push(sql`${email.subject} COLLATE NOCASE LIKE ${subject}`)
		}

		if (content) {
			conditions.push(sql`${email.content} COLLATE NOCASE LIKE ${content}`)
		}

		if (type || type === 0) {
			conditions.push(eq(email.type, type))
		}

		if (isDel || isDel === 0) {
			conditions.push(eq(email.isDel, isDel))
		}

		if (conditions.length === 1) {
			query.where(...conditions)
		} else if (conditions.length > 1) {
			query.where(and(...conditions))
		}

		if (timeSort === 'asc') {
			query.orderBy(asc(email.emailId));
		} else {
			query.orderBy(desc(email.emailId));
		}

		return query.limit(size).offset(num);

	},

	async addUser(c, params) {
		const { list } = params;

		if (!Array.isArray(list) || list.length === 0) return [];

		const roleList = await roleService.roleSelectUse(c);
		const defRole = roleList.find(roleRow => roleRow.isDefault === roleConst.isDefault.OPEN);
		if (!defRole) throw new BizError(t('roleNotExist'));
		const seen = new Set();
		const prepared = list.map((emailRow) => {
			const emailAddress = String(emailRow.email || '').trim().toLowerCase();
			if (!verifyUtils.isEmail(emailAddress)) throw new BizError(t('notEmail'));
			if (!c.env.domain.includes(emailUtils.getDomain(emailAddress))) {
				throw new BizError(t('notEmailDomain'));
			}
			if (seen.has(emailAddress)) throw new BizError(t('emailExistDatabase'));
			seen.add(emailAddress);
			const password = emailRow.password || cryptoUtils.genRandomPwd();
			if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
				throw new BizError(t('pwdMinLength'));
			}
			let type = defRole.roleId;
			if (emailRow.roleName) {
				const roleRow = roleList.find(role => role.name === emailRow.roleName);
				if (!roleRow) throw new BizError(t('roleNotExist'));
				type = roleRow.roleId;
			}
			return { email: emailAddress, password, type };
		});

		const created = [];
		for (const row of prepared) {
			const existing = await accountService.selectByEmailIncludeDel(c, row.email);
			if (existing) {
				created.push({ email: row.email, status: 'EXISTS', account: existing });
				continue;
			}
			try {
				created.push({ email: row.email, status: 'PENDING', lifecycle: await userService.add(c, row) });
			} catch {
				created.push({ email: row.email, status: 'FAILED' });
			}
		}
		return created;
	},

	async genToken(c, params) {

		await this.verifyUser(c, params)

		const uuid = uuidv4();

		await c.env.kv.put(KvConst.PUBLIC_KEY, uuid);

		return {token: uuid}
	},

	async verifyUser(c, params) {

		const { email, password } = params

		const userRow = await userService.selectByEmailIncludeDel(c, email);

		if (email !== c.env.admin) {
			throw new BizError(t('notAdmin'));
		}

		if (!userRow || userRow.isDel === isDel.DELETE) {
			throw new BizError(t('notExistUser'));
		}

		if (!await cryptoUtils.verifyPassword(password, userRow.salt, userRow.password)) {
			throw new BizError(t('IncorrectPwd'));
		}
	}

}

export default publicService
