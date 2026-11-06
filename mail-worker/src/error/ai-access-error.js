/**
 * [INPUT]: 无外部依赖。
 * [OUTPUT]: 导出 AiAccessError，携带机器可读 error 代码、HTTP 状态码与可选 Retry-After。
 * [POS]: external AI mailbox API 的统一错误类型。HTTP 层据此输出稳定错误码，服务层不得直接拼状态码。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
export default class AiAccessError extends Error {
	constructor(error, message, status = 400, options = {}) {
		super(message);
		this.name = 'AiAccessError';
		this.error = error;
		this.status = status;
		this.retryAfter = options.retryAfter || null;
		this.details = options.details || null;
	}
}
