<template>
  <el-dialog
    :model-value="modelValue"
    class="mail-client-setup-dialog"
    width="min(560px, calc(100vw - 32px))"
    destroy-on-close
    :close-on-click-modal="false"
    :before-close="handleBeforeClose"
    @update:model-value="handleDialogModelUpdate"
    @closed="handleClosed"
  >
    <template #header>
      <div class="dialog-heading">
        <span class="dialog-heading__eyebrow">MAIL CLIENT</span>
        <h2>{{ t('mailClientSettings') }}</h2>
        <p>{{ t('mailClientDescription') }}</p>
      </div>
    </template>

    <div class="setup-panel">
      <section class="identity-card" :aria-label="t('mailboxAddress')">
        <span class="identity-card__label">
          {{ t('mailboxAddress') }}
          <el-tag v-if="normalizedSetup.status" size="small" effect="plain">
            {{ statusLabel(normalizedSetup.status) }}
          </el-tag>
        </span>
        <strong>{{ normalizedSetup.email || '—' }}</strong>
      </section>

      <div class="server-grid">
        <section class="server-card">
          <div class="server-card__heading">
            <span class="protocol-badge">IMAP</span>
            <span>{{ t('incomingServer') }}</span>
          </div>
          <dl>
            <div>
              <dt>{{ t('server') }}</dt>
              <dd>{{ normalizedSetup.imap.host || '—' }}</dd>
            </div>
            <div>
              <dt>{{ t('port') }}</dt>
              <dd>{{ normalizedSetup.imap.port }}</dd>
            </div>
            <div>
              <dt>{{ t('encryption') }}</dt>
              <dd>{{ normalizedSetup.imap.security }}</dd>
            </div>
          </dl>
          <el-button text type="primary" @click="copyValue(normalizedSetup.imap.host, `IMAP ${t('server')}`)">
            {{ t('copyServer') }}
          </el-button>
        </section>

        <section class="server-card">
          <div class="server-card__heading">
            <span class="protocol-badge protocol-badge--outbound">SMTP</span>
            <span>{{ t('outgoingServer') }}</span>
          </div>
          <dl>
            <div>
              <dt>{{ t('server') }}</dt>
              <dd>{{ normalizedSetup.smtp.host || '—' }}</dd>
            </div>
            <div>
              <dt>{{ t('port') }}</dt>
              <dd>{{ normalizedSetup.smtp.port }}</dd>
            </div>
            <div>
              <dt>{{ t('encryption') }}</dt>
              <dd>{{ normalizedSetup.smtp.security }}</dd>
            </div>
          </dl>
          <el-button text type="primary" @click="copyValue(normalizedSetup.smtp.host, `SMTP ${t('server')}`)">
            {{ t('copyServer') }}
          </el-button>
        </section>
      </div>

      <section v-if="localPassword" class="credential-card">
        <div class="credential-card__notice">
          <strong>{{ t('shownOnce') }}</strong>
          <span>{{ t('savePasswordNotice') }}</span>
        </div>

        <div class="credential-field">
          <div>
            <span>{{ t('username') }}</span>
            <code>{{ normalizedSetup.email || '—' }}</code>
          </div>
          <el-button size="small" @click="copyValue(normalizedSetup.email, t('username'))">{{ t('copy') }}</el-button>
        </div>

        <div class="credential-field credential-field--password">
          <div>
            <span>{{ t('dedicatedPassword') }}</span>
            <code>{{ localPassword }}</code>
          </div>
          <el-button size="small" type="primary" @click="copyValue(localPassword, t('dedicatedPassword'))">
            {{ t('copyPassword') }}
          </el-button>
        </div>

        <el-checkbox v-model="passwordSaved" class="saved-check">
          {{ t('savedPasswordConfirm') }}
        </el-checkbox>
      </section>

      <p v-else class="password-hint">
        {{ t('passwordNotShown') }}
      </p>

	  <el-button v-if="normalizedSetup.canRotate" type="primary" plain :loading="rotating"
		:disabled="Boolean(localPassword) && !passwordSaved" @click="emit('rotate')">
		{{ localPassword ? t('regenerateDedicatedPassword') : t('generateDedicatedPassword') }}
	  </el-button>

      <el-link
        v-if="normalizedSetup.accountManagerUrl"
        :href="normalizedSetup.accountManagerUrl"
        target="_blank"
        rel="noopener noreferrer"
        type="primary"
      >
        {{ t('advancedAppPasswords') }}
      </el-link>
    </div>

    <template #footer>
      <div class="dialog-footer">
        <span v-if="localPassword && !passwordSaved" class="dialog-footer__hint">
          {{ t('saveBeforeClose') }}
        </span>
        <el-button type="primary" :disabled="Boolean(localPassword) && !passwordSaved" @click="requestClose">
          {{ t('finish') }}
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script setup>
import { computed, onUnmounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const props = defineProps({
  modelValue: {
    type: Boolean,
    default: false
  },
  setup: {
    type: Object,
    default: () => ({})
  },
  rotating: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['update:modelValue', 'close', 'clear-sensitive', 'rotate'])

const localPassword = ref('')
const passwordSaved = ref(false)

const normalizedSetup = computed(() => ({
  email: props.setup?.email || '',
  status: props.setup?.status || '',
  canRotate: Boolean(props.setup?.canRotate),
  accountManagerUrl: props.setup?.accountManagerUrl || '',
  imap: {
    host: props.setup?.imap?.host || '',
    port: props.setup?.imap?.port || 993,
    security: props.setup?.imap?.security || 'SSL/TLS'
  },
  smtp: {
    host: props.setup?.smtp?.host || '',
    port: props.setup?.smtp?.port || 465,
    security: props.setup?.smtp?.security || 'SSL/TLS'
  }
}))

watch(
  () => [props.modelValue, props.setup?.password],
  ([visible, password]) => {
    if (visible) {
      localPassword.value = typeof password === 'string' ? password : ''
      passwordSaved.value = false
    } else {
      clearSensitiveState()
    }
  },
  { immediate: true }
)

function clearSensitiveState() {
  localPassword.value = ''
  passwordSaved.value = false
}

function statusLabel(status) {
  const key = ({
    AVAILABLE: 'mailStatusAvailable',
    CONFIGURING: 'mailStatusConfiguring',
    RETRYING: 'mailStatusRetrying',
    FAILED: 'mailStatusFailed',
    DISABLED: 'mailStatusDisabled'
  })[status]
  return key ? t(key) : status
}

function canClose() {
  if (!localPassword.value || passwordSaved.value) return true

  ElMessage.warning(t('confirmPasswordSaved'))
  return false
}

function handleBeforeClose(done) {
  if (!canClose()) return
  done()
}

function requestClose() {
  if (!canClose()) return
  emit('update:modelValue', false)
}

function handleDialogModelUpdate(visible) {
  if (visible || canClose()) {
    emit('update:modelValue', visible)
  }
}

function handleClosed() {
  clearSensitiveState()
  emit('clear-sensitive')
  emit('close')
}

async function copyValue(value, label) {
  if (!value) {
    ElMessage.warning(t('copyUnavailable', { label }))
    return
  }

  try {
    await navigator.clipboard.writeText(String(value))
    ElMessage.success(t('copied', { label }))
  } catch {
    ElMessage.error(t('copyManual'))
  }
}

onUnmounted(() => {
  clearSensitiveState()
  emit('clear-sensitive')
})
</script>

<style scoped>
.setup-panel {
  --ink: #18233a;
  --muted: #6f7a8f;
  --line: #dce4ee;
  --paper: #f6f8fb;
  --accent: #176b87;
  color: var(--ink);
}

.dialog-heading__eyebrow {
  color: #718096;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.16em;
}

.dialog-heading h2 {
  margin: 5px 0 4px;
  font-family: Georgia, 'Songti SC', serif;
  font-size: 25px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.dialog-heading p {
  margin: 0;
  color: var(--muted);
  font-size: 13px;
}

.identity-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 14px;
  padding: 14px 16px;
  border: 1px solid #cbd9e6;
  border-radius: 10px;
  background: linear-gradient(135deg, #edf7fa 0%, #f8fbfc 100%);
}

.identity-card__label {
  color: var(--muted);
  font-size: 12px;
}

.identity-card strong {
  overflow-wrap: anywhere;
  font-size: 15px;
}

.server-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.server-card {
  padding: 15px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: #fff;
}

.server-card__heading {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 13px;
  font-size: 13px;
  font-weight: 700;
}

.protocol-badge {
  padding: 3px 7px;
  border-radius: 4px;
  background: #dceff4;
  color: #155e75;
  font-size: 10px;
  letter-spacing: 0.08em;
}

.protocol-badge--outbound {
  background: #e8edf8;
  color: #405a9a;
}

.server-card dl {
  margin: 0 0 7px;
}

.server-card dl div {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  padding: 5px 0;
  border-bottom: 1px dashed #e7ebf0;
}

.server-card dt {
  color: var(--muted);
  font-size: 12px;
}

.server-card dd {
  overflow-wrap: anywhere;
  margin: 0;
  text-align: right;
  font-size: 12px;
  font-weight: 600;
}

.credential-card {
  margin-top: 14px;
  overflow: hidden;
  border: 1px solid #efc774;
  border-radius: 10px;
  background: #fffaf0;
}

.credential-card__notice {
  display: flex;
  align-items: baseline;
  gap: 9px;
  padding: 11px 14px;
  border-bottom: 1px solid #f0d89e;
  color: #7a5010;
}

.credential-card__notice strong {
  flex: none;
  font-size: 12px;
}

.credential-card__notice span {
  font-size: 12px;
  line-height: 1.5;
}

.credential-field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin: 12px 14px;
  padding: 10px 12px;
  border: 1px solid #e6d7b7;
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.72);
}

.credential-field > div {
  min-width: 0;
}

.credential-field span {
  display: block;
  margin-bottom: 4px;
  color: var(--muted);
  font-size: 11px;
}

.credential-field code {
  display: block;
  overflow-wrap: anywhere;
  color: var(--ink);
  font-family: 'SFMono-Regular', Consolas, monospace;
  font-size: 13px;
}

.credential-field--password code {
  letter-spacing: 0.04em;
}

.saved-check {
  margin: 0 14px 13px;
  white-space: normal;
}

.password-hint {
  margin: 14px 0 0;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--paper);
  color: var(--muted);
  font-size: 12px;
  line-height: 1.6;
}

.dialog-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 14px;
}

.dialog-footer__hint {
  color: #9b681d;
  font-size: 12px;
}

:deep(.el-dialog__header) {
  margin-right: 28px;
  padding-bottom: 14px;
}

:deep(.el-dialog__body) {
  padding-top: 4px;
}

@media (max-width: 560px) {
  .server-grid {
    grid-template-columns: 1fr;
  }

  .credential-card__notice,
  .dialog-footer {
    align-items: flex-start;
    flex-direction: column;
  }

  .dialog-footer .el-button {
    width: 100%;
  }
}
</style>
