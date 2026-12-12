/**
 * [INPUT]: 无外部依赖。
 * [OUTPUT]: 导出 aiAccessConst：权限白名单、审计通道、草稿/附件上限、限流默认值与附件内联阈值。
 * [POS]: 外部 AI 邮箱 API 的唯一边界常量。服务层与 HTTP 层共用，禁止在别处硬编码权限字符串。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
export const aiAccessConst = {
	permission: {
		MAIL_READ: 'mail:read',
		DRAFT_WRITE: 'draft:write',
		MAIL_SEND: 'mail:send',
	},
	allowedPermissions: ['mail:read', 'draft:write', 'mail:send'],
	defaultPermissions: ['mail:read', 'draft:write'],

	auditResult: {
		OK: 'OK',
		DENIED: 'DENIED',
		ERROR: 'ERROR',
	},

	auditChannel: {
		REST: 'rest',
		MCP: 'mcp',
	},

	maxMailboxesPerToken: 20,
	maxTokenNameLength: 80,
	defaultRateLimitPerMinute: 60,
	maxRateLimitPerMinute: 6000,

	maxRecipientsPerDraft: 50,
	maxAttachmentsPerDraft: 10,
	maxAttachmentBytes: 10 * 1024 * 1024,
	maxTotalAttachmentBytes: 20 * 1024 * 1024,
	attachmentInlineTextMaxBytes: 256 * 1024,
	attachmentInlineResourceMaxBytes: 2 * 1024 * 1024,
	maxSubjectLength: 500,
	maxBodyBytes: 1024 * 1024,
	maxSearchLength: 200,

	idempotencyProcessingStaleMs: 5 * 60 * 1000,
};

export default aiAccessConst;
