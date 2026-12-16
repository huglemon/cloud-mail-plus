/**
 * [INPUT]: 依赖 @/axios/index.js 的 JWT 请求封装。
 * [OUTPUT]: 导出外部 AI 令牌的列表、创建、修改可管理邮箱、撤销、删除、审计与可绑定邮箱查询函数。
 * [POS]: 管理员令牌页面的唯一 HTTP 入口；仅 admin 路由可达。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import http from '@/axios/index.js'

// 外部 AI 令牌管理。管理端点返回真实 HTTP 4xx，调用方自行展示 message。
export function aiAccessTokens() {
    return http.get('/admin/ai-access/tokens', { noMsg: true })
}

export function aiAccessCreateToken(form) {
    return http.post('/admin/ai-access/tokens', form, { noMsg: true })
}

export function aiAccessRevokeToken(tokenId) {
    return http.post(`/admin/ai-access/tokens/${tokenId}/revoke`, null, { noMsg: true })
}

export function aiAccessUpdateTokenMailboxes(tokenId, mailboxes) {
    return http.put(`/admin/ai-access/tokens/${tokenId}/mailboxes`, { mailboxes }, { noMsg: true })
}

export function aiAccessDeleteToken(tokenId) {
    return http.delete(`/admin/ai-access/tokens/${tokenId}`, { noMsg: true })
}

export function aiAccessTokenAudit(tokenId, { limit = 50, cursor } = {}) {
    return http.get(`/admin/ai-access/tokens/${tokenId}/audit`, {
        params: { limit, cursor },
        noMsg: true
    })
}

export function aiAccessMailboxes(q) {
    return http.get('/admin/ai-access/mailboxes', {
        params: { q, limit: 500 },
        noMsg: true
    })
}
