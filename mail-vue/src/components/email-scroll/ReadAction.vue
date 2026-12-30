<!--
[INPUT]: 已读范围快照、请求回调与 Element Plus 确认框。
[OUTPUT]: 用户确认且请求成功后发出 read 事件。
[POS]: 邮件列表工具栏的批量已读按钮。
[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
-->
<template>
  <el-button text type="primary" size="small" :disabled="disabled || !scope.ids.length"
             :loading="pending" @click="confirmRead">
    <Icon v-if="!pending" icon="fluent:mail-read-20-regular" width="18" height="18"/>
    {{ $t(scope.selected ? 'readSelected' : 'readPage') }}
  </el-button>
</template>

<script setup>
import { ref, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Icon } from '@iconify/vue'

const props = defineProps({ scope: Object, submit: Function, disabled: Boolean })
const emit = defineEmits(['read'])
const { t } = useI18n()
const pending = ref(false)
let active = true
onBeforeUnmount(() => { active = false })

async function confirmRead() {
  const { selected, ids, from, to } = props.scope
  if (!ids.length || pending.value || props.disabled) return
  pending.value = true
  try {
    const message = t(selected ? 'confirmReadSelected' : 'confirmReadPage', { count: ids.length, from, to })
    const confirmed = await ElMessageBox.confirm(message, t('markAsRead'), {
      confirmButtonText: t('markAsRead'), cancelButtonText: t('cancel'), type: 'warning'
    }).then(() => true, () => false)
    if (!confirmed || !active) return
    await props.submit(ids)
    emit('read', ids)
    ElMessage.success(t('readCompleted', { count: ids.length }))
  } catch {
    // 统一请求层展示失败原因，保留勾选与未读状态供重试。
  } finally {
    pending.value = false
  }
}
</script>
