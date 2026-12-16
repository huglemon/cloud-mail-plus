<!--
  [INPUT]: 依赖 @/request/ai-access.js、Element Plus 表单/表格、@/utils/day.js 时区格式化。
  [OUTPUT]: 管理员的外部 AI 令牌页：发放、修改可管理邮箱、撤销、删除、审计与无密钥的 MCP 安装引导。
  [POS]: 只有 permKeys 包含 '*' 的管理员可见；普通用户既无菜单也无路由。
  [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
-->
<template>
  <div class="ai-access">
    <div class="header-actions">
      <el-button type="primary" size="small" @click="openCreate">
        <Icon icon="ion:add-outline" width="18" height="18" style="margin-right: 4px"/>
        {{ $t('aiTokenCreate') }}
      </el-button>
      <el-button size="small" @click="openMcpGuide">{{ $t('aiMcpGuideOpen') }}</el-button>
      <span class="spacer"></span>
      <Icon class="icon" icon="ion:reload" width="18" height="18" @click="loadTokens"/>
    </div>

    <el-scrollbar class="scrollbar">
      <div class="loading" :class="listLoading ? 'loading-show' : 'loading-hide'">
        <loading/>
      </div>

      <div class="token-grid" v-if="tokens.length > 0">
        <div class="token-card" v-for="token in tokens" :key="token.id">
          <div class="card-head">
            <div class="name" :title="token.name">{{ token.name }}</div>
            <el-tag :type="statusType(token)" size="small">{{ statusText(token) }}</el-tag>
          </div>

          <div class="prefix" :title="$t('aiTokenPrefix')">{{ token.prefix }}…</div>

          <div class="row">
            <span class="label">{{ $t('aiTokenMailboxes') }}</span>
            <div class="chips">
              <el-tag v-for="mailbox in token.mailboxes" :key="mailbox.accountId" size="small" effect="plain">
                {{ mailbox.address }}
              </el-tag>
            </div>
          </div>

          <div class="row">
            <span class="label">{{ $t('aiTokenPermissions') }}</span>
            <div class="chips">
              <el-tag
                  v-for="permission in token.permissions"
                  :key="permission"
                  size="small"
                  :type="permission === 'mail:send' ? 'warning' : 'info'"
              >
                {{ permissionLabel(permission) }}
              </el-tag>
            </div>
          </div>

          <div class="meta">
            <span>{{ $t('aiTokenCreatedAt') }}: {{ formatTime(token.createTime) }}</span>
            <span>{{ $t('aiTokenExpires') }}: {{ token.expiresAt ? formatTime(token.expiresAt) : $t('aiTokenNever') }}</span>
            <span>{{ $t('aiTokenLastUsed') }}: {{ token.lastUsedAt ? formatTime(token.lastUsedAt) : $t('aiTokenNeverUsed') }}</span>
            <span>{{ $t('aiTokenRateLimit') }}: {{ token.rateLimitPerMinute }} {{ $t('aiTokenRateUnit') }}</span>
          </div>

          <div class="card-actions">
            <el-button link type="primary" size="small" @click="openAudit(token)">
              {{ $t('aiTokenAudit') }}
            </el-button>
            <el-button link type="primary" size="small" :disabled="token.revoked" @click="openEditMailboxes(token)">
              {{ $t('aiTokenEditMailboxes') }}
            </el-button>
            <el-button link type="danger" size="small" :disabled="token.revoked" @click="revoke(token)">
              {{ $t('aiTokenRevoke') }}
            </el-button>
            <el-button link type="danger" size="small" @click="removeToken(token)">
              {{ $t('aiTokenDelete') }}
            </el-button>
          </div>
        </div>
      </div>

      <div class="empty" v-else-if="!listLoading">
        <el-empty :description="$t('aiTokenEmpty')"/>
      </div>
    </el-scrollbar>

    <el-dialog v-model="createVisible" :title="$t('aiTokenCreate')" width="520px" destroy-on-close>
      <el-form label-position="top">
        <el-form-item :label="$t('aiTokenName')" required>
          <el-input v-model="form.name" maxlength="80" :placeholder="$t('aiTokenNamePlaceholder')"/>
        </el-form-item>

        <el-form-item :label="$t('aiTokenMailboxes')" required>
          <el-select
              v-model="form.mailboxes"
              multiple
              filterable
              remote
              reserve-keyword
              :remote-method="searchMailboxes"
              :loading="mailboxLoading"
              :placeholder="$t('aiTokenMailboxPlaceholder')"
              style="width: 100%"
          >
            <el-option
                v-for="mailbox in mailboxOptions"
                :key="mailbox.accountId"
                :label="mailbox.email"
                :value="mailbox.email"
            />
          </el-select>
          <div class="hint">{{ $t('aiTokenMailboxHint') }}</div>
        </el-form-item>

        <el-form-item :label="$t('aiTokenPermissions')">
          <el-checkbox-group v-model="form.permissions">
            <el-checkbox value="mail:read">{{ $t('aiPermRead') }}</el-checkbox>
            <el-checkbox value="draft:write">{{ $t('aiPermDraft') }}</el-checkbox>
            <el-checkbox value="mail:send">{{ $t('aiPermSend') }}</el-checkbox>
          </el-checkbox-group>
          <div class="hint">{{ $t('aiTokenPermissionHint') }}</div>
        </el-form-item>

        <el-form-item :label="$t('aiTokenExpires')">
          <el-date-picker
              v-model="form.expiresAt"
              type="datetime"
              :placeholder="$t('aiTokenNever')"
              style="width: 100%"
          />
        </el-form-item>

        <el-form-item :label="$t('aiTokenRateLimit')">
          <el-input-number v-model="form.rateLimitPerMinute" :min="1" :max="6000"/>
          <span class="unit">{{ $t('aiTokenRateUnit') }}</span>
        </el-form-item>
      </el-form>

      <template #footer>
        <el-button @click="createVisible = false">{{ $t('cancel') }}</el-button>
        <el-button type="primary" :loading="creating" @click="submitCreate">{{ $t('confirm') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog
        v-model="secretVisible"
        :title="$t('aiTokenCreated')"
        width="560px"
        :close-on-click-modal="false"
        @closed="clearSecret"
    >
      <el-alert type="warning" :closable="false" :title="$t('aiTokenSecretWarning')"/>
      <div class="secret-box">
        <code>{{ secret }}</code>
        <el-button type="primary" size="small" @click="copySecret">{{ $t('copy') }}</el-button>
      </div>
      <div class="hint">{{ $t('aiTokenSecretHint') }}</div>
      <template #footer>
        <el-button @click="openMcpGuide">{{ $t('aiMcpGuideOpen') }}</el-button>
        <el-button type="primary" @click="secretVisible = false">{{ $t('finish') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog
        v-model="editMailboxesVisible"
        :title="$t('aiTokenEditMailboxesTitle')"
        width="520px"
        destroy-on-close
        @closed="clearEditMailboxes"
    >
      <el-form label-position="top">
        <el-form-item :label="$t('aiTokenMailboxes')" required>
          <el-select
              v-model="editMailboxForm.mailboxes"
              multiple
              filterable
              remote
              reserve-keyword
              :remote-method="searchEditMailboxes"
              :loading="editMailboxLoading"
              :placeholder="$t('aiTokenMailboxPlaceholder')"
              style="width: 100%"
          >
            <el-option
                v-for="mailbox in editMailboxOptions"
                :key="mailbox.accountId"
                :label="mailbox.email"
                :value="mailbox.email"
            />
          </el-select>
          <div class="hint">{{ $t('aiTokenMailboxHint') }}</div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="editMailboxesVisible = false">{{ $t('cancel') }}</el-button>
        <el-button type="primary" :loading="editMailboxSaving" @click="submitEditMailboxes">{{ $t('confirm') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="mcpGuideVisible" :title="$t('aiMcpGuideTitle')" width="720px">
      <div>{{ $t('aiMcpChoose') }}</div>
      <el-radio-group v-model="mcpClient" class="mcp-client">
        <el-radio-button value="ChatGPT">ChatGPT</el-radio-button>
        <el-radio-button value="WorkBuddy">WorkBuddy</el-radio-button>
        <el-radio-button value="豆包">{{ $t('aiMcpDoubao') }}</el-radio-button>
        <el-radio-button value="Grokbot">Grokbot</el-radio-button>
      </el-radio-group>
      <ol class="mcp-steps">
        <li>{{ $t('aiMcpStepToken') }}</li>
        <li>{{ $t('aiMcpStepCopy') }}</li>
        <li>{{ $t('aiMcpStepSend', {client: mcpClient}) }}</li>
      </ol>
      <el-alert :title="$t('aiMcpNotice')" type="info" :closable="false" show-icon />
      <p class="hint">{{ $t('aiMcpPreview') }}</p>
      <el-input type="textarea" :rows="7" :model-value="mcpPrompt" readonly :aria-label="$t('aiMcpPreview')" />
      <template #footer>
        <el-button @click="mcpGuideVisible = false">{{ $t('cancel') }}</el-button>
        <el-button type="primary" @click="copyMcpPrompt">{{ $t('aiMcpCopyPrompt') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="auditVisible" :title="$t('aiTokenAudit')" width="880px">
      <el-table :data="auditRows" size="small" max-height="400">
        <el-table-column prop="createTime" :label="$t('date')" width="170">
          <template #default="{ row }">{{ formatTime(row.createTime) }}</template>
        </el-table-column>
        <el-table-column prop="action" :label="$t('aiTokenAction')" width="150">
          <template #default="{ row }">{{ actionLabel(row.action) }}</template>
        </el-table-column>
        <el-table-column prop="channel" :label="$t('aiTokenChannel')" width="90">
          <template #default="{ row }">{{ row.channel || 'rest' }}</template>
        </el-table-column>
        <el-table-column prop="mailbox" :label="$t('aiTokenMailboxes')" show-overflow-tooltip/>
        <el-table-column prop="emailId" :label="$t('aiTokenEmailId')" width="90"/>
        <el-table-column prop="result" :label="$t('aiTokenResult')" width="100">
          <template #default="{ row }">
            <el-tag :type="resultType(row.result)" size="small">{{ row.result }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="errorCode" :label="$t('aiTokenErrorCode')" width="180" show-overflow-tooltip/>
      </el-table>
      <div class="audit-footer">
        <el-button v-if="auditCursor" size="small" :loading="auditLoading" @click="loadAudit(true)">
          {{ $t('loadMore') }}
        </el-button>
      </div>
    </el-dialog>
  </div>
</template>

<script setup>
import {computed, defineOptions, onBeforeUnmount, onDeactivated, reactive, ref} from 'vue'
import {Icon} from '@iconify/vue'
import loading from '@/components/loading/index.vue'
import {useI18n} from 'vue-i18n'
import {useSettingStore} from '@/store/setting.js'
import {tzDayjs} from '@/utils/day.js'
import {
  aiAccessCreateToken,
  aiAccessDeleteToken,
  aiAccessMailboxes,
  aiAccessRevokeToken,
  aiAccessTokenAudit,
  aiAccessTokens,
  aiAccessUpdateTokenMailboxes
} from '@/request/ai-access.js'

defineOptions({
  name: 'ai-access'
})

const {t} = useI18n()
const settingStore = useSettingStore()

const tokens = reactive([])
const listLoading = ref(true)
const createVisible = ref(false)
const creating = ref(false)
const mailboxLoading = ref(false)
const mailboxOptions = reactive([])
const secretVisible = ref(false)
const secret = ref('')
const editMailboxesVisible = ref(false)
const editMailboxSaving = ref(false)
const editMailboxLoading = ref(false)
const editMailboxOptions = reactive([])
const editMailboxForm = reactive({
  tokenId: null,
  mailboxes: []
})
const mcpGuideVisible = ref(false)
const mcpClient = ref('ChatGPT')
const auditVisible = ref(false)
const auditLoading = ref(false)
const auditToken = ref(null)
const auditRows = reactive([])
const auditCursor = ref(null)

const form = reactive({
  name: '',
  mailboxes: [],
  permissions: ['mail:read', 'draft:write'],
  expiresAt: null,
  rateLimitPerMinute: 60
})

let mailboxSearchTimer = null
let editMailboxSearchTimer = null

loadTokens()

onBeforeUnmount(() => {
  clearTimeout(mailboxSearchTimer)
  clearTimeout(editMailboxSearchTimer)
  secret.value = ''
})

// 离开页面即丢弃一次性明文，避免 keep-alive 把一个已展示过的密钥长期留在内存。
onDeactivated(() => {
  secretVisible.value = false
  secret.value = ''
  editMailboxesVisible.value = false
})

function showError(error) {
  const message = error?.response?.data?.message || error?.message || t('aiTokenRequestFailed')
  ElMessage({
    message,
    type: 'error',
    plain: true,
    grouping: true
  })
}

async function loadTokens() {
  listLoading.value = true
  try {
    const list = await aiAccessTokens()
    tokens.splice(0, tokens.length, ...(list || []))
  } catch (error) {
    showError(error)
  } finally {
    listLoading.value = false
  }
}

async function loadMailboxes(query = '') {
  mailboxLoading.value = true
  try {
    const list = await aiAccessMailboxes(query || undefined)
    mailboxOptions.splice(0, mailboxOptions.length, ...(list || []))
  } catch (error) {
    showError(error)
  } finally {
    mailboxLoading.value = false
  }
}

function searchMailboxes(query) {
  clearTimeout(mailboxSearchTimer)
  mailboxSearchTimer = setTimeout(() => loadMailboxes(query), 250)
}

async function openCreate() {
  form.name = ''
  form.mailboxes = []
  form.permissions = ['mail:read', 'draft:write']
  form.expiresAt = null
  form.rateLimitPerMinute = 60
  createVisible.value = true
  await loadMailboxes()
}

async function submitCreate() {
  if (!form.name.trim()) {
    ElMessage({message: t('aiTokenNameRequired'), type: 'error', plain: true})
    return
  }
  if (form.mailboxes.length === 0) {
    ElMessage({message: t('aiTokenMailboxRequired'), type: 'error', plain: true})
    return
  }
  if (form.permissions.length === 0) {
    ElMessage({message: t('aiTokenPermissionRequired'), type: 'error', plain: true})
    return
  }

  creating.value = true
  try {
    const created = await aiAccessCreateToken({
      name: form.name.trim(),
      mailboxes: form.mailboxes,
      permissions: form.permissions,
      expiresAt: form.expiresAt ? form.expiresAt.toISOString() : undefined,
      rateLimitPerMinute: form.rateLimitPerMinute
    })
    createVisible.value = false
    secret.value = created.token
    secretVisible.value = true
    await loadTokens()
  } catch (error) {
    showError(error)
  } finally {
    creating.value = false
  }
}

function clearSecret() {
  secret.value = ''
}

async function loadEditMailboxes(query = '') {
  editMailboxLoading.value = true
  try {
    const list = await aiAccessMailboxes(query || undefined)
    const byEmail = new Map()
    for (const mailbox of list || []) byEmail.set(mailbox.email, mailbox)
    for (const address of editMailboxForm.mailboxes) {
      if (!byEmail.has(address)) {
        byEmail.set(address, {accountId: `selected:${address}`, email: address})
      }
    }
    editMailboxOptions.splice(0, editMailboxOptions.length, ...byEmail.values())
  } catch (error) {
    showError(error)
  } finally {
    editMailboxLoading.value = false
  }
}

function searchEditMailboxes(query) {
  clearTimeout(editMailboxSearchTimer)
  editMailboxSearchTimer = setTimeout(() => loadEditMailboxes(query), 250)
}

function openEditMailboxes(token) {
  if (token.revoked) return
  editMailboxForm.tokenId = token.id
  editMailboxForm.mailboxes = token.mailboxes.map(mailbox => mailbox.address)
  editMailboxOptions.splice(0, editMailboxOptions.length,
    ...token.mailboxes.map(mailbox => ({accountId: mailbox.accountId, email: mailbox.address})))
  editMailboxesVisible.value = true
  loadEditMailboxes()
}

function clearEditMailboxes() {
  editMailboxForm.tokenId = null
  editMailboxForm.mailboxes = []
  editMailboxOptions.splice(0, editMailboxOptions.length)
}

async function submitEditMailboxes() {
  if (!editMailboxForm.tokenId) return
  if (editMailboxForm.mailboxes.length === 0) {
    ElMessage({message: t('aiTokenMailboxRequired'), type: 'error', plain: true})
    return
  }
  editMailboxSaving.value = true
  try {
    await aiAccessUpdateTokenMailboxes(editMailboxForm.tokenId, editMailboxForm.mailboxes)
    editMailboxesVisible.value = false
    await loadTokens()
    ElMessage({message: t('aiTokenMailboxesUpdated'), type: 'success', plain: true})
  } catch (error) {
    showError(error)
  } finally {
    editMailboxSaving.value = false
  }
}

function removeToken(token) {
  ElMessageBox.confirm(
      t('aiTokenDeleteConfirm', {name: token.name}),
      t('aiTokenDelete'),
      {
        confirmButtonText: t('confirm'),
        cancelButtonText: t('cancel'),
        type: 'warning'
      }
  ).then(async () => {
    try {
      await aiAccessDeleteToken(token.id)
      await loadTokens()
      ElMessage({message: t('aiTokenDeleted'), type: 'success', plain: true})
    } catch (error) {
      showError(error)
    }
  }).catch(() => {})
}

async function copyText(text, successMessage) {
  try {
    await navigator.clipboard.writeText(text)
    ElMessage({message: successMessage, type: 'success', plain: true})
  } catch {
    ElMessage({message: t('copyManual'), type: 'error', plain: true})
  }
}

function copySecret() {
  return copyText(secret.value, t('aiTokenCopied'))
}

const mcpEndpoint = computed(() => new URL('/api/external/ai/mcp', window.location.origin).href)

const mcpPrompt = computed(() => [
  t('aiMcpPromptIntro', {client: mcpClient.value}),
  `${t('aiMcpPromptAddress')} ${mcpEndpoint.value}`,
  t('aiMcpPromptAuth'),
  t('aiMcpPromptCheck'),
  t('aiMcpPromptVerify')
].join('\n\n'))

function openMcpGuide() {
  mcpGuideVisible.value = true
}

function copyMcpPrompt() {
  return copyText(mcpPrompt.value, t('aiMcpPromptCopied'))
}

function revoke(token) {
  ElMessageBox.confirm(
      t('aiTokenRevokeConfirm', {name: token.name}),
      t('aiTokenRevoke'),
      {
        confirmButtonText: t('confirm'),
        cancelButtonText: t('cancel'),
        type: 'warning'
      }
  ).then(async () => {
    try {
      await aiAccessRevokeToken(token.id)
      await loadTokens()
      ElMessage({message: t('aiTokenRevoked'), type: 'success', plain: true})
    } catch (error) {
      showError(error)
    }
  }).catch(() => {})
}

async function openAudit(token) {
  auditToken.value = token
  auditRows.splice(0, auditRows.length)
  auditCursor.value = null
  auditVisible.value = true
  await loadAudit(false)
}

async function loadAudit(append) {
  if (!auditToken.value) return
  auditLoading.value = true
  try {
    const data = await aiAccessTokenAudit(auditToken.value.id, {
      limit: 50,
      cursor: append ? auditCursor.value : undefined
    })
    const rows = data?.items || []
    if (append) {
      auditRows.push(...rows)
    } else {
      auditRows.splice(0, auditRows.length, ...rows)
    }
    auditCursor.value = data?.nextCursor || null
  } catch (error) {
    showError(error)
  } finally {
    auditLoading.value = false
  }
}

function statusType(token) {
  if (token.revoked) return 'danger'
  if (token.expired) return 'warning'
  return 'success'
}

function statusText(token) {
  if (token.revoked) return t('aiTokenStatusRevoked')
  if (token.expired) return t('aiTokenStatusExpired')
  return t('aiTokenStatusActive')
}

function permissionLabel(permission) {
  const labels = {
    'mail:read': t('aiPermRead'),
    'draft:write': t('aiPermDraft'),
    'mail:send': t('aiPermSend')
  }
  return labels[permission] || permission
}

function actionLabel(action) {
  const labels = {
    identity: t('aiActionIdentity'),
    'mcp.request': t('aiActionMcpRequest'),
    'mailboxes.list': t('aiActionMailboxesList'),
    'messages.list': t('aiActionMessagesList'),
    'messages.read': t('aiActionMessagesRead'),
    'attachments.download': t('aiActionAttachmentDownload'),
    'drafts.create': t('aiActionDraftsCreate'),
    'drafts.read': t('aiActionDraftsRead'),
    'drafts.update': t('aiActionDraftsUpdate'),
    'drafts.send': t('aiActionDraftsSend')
  }
  return labels[action] || action
}

function resultType(result) {
  if (result === 'OK') return 'success'
  if (result === 'DENIED') return 'warning'
  return 'danger'
}

function formatTime(value) {
  if (!value) return ''
  return tzDayjs(value).format(settingStore.lang === 'en' ? 'MMM D, YYYY HH:mm' : 'YYYY年M月D日 HH:mm')
}
</script>

<style scoped lang="scss">
.ai-access {
  height: 100%;
  overflow: hidden;
}

.scrollbar {
  height: calc(100% - 48px);
  position: relative;
  background: var(--extra-light-fill);
}

.header-actions {
  padding: 9px 15px;
  display: flex;
  gap: 15px;
  align-items: center;
  box-shadow: inset 0 -1px 0 0 rgba(100, 121, 143, 0.12);

  .spacer {
    flex: 1;
  }

  .icon {
    cursor: pointer;
  }
}

.token-grid {
  padding: 15px 15px 25px 15px;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
  gap: 15px;
  @media (max-width: 420px) {
    grid-template-columns: 1fr;
  }
}

.token-card {
  background: var(--el-bg-color);
  border-radius: 8px;
  border: 1px solid var(--el-border-color);
  padding: 15px;
  display: flex;
  flex-direction: column;
  gap: 10px;

  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;

    .name {
      font-weight: bold;
      font-size: 16px;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
  }

  .prefix {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    word-break: break-all;
  }

  .row {
    display: flex;
    gap: 8px;
    align-items: flex-start;

    .label {
      flex-shrink: 0;
      color: var(--el-text-color-secondary);
      font-size: 13px;
      line-height: 24px;
    }

    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
    }
  }

  .meta {
    display: flex;
    flex-direction: column;
    gap: 3px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .card-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    border-top: 1px solid var(--el-border-color-lighter);
    padding-top: 8px;
  }
}

.empty {
  display: flex;
  justify-content: center;
  align-items: center;
  height: 100%;
}

.hint {
  margin-top: 6px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.5;
}

.unit {
  margin-left: 8px;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}

.mcp-client {
  display: flex;
  flex-wrap: wrap;
  margin-top: 14px;
}

.mcp-steps {
  margin: 16px 0;
  padding-left: 20px;
  color: var(--el-text-color-regular);
  line-height: 1.8;
}

.secret-box {
  margin-top: 15px;
  padding: 12px;
  border-radius: 6px;
  background: var(--el-fill-color-light);
  border: 1px solid var(--el-border-color);
  display: flex;
  align-items: center;
  gap: 12px;

  code {
    flex: 1;
    min-width: 0;
    word-break: break-all;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 13px;
  }
}

.audit-footer {
  display: flex;
  justify-content: center;
  margin-top: 12px;
}

.loading {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  display: flex;
  justify-content: center;
  align-items: center;
  background: var(--loadding-background);
  z-index: 2;
}

.loading-show {
  transition: all 200ms ease 200ms;
  opacity: 1;
}

.loading-hide {
  pointer-events: none;
  transition: var(--loading-hide-transition);
  opacity: 0;
}

:deep(.el-dialog) {
  @media (max-width: 820px) {
    width: calc(100% - 40px) !important;
    margin-right: 20px !important;
    margin-left: 20px !important;
  }
}
</style>
