<!--
  [INPUT]: 依赖 @/request/sync-alerts.js、Element Plus 表格/标签与 @/utils/day.js 时区格式化。
  [OUTPUT]: 管理员同步异常页：分级展示终态失败与重试中记录，并支持一键核验后重放。
  [POS]: 仅 permKeys 包含 '*' 的管理员可见；重放一律通过后端入队核验，不直接伪造 SYNCED。
  [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
-->
<template>
  <div class="sync-alerts">
    <div class="header-actions">
      <div class="summary-tags">
        <el-tag type="danger" effect="plain">
          {{ $t('syncTerminalFailed') }}: {{ summary.inboundFailed + summary.sentFailed }}
        </el-tag>
        <el-tag type="warning" effect="plain">
          {{ $t('syncRetryingBlocked') }}: {{ summary.inboundRetrying + summary.sentRetrying }}
        </el-tag>
      </div>
      <span class="spacer"></span>
      <el-button size="small" :loading="loading" @click="loadAlerts">
        <Icon icon="ion:reload" width="15" height="15" style="margin-right: 4px"/>
        {{ $t('syncRefresh') }}
      </el-button>
    </div>

    <el-scrollbar class="scrollbar">
      <el-tabs v-model="activeTab" class="alerts-tabs">
        <el-tab-pane :label="`${$t('syncInboundTab')} (${inbound.length})`" name="inbound">
          <el-table v-if="inbound.length > 0" :data="inbound" stripe style="width: 100%" v-loading="loading">
            <el-table-column prop="emailId" :label="$t('aiTokenEmailId')" width="96"/>
            <el-table-column prop="toEmail" :label="$t('syncMailbox')" min-width="180" show-overflow-tooltip/>
            <el-table-column prop="subject" :label="$t('syncSubject')" min-width="200" show-overflow-tooltip/>
            <el-table-column :label="$t('syncStatus')" width="140">
              <template #default="{ row }">
                <el-tag :type="statusTagType(row.status)" size="small">{{ row.status }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="error" :label="$t('aiTokenErrorCode')" min-width="180" show-overflow-tooltip>
              <template #default="{ row }">{{ row.error || '-' }}</template>
            </el-table-column>
            <el-table-column :label="$t('syncUpdatedAt')" width="170">
              <template #default="{ row }">{{ formatTime(row.updatedAt) }}</template>
            </el-table-column>
            <el-table-column :label="$t('aiTokenAction')" width="140" fixed="right">
              <template #default="{ row }">
                <el-button
                    type="primary"
                    link
                    size="small"
                    :disabled="!row.canReplay"
                    :loading="replayingKey === `in:${row.emailId}`"
                    @click="handleReplayInbound(row)"
                >
                  {{ $t('syncReplayAction') }}
                </el-button>
              </template>
            </el-table-column>
          </el-table>
          <el-empty v-else-if="!loading" :description="$t('syncEmpty')"/>
        </el-tab-pane>

        <el-tab-pane :label="`${$t('syncSentTab')} (${sent.length})`" name="sent">
          <el-table v-if="sent.length > 0" :data="sent" stripe style="width: 100%" v-loading="loading">
            <el-table-column prop="account" :label="$t('syncMailbox')" min-width="180" show-overflow-tooltip/>
            <el-table-column prop="idempotencyKey" :label="$t('syncIdempotencyKey')" min-width="220" show-overflow-tooltip/>
            <el-table-column :label="$t('syncStatus')" width="120">
              <template #default="{ row }">
                <el-tag :type="statusTagType(row.status)" size="small">{{ row.status }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="attempts" :label="$t('syncAttempts')" width="84"/>
            <el-table-column prop="error" :label="$t('aiTokenErrorCode')" min-width="180" show-overflow-tooltip>
              <template #default="{ row }">{{ row.error || '-' }}</template>
            </el-table-column>
            <el-table-column :label="$t('syncUpdatedAt')" width="170">
              <template #default="{ row }">{{ formatTime(row.updatedAt) }}</template>
            </el-table-column>
            <el-table-column :label="$t('aiTokenAction')" width="140" fixed="right">
              <template #default="{ row }">
                <el-button
                    type="primary"
                    link
                    size="small"
                    :disabled="!row.canReplay"
                    :loading="replayingKey === `sent:${row.idempotencyKey}`"
                    @click="handleReplaySent(row)"
                >
                  {{ $t('syncReplayAction') }}
                </el-button>
              </template>
            </el-table-column>
          </el-table>
          <el-empty v-else-if="!loading" :description="$t('syncEmpty')"/>
        </el-tab-pane>
      </el-tabs>
    </el-scrollbar>
  </div>
</template>

<script setup>
import { onActivated, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Icon } from '@iconify/vue'
import { formatDetailDate } from '@/utils/day.js'
import {
  syncAlertsList,
  syncAlertsReplayInbound,
  syncAlertsReplaySent,
} from '@/request/sync-alerts.js'

defineOptions({
  name: 'sync-alerts'
})

const { t } = useI18n()
const activeTab = ref('inbound')
const loading = ref(false)
const replayingKey = ref('')
const inbound = ref([])
const sent = ref([])
const summary = reactive({
  inboundFailed: 0,
  inboundRetrying: 0,
  sentFailed: 0,
  sentRetrying: 0,
  total: 0,
})

function formatTime(value) {
  return value ? formatDetailDate(value) : '-'
}

function statusTagType(status) {
  if (status === 'FAILED') return 'danger'
  if (status === 'RETRYING' || status === 'PENDING') return 'warning'
  return 'info'
}

function errorMessage(error, fallback) {
  return error?.message || fallback
}

async function loadAlerts() {
  loading.value = true
  try {
    const data = await syncAlertsList(50)
    inbound.value = Array.isArray(data?.inbound) ? data.inbound : []
    sent.value = Array.isArray(data?.sent) ? data.sent : []
    Object.assign(summary, {
      inboundFailed: data?.summary?.inboundFailed || 0,
      inboundRetrying: data?.summary?.inboundRetrying || 0,
      sentFailed: data?.summary?.sentFailed || 0,
      sentRetrying: data?.summary?.sentRetrying || 0,
      total: data?.summary?.total || 0,
    })
  } catch (error) {
    ElMessage.error(errorMessage(error, t('syncLoadFailed')))
  } finally {
    loading.value = false
  }
}

async function handleReplayInbound(row) {
  try {
    await ElMessageBox.confirm(
        t('syncReplayInboundConfirm', { id: row.emailId }),
        t('syncReplayAction'),
        { type: 'warning' }
    )
  } catch {
    return
  }
  replayingKey.value = `in:${row.emailId}`
  try {
    await syncAlertsReplayInbound(row.emailId)
    ElMessage.success(t('syncReplayQueued'))
    await loadAlerts()
  } catch (error) {
    ElMessage.error(errorMessage(error, t('syncReplayFailed')))
  } finally {
    replayingKey.value = ''
  }
}

async function handleReplaySent(row) {
  try {
    await ElMessageBox.confirm(
        t('syncReplaySentConfirm'),
        t('syncReplayAction'),
        { type: 'warning' }
    )
  } catch {
    return
  }
  replayingKey.value = `sent:${row.idempotencyKey}`
  try {
    await syncAlertsReplaySent(row.idempotencyKey)
    ElMessage.success(t('syncReplayQueued'))
    await loadAlerts()
  } catch (error) {
    ElMessage.error(errorMessage(error, t('syncReplayFailed')))
  } finally {
    replayingKey.value = ''
  }
}

onMounted(loadAlerts)
onActivated(loadAlerts)
</script>

<style scoped lang="scss">
.sync-alerts {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 16px 20px;
  box-sizing: border-box;
  background: var(--el-bg-color-page);
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.summary-tags {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.spacer {
  flex: 1;
}

.scrollbar {
  flex: 1;
  min-height: 0;
}

.alerts-tabs {
  background: var(--el-bg-color);
  border: 1px solid var(--el-border-color-light);
  border-radius: 10px;
  padding: 12px 16px;
}
</style>
