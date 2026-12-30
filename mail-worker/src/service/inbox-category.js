/**
 * [INPUT]: Drizzle 邮件表的发件地址、主题与引用字段。
 * [OUTPUT]: inboxCategoryFilter 为收件查询生成互斥分类条件。
 * [POS]: 列表、计数与增量轮询共用的分类规则。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { like, or, sql } from 'drizzle-orm';
import email from '../entity/email';

const matches = (column, patterns) => or(...patterns.map(pattern => like(column, pattern)));
const subjectContains = words => matches(email.subject, words.map(word => `%${word}%`));

const inquiry = subjectContains([
	'inquir', 'enquir', 'RFQ', 'quotation', 'request a quote', 'quote request',
	'contact form', 'contact us', 'form submission', 'new submission', 'new lead', 'new message from',
	'price request', 'request for quote', 'customer message', 'website message',
	'询盘', '询价', '报价', '采购', '客户留言', '表单提交', '新线索',
]);

const reply = or(
	sql`length(trim(coalesce(${email.inReplyTo}, ''))) > 0 OR length(trim(coalesce(${email.relation}, ''))) > 0`,
	matches(sql`ltrim(coalesce(${email.subject}, ''))`, ['Re:%', '回复:%', '回复：%']),
);

const promotion = or(
	matches(email.sendEmail, ['newsletter@%', 'newsletters@%', 'promotions@%', 'offers@%']),
	subjectContains(['newsletter', 'special offer', 'discount code', 'flash sale', 'sale ends',
		'限时优惠', '促销', '优惠券', '订阅周报']),
	sql`lower(${email.subject}) GLOB '*[0-9]% off*'`,
);

// 只检查 @ 前的账号。用分隔符包围账号，统一匹配首尾和中间的自动发件标记。
const localPart = sql`'.' || lower(substr(${email.sendEmail}, 1, instr(${email.sendEmail}, '@') - 1)) || '.'`;
const automaticNames = [
	'no[-._]reply', 'noreply', 'donotreply', 'do-not-reply', 'notification', 'notifications',
	'notify', 'alert', 'alerts', 'mailer-daemon', 'postmaster', 'automated', 'noresponse',
];
const automaticSender = or(
	...automaticNames.map(name => sql`sender_account GLOB ${`*[-._+]${name}[-._+]*`}`),
	// 通用账号只匹配具体平台，保留同域员工及其他公司的账单、支持往来。
	matches(email.sendEmail, [
		'security@github.com', 'billing@github.com',
		'team@vercel.com', 'billing@vercel.com', 'billing@cloudflare.com',
		'payments@google.com', 'googleads@google.com', 'search-console@google.com',
		'security@facebookmail.com', 'friends@facebookmail.com',
		'jobs-listings@linkedin.com', 'updates@linkedin.com',
		'updates@vercel.com', 'team@supabase.io', 'updates@slack.com',
		'email@accounts.openai.com',
		'service@paypal.com', 'receipts@stripe.com', 'billing@stripe.com',
	]),
);

const systemSubject = subjectContains([
	'verification code', 'security alert', 'sign-in alert', 'password reset', 'one-time password',
	'delivery status notification', 'verify your email', 'confirm your email address', 'reset your password',
	'new sign-in', 'new login', 'unusual sign-in', 'login code', 'sign-in code', 'one-time code',
	'payment failed', 'payment receipt', 'your invoice is ready', 'subscription renewed',
	'deployment failed', 'build failed', 'workflow run failed', 'domain expiration', 'undeliverable:',
	'验证码', '安全提醒', '登录提醒', '密码重置', '投递失败', '重置密码', '异常登录',
	'登录通知', '安全警报', '邮箱验证', '付款失败', '自动续费', '部署失败', '系统通知',
]);

// 仅内联源码内的固定规则，D1 的绑定参数留给分类值和外围查询。
// 平台自动跟帖也有引用头。真人回复仅在发件账号未命中自动规则时优先。
const classification = sql`(SELECT CASE
	WHEN ${inquiry} THEN 'primary'
	WHEN ${promotion} AND NOT is_reply THEN 'promotions'
	WHEN ${automaticSender} THEN 'notifications'
	WHEN ${systemSubject} AND NOT is_reply THEN 'notifications'
	ELSE 'primary'
END FROM (SELECT (${reply}) AS is_reply, ${localPart} AS sender_account))`.inlineParams();

export function inboxCategoryFilter(category) {
	if (!['primary', 'notifications', 'promotions'].includes(category)) return undefined;
	return sql`${classification} = ${category}`;
}
