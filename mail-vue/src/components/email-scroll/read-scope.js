/**
 * [INPUT]: 虚拟列表中的真实邮件、页码、每页条数与未读枚举。
 * [OUTPUT]: isUnreadMail 与 readScope 计算确认前的未读邮件 ID。
 * [POS]: 一键已读的范围选择逻辑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { EmailUnreadEnum } from '../../enums/email-enum.js'

export function isUnreadMail(mail) {
  return mail.type === 0 && mail.unread === EmailUnreadEnum.UNREAD
}

export function readScope(mails, page, size) {
  // 有勾选时，即使全部已读也不能回退到整页。
  const checked = mails.filter(mail => mail.checked)
  const selected = checked.length > 0
  const start = page * size
  const targets = selected ? checked : mails.slice(start, start + size)
  return {
    selected,
    from: start + 1,
    to: start + targets.length,
    ids: targets.filter(isUnreadMail).map(mail => mail.emailId)
  }
}
