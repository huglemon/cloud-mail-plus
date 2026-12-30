/**
 * [INPUT]: Drizzle 邮件表的发件人、主题与引用字段。
 * [OUTPUT]: inboxCategoryFilter 为收件查询生成分类条件。
 * [POS]: 列表、计数与增量轮询共用的分类规则。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { like, or, sql } from 'drizzle-orm';
import email from '../entity/email';

const matches = (column, patterns) => or(...patterns.map(pattern => like(column, pattern)));
const subjectContains = words => matches(email.subject, words.map(word => `%${word}%`));
const senderIs = names => matches(email.sendEmail, names.map(name => `${name}@%`));

// 表单询盘经常由自动邮箱代发。先保护往来与商机，再识别营销和系统邮件。
const direct = or(
	sql`length(trim(${email.inReplyTo})) > 0 OR length(trim(${email.relation})) > 0`,
	matches(email.subject, ['Re:%', '回复:%', '回复：%']),
	subjectContains([
		'inquir', 'enquir', 'RFQ', 'quotation', 'request a quote', 'quote request',
		'contact form', 'contact us', 'form submission', 'new submission', 'new lead', 'new message from',
		'price request', 'request for quote', 'customer message', 'website message',
		'询盘', '询价', '报价', '采购', '客户留言', '表单提交', '新线索',
	]),
);
const promotion = or(
	senderIs(['newsletter', 'newsletters', 'promotions', 'offers']),
	subjectContains(['newsletter', 'special offer', 'discount code', 'flash sale', 'sale ends',
		'限时优惠', '促销', '优惠券', '订阅周报']),
	sql`lower(${email.subject}) GLOB '*[0-9]% off*'`,
);
const notification = or(
	sql`lower(${email.sendEmail}) GLOB 'no_reply@*'`,
	senderIs(['noreply', 'no-reply', 'donotreply', 'do-not-reply', 'notification',
		'notifications', 'alerts', 'mailer-daemon', 'postmaster']),
	subjectContains(['verification code', 'security alert', 'sign-in alert', 'password reset',
		'one-time password', 'delivery status notification', '验证码', '安全提醒', '登录提醒', '密码重置', '投递失败']),
);

export function inboxCategoryFilter(category) {
	if (!['primary', 'notifications', 'promotions'].includes(category)) return undefined;
	return sql`(CASE
		WHEN ${direct} THEN 'primary'
		WHEN ${promotion} THEN 'promotions'
		WHEN ${notification} THEN 'notifications'
		ELSE 'primary'
	END) = ${category}`;
}
