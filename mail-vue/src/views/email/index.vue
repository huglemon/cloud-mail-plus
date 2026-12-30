<!--
[INPUT]: 邮箱状态、分类收件请求、邮件滚动列表与自动刷新设置。
[OUTPUT]: 提供分类浏览、当前邮箱星标、时间排序和增量收件。
[POS]: 用户收件箱视图，保留当前分类与邮件详情的导航状态。
[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
-->
<template>
  <section class="inbox">
    <nav class="categories" :aria-label="$t('inbox')">
      <button v-for="item in categories" :key="item.id" type="button"
              :aria-pressed="category === item.id" :title="$t(item.hint)"
              @click="category = item.id">
        <Icon :icon="item.icon" width="18" aria-hidden="true"/>
        {{ $t(item.label) }}
      </button>
    </nav>
    <emailScroll ref="scroll" :key="listKey"
                 :cancel-success="cancelStar"
                 :star-success="addStar"
                 :getEmailList="getEmailList"
                 :emailDelete="emailDelete"
                 :emailPermanentDelete="emailPermanentDelete"
                 :star-add="starAdd"
                 :star-cancel="starCancel"
                 :time-sort="timeSort"
                 :email-read="emailRead"
                 :show-unread="true"
                 actionLeft="4px"
                 @jump="jumpContent"
    >
      <template #name="{ email }">
        <template v-if="email.type === 1">{{ $t('sent') }} · {{ sentRecipientLabel(email) }}</template>
        <template v-else>{{ email.name || email.sendEmail }}</template>
      </template>
      <template #first>
        <Icon class="icon" @click="changeTimeSort" icon="material-symbols-light:timer-arrow-down-outline"
              v-if="timeSort === 0" width="28" height="28"/>
        <Icon class="icon" @click="changeTimeSort" icon="material-symbols-light:timer-arrow-up-outline" v-else
              width="28" height="28"/>
      </template>

    </emailScroll>
  </section>
</template>

<script setup>
import {useAccountStore} from "@/store/account.js";
import {useEmailStore} from "@/store/email.js";
import {useSettingStore} from "@/store/setting.js";
import emailScroll from "@/components/email-scroll/index.vue"
import {emailList, emailDelete, emailPermanentDelete, emailLatest, emailRead} from "@/request/email.js";
import {starAdd, starCancel} from "@/request/star.js";
import { sentRecipientLabel } from '@/utils/mail-recipient.js'
import {computed, defineOptions, onActivated, onMounted, onBeforeUnmount, ref} from "vue";
import router from "@/router/index.js";
import {Icon} from "@iconify/vue";
import { useRoute } from 'vue-router'

defineOptions({
  name: 'email'
})

const route = useRoute();
const emailStore = useEmailStore();
const accountStore = useAccountStore();
const settingStore = useSettingStore();
const categories = [
  { id: 'primary', label: 'inboxPrimary', hint: 'inboxPrimaryHint', icon: 'mdi:inbox-outline' },
  { id: 'starred', label: 'inboxStarred', hint: 'inboxStarredHint', icon: 'mdi:star-outline' },
  { id: 'notifications', label: 'inboxNotifications', hint: 'inboxNotificationsHint', icon: 'mdi:bell-outline' },
  { id: 'promotions', label: 'inboxPromotions', hint: 'inboxPromotionsHint', icon: 'mdi:tag-outline' },
  { id: 'all', label: 'all', hint: 'inboxAllHint', icon: 'mdi:email-multiple-outline' }
]
const category = ref('primary')
const starred = computed(() => category.value === 'starred')
const aggregate = computed(() => starred.value ? 0 : accountStore.currentAccount.allReceive)
const timeSort = ref(0)
const scroll = ref(null)
// 每个筛选组合独立持有分页游标、勾选项和请求，旧响应仅能更新离开的列表。
const listKey = computed(() => [
  accountStore.currentAccountId, aggregate.value, category.value, timeSort.value
].join(':'))

function changeTimeSort() {
  timeSort.value = timeSort.value ? 0 : 1
}

function jumpContent(email) {
  emailStore.contentData.email = email
  emailStore.contentData.delType = 'logic'
  emailStore.contentData.showUnread = email.type === 0
  emailStore.contentData.showStar = true
  emailStore.contentData.showReply = true
  router.push('/message')
}

let timer
let stopped = false

function scheduleRefresh() {
  const interval = settingStore.settings.autoRefresh
  timer = setTimeout(latest, interval > 1 ? interval * 1000 : 3000)
}

onMounted(scheduleRefresh)

// 从详情、已发送或全局星标返回时，旧邮件也可能新增或取消星标。
onActivated(() => {
  if (starred.value) scroll.value?.refreshList()
})

onBeforeUnmount(() => {
  stopped = true
  clearTimeout(timer)
})

async function latest() {
  const list = scroll.value
  const cursor = list?.latestEmail
  try {
    if (route.name !== 'email' || !(settingStore.settings.autoRefresh > 1) || !cursor) return
    const rows = await emailLatest(cursor.emailId, accountStore.currentAccountId,
        aggregate.value, category.value)
    if (stopped || list !== scroll.value || list.latestEmail !== cursor) return
    for (const row of rows) list.addItem(row)
  } catch (error) {
    if (error?.code === 401 || error?.code === 403) settingStore.settings.autoRefresh = 0
  } finally {
    if (!stopped) scheduleRefresh()
  }
}

function addStar(email) {
  emailStore.starScroll?.addItem(email)
}

function cancelStar(email) {
  emailStore.starScroll?.deleteEmail([email.emailId])
  if (starred.value && email.accountId === accountStore.currentAccountId) {
    scroll.value?.deleteEmail([email.emailId])
  }
}

function getEmailList(emailId, size) {
  return emailList(accountStore.currentAccountId, aggregate.value,
      emailId, timeSort.value, size, 0, category.value)
}
</script>

<style scoped>
.inbox {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  min-width: 0;
  overflow: hidden;
  height: 100%;
}
.categories {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.categories button {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 2px;
  background: transparent;
  border: 0;
  border-bottom: 2px solid transparent;
  font: inherit;
  font-size: 14px;
  color: var(--el-text-color-regular);
  cursor: pointer;
}
.categories button:hover { background: var(--el-fill-color-light); }
.categories button[aria-pressed="true"] {
  color: var(--el-color-primary);
  border-bottom-color: currentColor;
  font-weight: 600;
}
.categories button:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: -3px; }
.icon { cursor: pointer; }
@media (max-width: 900px) {
  .categories button { overflow-wrap: anywhere; font-size: 12px; flex-direction: column; gap: 3px; min-height: 52px; }
}
</style>
