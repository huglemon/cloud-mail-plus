import http from '@/axios/index.js';

export function settingSet(setting) {
    return http.put('/setting/set',setting)
}

export function settingQuery() {
    return http.get('/setting/query')
}

export function websiteConfig() {
    return http.get('/setting/websiteConfig')
}

export function setBackground(background) {
    return http.put('/setting/setBackground',{background})
}

export function deleteBackground() {
    return http.delete('/setting/deleteBackground')
}

export function forwardDestinationList() {
    return http.get('/setting/forwardDestination/list')
}

export function addForwardDestination(email) {
    return http.post('/setting/forwardDestination/add', { email })
}

export function setForwardDestinationEnabled(forwardDestinationId, enabled) {
    return http.put('/setting/forwardDestination/setEnabled', { forwardDestinationId, enabled })
}

export function deleteForwardDestination(forwardDestinationId) {
    return http.delete('/setting/forwardDestination/delete', { params: { forwardDestinationId } })
}
