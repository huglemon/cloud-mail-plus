/**
 * [INPUT]: Pinia 与邮件列表操作事件。
 * [OUTPUT]: useEmailStore 保存详情、星标与删除状态。
 * [POS]: 邮件列表、阅读页和写信面板之间的共享状态。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { defineStore } from 'pinia'

export const useEmailStore = defineStore('email', {
    state: () => ({
        deleteIds: 0,
        starScroll: null,
        cancelStarEmailId: 0,
        addStarEmailId: 0,
        contentData: {
            email: null,
            delType: null,
            showStar: true,
            showReply: true,
            showUnread: false
        },
        sendScroll: null,
    }),
    persist: {
        pick: ['contentData'],
    },
})
