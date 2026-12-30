/**
 * [INPUT]: D1 邮件、邮箱、可选的投递标识映射与 emailUtils。
 * [OUTPUT]: listThread 返回会话目录，threadText 按需读取纯文本。
 * [POS]: Webmail 详情页的只读会话查询。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { emailConst, isDel } from '../const/entity-const';
import emailUtils from '../utils/email-utils';

const visible = `
	FROM email e JOIN account a ON a.account_id = e.account_id AND a.user_id = e.user_id
	WHERE e.user_id = ? AND a.is_del = ${isDel.NORMAL} AND e.is_del = ${isDel.NORMAL}
	AND e.status <> ${emailConst.status.SAVING}`;

export async function threadText(db, userId, emailId) {
	const row = await db.prepare(`SELECT e.text, e.content ${visible} AND e.email_id = ?`)
		.bind(userId, emailId).first();
	if (!row) return null;
	return row.text?.trim() || emailUtils.htmlToText(row.content);
}

export async function listThread(db, userId, emailId) {
	// 投递映射表在首次 Cloudflare 发信时创建，读信不触发建表。
	const mappings = await db.prepare(
		"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outbound_message_id'"
	).first();
	const aliases = mappings ? `
		UNION ALL SELECT s.email_id, m.provider_message_id
		FROM scoped s JOIN outbound_message_id m ON m.email_id = s.email_id` : '';

	// 将邮件与标识视为两类节点。共享引用可跨过缺失的父信，UNION 去重并终止环路。
	const { results } = await db.prepare(`
		WITH RECURSIVE
		anchor AS (SELECT e.email_id, e.account_id ${visible} AND e.email_id = ?),
		scoped AS MATERIALIZED (
			SELECT e.email_id, e.message_id, e.in_reply_to, e.relation
			${visible} AND e.account_id = (SELECT account_id FROM anchor)
		),
		known(id, ref) AS (
			SELECT email_id, trim(message_id, ' <>') FROM scoped WHERE message_id <> ''
			${aliases}
		),
		headers(id, refs) AS (
			SELECT email_id, coalesce(in_reply_to,'') || ' ' || coalesce(relation,'')
			FROM scoped WHERE in_reply_to <> '' OR relation <> ''
		),
		tokens(id, ids) AS (
			SELECT id, replace(replace(replace(replace(replace(replace(refs,
				'<',' '),'>',' '),char(9),' '),char(10),' '),char(13),' '),',',' ')
			FROM headers
		),
		edges AS MATERIALIZED (
			SELECT id AS mail, ref FROM known WHERE ref <> ''
			UNION ALL
			SELECT t.id, j.value FROM tokens t,
				json_each('[' || replace(json_quote(t.ids),' ','","') || ']') j
			-- 忽略旧客户端附带的注释词，短标识仅匹配真实投递记录。
			WHERE j.value LIKE '_%@_%' OR j.value IN (SELECT ref FROM known WHERE ref <> '')
		),
		thread(node) AS (
			SELECT email_id FROM anchor
			UNION SELECT ref FROM edges JOIN thread ON mail = node WHERE typeof(node) = 'integer'
			UNION SELECT mail FROM edges JOIN thread ON ref = node WHERE typeof(node) = 'text'
		)
		SELECT e.email_id AS emailId, e.send_email AS sendEmail, e.name, e.subject,
			e.type, e.recipient, e.create_time AS createTime
		FROM email e JOIN thread ON e.email_id = node
		WHERE typeof(node) = 'integer'
		ORDER BY e.create_time, e.email_id
	`).bind(userId, emailId, userId).all();
	return results;
}
