/**
 * [INPUT]: 共享 HTTP 客户端与导出凭据。
 * [OUTPUT]: 邮件列表、会话、读写与导出请求。
 * [POS]: Webmail 用户邮件请求入口。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import http from '@/axios/index.js';

export function emailThread(emailId) {
    return http.get('/email/thread', {params: {emailId}})
}

export function emailThreadText(emailId) {
    return http.get('/email/thread', {params: {emailId, body: 1}})
}

export function emailList(accountId, allReceive, emailId, timeSort, size, type, category) {
    return http.get('/email/list', {params: {accountId, allReceive, emailId, timeSort, size, type, category}})
}

export function emailDelete(emailIds) {
    return http.delete('/email/delete?emailIds=' + emailIds)
}

export function emailPermanentDelete(emailIds) {
    return http.delete('/email/permanentDelete?emailIds=' + emailIds)
}

export function emailExport(emailId) {
    const token = localStorage.getItem('token')
    return fetch(`${import.meta.env.VITE_BASE_URL}/email/export?emailId=${emailId}`, {
        headers: { 'Authorization': token }
    }).then(r => {
        if (!r.ok) throw new Error('Export failed')
        return r.blob()
    })
}

export function emailBatchExport(emailIds) {
    const token = localStorage.getItem('token')
    return fetch(`${import.meta.env.VITE_BASE_URL}/email/batchExport?emailIds=${emailIds}`, {
        headers: { 'Authorization': token }
    }).then(r => {
        if (!r.ok) throw new Error('Export failed')
        return r.blob()
    })
}

export function emailLatest(emailId, accountId, allReceive, category) {
    return http.get('/email/latest', {params: {emailId, accountId, allReceive, category}, noMsg: true, timeout: 35 * 1000})
}

export function emailRead(emailIds) {
    return http.put('/email/read', {emailIds})
}

export function emailSend(form,progress) {
    return http.post('/email/send', form,{
        onUploadProgress: (e) => {
            progress(e)
        },
        noMsg: true
    })
}
