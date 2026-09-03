import orm from '../entity/orm';
import forwardDestination from '../entity/forward-destination';
import verifyUtils from '../utils/verify-utils';
import BizError from '../error/biz-error';
import { and, asc, eq } from 'drizzle-orm';

function normalizeEmail(email) {
	return String(email ?? '').trim().toLowerCase();
}

const forwardDestinationService = {
	async list(c) {
		return orm(c).select().from(forwardDestination).orderBy(asc(forwardDestination.email)).all();
	},

	async add(c, email) {
		email = normalizeEmail(email);
		if (!verifyUtils.isEmail(email)) {
			throw new BizError('请输入有效的邮箱地址');
		}

		const existing = await orm(c).select().from(forwardDestination).where(eq(forwardDestination.email, email)).get();
		if (existing) {
			throw new BizError('该转发邮箱已存在');
		}

		return orm(c).insert(forwardDestination).values({ email }).returning().get();
	},

	async setEnabled(c, forwardDestinationId, enabled) {
		await orm(c).update(forwardDestination).set({ enabled: enabled ? 1 : 0, updateTime: new Date().toISOString() })
			.where(eq(forwardDestination.forwardDestinationId, Number(forwardDestinationId))).run();
	},

	async delete(c, forwardDestinationId) {
		await orm(c).delete(forwardDestination).where(eq(forwardDestination.forwardDestinationId, Number(forwardDestinationId))).run();
	},

	async isEnabled(c, email) {
		email = normalizeEmail(email);
		return !!await orm(c).select({ id: forwardDestination.forwardDestinationId }).from(forwardDestination)
			.where(and(eq(forwardDestination.email, email), eq(forwardDestination.enabled, 1))).get()
	}
};

export { normalizeEmail };
export default forwardDestinationService;
