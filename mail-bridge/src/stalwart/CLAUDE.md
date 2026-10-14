# mail-bridge/src/stalwart/
> L2 | 父级: ../CLAUDE.md

成员清单
principal-client.js: Stalwart 主体查询及生命周期请求。
inbound-client.js: SMTP 投递；已接收异常保留 UNCERTAIN。
sent-client.js: IMAP 归档及收件箱核验；垃圾箱命中后移入。
mail-marker.js: 从幂等键派生邮件头标记。
inbound-content.js: 解码正文、地址和附件内容摘要。

按标记核验优先；失败后比较同邮箱完整内容。
回退按服务端序号限定为最近 50 个邮件。
内容不一致或无 Message-ID 时不得返回成功。
[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
