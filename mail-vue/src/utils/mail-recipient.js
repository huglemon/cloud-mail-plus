/**
 * [INPUT]: 邮件记录中的 toEmail 与 recipient。
 * [OUTPUT]: sentRecipientLabel 返回收件人地址文本。
 * [POS]: 已发送与当前邮箱星标列表共用的收件人展示逻辑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
export function sentRecipientLabel(email) {
  if (email?.toEmail) return email.toEmail;
  try {
    const recipients = JSON.parse(email?.recipient || '[]');
    return recipients.map(item => item?.address).filter(Boolean).join(', ');
  } catch {
    return '';
  }
}
