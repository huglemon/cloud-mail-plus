/**
 * [INPUT]: 依赖统一 HTTP 客户端访问 /account。
 * [OUTPUT]: 提供邮箱游标查询、增删、置顶、设置与客户端密码请求。
 * [POS]: 邮箱列表与客户端配置的请求入口。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import http from '@/axios/index.js'

export function accountList(accountId, size, lastSort, order = 'default', keyword = '', lastValue) {
    return http.get('/account/list', {params: {accountId, size, lastSort, order, keyword, lastValue}});
}

export function accountAdd(email,token) {
    return http.post('/account/add', {email,token})
}

export function accountSetName(accountId,name) {
    return http.put('/account/setName', {name,accountId})
}

export function accountSetForward(accountId, forwardEmail, enabled) {
    return http.put('/account/setForward', { accountId, forwardEmail, enabled })
}

export function accountDelete(accountId) {
    return http.delete('/account/delete', {params: {accountId}})
}

export function accountSetAllReceive(accountId) {
    return http.put('/account/setAllReceive', {accountId})
}

export function accountSetAsTop(accountId, pinned = true) {
    return http.put('/account/setAsTop', {accountId, pinned})
}

export function getMailAccess(accountId) {
    return http.get(`/account/${accountId}/mail-access`, { noRetry: true })
}

export function rotateMailPassword(accountId) {
    return http.post(`/account/${accountId}/rotate-mail-password`, null, { noRetry: true })
}
