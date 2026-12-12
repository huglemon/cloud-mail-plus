/**
 * [INPUT]: 无外部依赖。
 * [OUTPUT]: 导出 safeAttachmentContentType：把可执行或可渲染的活动内容降级为 application/octet-stream。
 * [POS]: 外部 AI 附件内容的唯一 MIME 出口。REST 下载与 MCP 资源都必须经过它。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
const ACTIVE_CONTENT_TYPE = /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|application\/javascript|text\/javascript|application\/x-shockwave-flash|application\/xml|text\/xml)/i;

export function safeAttachmentContentType(value) {
	const type = String(value || 'application/octet-stream').trim();
	if (!/^[\w.+-]+\/[\w.+-]+$/.test(type)) return 'application/octet-stream';
	return ACTIVE_CONTENT_TYPE.test(type) ? 'application/octet-stream' : type;
}

export default safeAttachmentContentType;
