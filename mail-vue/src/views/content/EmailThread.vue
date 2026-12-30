<!--
[INPUT]: 当前邮件 ID、会话目录与纯文本接口、日期格式化工具。
[OUTPUT]: 按时间排列的可折叠往来邮件。
[POS]: 用户邮件详情页的只读会话区域。
[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
-->
<template>
  <details class="thread" @toggle="toggleThread">
    <summary class="trigger">
      <Icon icon="mdi:forum-outline" width="17" />
      {{ $t('mailThread') }}
      <span v-if="messages.length > 1">({{ messages.length }})</span>
      <Icon class="arrow" icon="mdi:chevron-down" width="16" />
    </summary>
    <div class="timeline" aria-live="polite">
      <el-button v-if="failed" link type="primary" @click="load">{{ $t('threadRetry') }}</el-button>
      <span v-else-if="loading">{{ $t('threadLoading') }}</span>
      <span v-else-if="messages.length < 2">{{ $t('threadEmpty') }}</span>
      <template v-else>
        <details v-for="item in messages" :key="item.emailId" class="message"
                 :class="{ current: item.emailId === emailId }" @toggle="toggleMessage($event, item)">
          <summary>
            <div class="meta">
              <span>{{ $t(item.type === 1 ? 'sent' : 'threadReceived') }}</span>
              <strong>{{ participant(item) }}</strong>
              <span v-if="item.emailId === emailId" class="marker">{{ $t('threadCurrent') }}</span>
              <time>{{ formatDetailDate(item.createTime) }}</time>
            </div>
            <div class="subject">
              <span>{{ item.subject || $t('noSubject') }}</span>
              <Icon class="arrow" icon="mdi:chevron-down" width="16" />
            </div>
          </summary>
          <el-button v-if="item.failed" link type="primary" @click="loadBody(item)">{{ $t('threadRetry') }}</el-button>
          <span v-else-if="item.loading">{{ $t('threadLoading') }}</span>
          <div v-else class="body">{{ item.body || $t('threadNoText') }}</div>
        </details>
      </template>
    </div>
  </details>
</template>

<script setup>
import { ref } from 'vue'
import { Icon } from '@iconify/vue'
import { emailThread, emailThreadText } from '@/request/email.js'
import { formatDetailDate } from '@/utils/day.js'

const props = defineProps({ emailId: { type: Number, required: true } })
const messages = ref([])
const loading = ref(false)
const failed = ref(false)

function participant(item) {
  if (item.type === 1) {
    try {
      const addresses = JSON.parse(item.recipient).map(person => person.address).filter(Boolean)
      if (addresses.length) return addresses.join(', ')
    } catch {
      // 历史记录缺少结构化收件人时显示发件人。
    }
  }
  return item.name ? `${item.name} <${item.sendEmail}>` : item.sendEmail
}

function toggleThread(event) {
  if (event.target.open && !loading.value) load()
}

async function load() {
  loading.value = true
  failed.value = false
  try {
    messages.value = await emailThread(props.emailId)
  } catch {
    failed.value = true
  } finally {
    loading.value = false
  }
}

function toggleMessage(event, item) {
  if (event.target.open && !item.loading && item.body === undefined) loadBody(item)
}

async function loadBody(item) {
  item.loading = true
  item.failed = false
  try {
    item.body = await emailThreadText(item.emailId) || ''
  } catch {
    item.failed = true
  } finally {
    item.loading = false
  }
}
</script>

<style scoped>
.thread { margin-bottom: 12px; font-size: 14px; }
summary { cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
.trigger, .meta, .subject { display: flex; align-items: center; gap: 6px; }
.trigger { width: fit-content; color: var(--el-color-primary); padding: 4px 0; }
details[open] > summary .arrow { transform: rotate(180deg); }
.timeline { margin-top: 8px; color: var(--el-text-color-secondary); }
.message { border-left: 2px solid var(--el-border-color); padding: 10px 12px; }
.message + .message { margin-top: 4px; }
.current { border-color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
.meta { flex-wrap: wrap; font-size: 12px; }
strong, .subject, .body { color: var(--el-text-color-primary); overflow-wrap: anywhere; }
.marker { color: var(--el-color-primary); }
time { margin-left: auto; }
.subject { justify-content: space-between; margin-top: 5px; }
.arrow { flex-shrink: 0; }
.body { white-space: pre-wrap; line-height: 1.65; margin-top: 12px; }
</style>
