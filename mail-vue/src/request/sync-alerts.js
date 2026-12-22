/**
 * [INPUT]: 依赖 @/axios/index.js 的 JWT 请求封装。
 * [OUTPUT]: 导出管理员同步异常列表查询与收件/发件单条重放请求函数。
 * [POS]: 同步异常管理页面的唯一 HTTP 入口；仅管理员路由可达。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import http from '@/axios/index.js'

export function syncAlertsList(limit = 50) {
    return http.get('/admin/sync-alerts', {
        params: { limit },
        noMsg: true
    })
}

export function syncAlertsReplayInbound(emailId) {
    return http.post(`/admin/sync-alerts/inbound/${emailId}/replay`, null, { noMsg: true })
}

export function syncAlertsReplaySent(idempotencyKey) {
    return http.post('/admin/sync-alerts/sent/replay', { idempotencyKey }, { noMsg: true })
}
