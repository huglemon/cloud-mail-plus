<!--
[INPUT]: 依赖账号请求、登录用户、邮箱与邮件状态。
[OUTPUT]: 提供邮箱搜索、排序、分页、置顶、切换与设置入口。
[POS]: 主布局的邮箱栏，按邮箱 ID 同步当前选择。
[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
-->
<template>
  <div class="account-box">
    <div class="head-opt">
      <Icon v-perm="'account:add'" class="icon add" icon="ion:add-outline" width="23" height="23" @click="add"/>
      <Icon class="icon refresh" icon="ion:reload" width="18" height="18" @click="refresh"/>
      <el-select v-model="order" class="account-order" size="small" :aria-label="$t('accountOrder')" @change="saveOrder">
        <el-option v-for="(label, value) in orderLabels" :key="value" :value="value" :label="$t(label)"/>
      </el-select>
    </div>
    <div class="account-search">
      <el-input v-model="keyword" clearable :placeholder="$t('accountSearchPlaceholder')"
                :aria-label="$t('accountSearchPlaceholder')" @input="search" @keyup.enter="refresh">
        <template #prefix><Icon icon="ion:search-outline" width="16"/></template>
      </el-input>
    </div>
    <el-scrollbar class="scrollbar" ref="scrollbarRef">
      <div v-infinite-scroll="getAccountList" :infinite-scroll-distance="600" :infinite-scroll-immediate="false">
        <el-card shadow="hover" class="item" :class="itemBg(item.accountId)" v-for="item in accounts" :key="item.accountId"
                 @click="changeAccount(item)">
          <div class="account" :title="item.email">
            <Icon v-if="isPinned(item)" icon="fluent:pin-16-filled" class="pin" width="16" :aria-label="$t('pin')" role="img"/>
            {{ item.email }}
          </div>
          <div class="opt">
            <el-tooltip :content="scopeHint(item)" placement="top" :show-after="250">
              <button type="button" class="send-email" :aria-label="scopeHint(item)" @click.stop="setAllReceive(item)">
                <Icon v-if="!item.allReceive" icon="eva:email-fill" width="22" height="22" color="#fccb1a"/>
                <Icon v-else icon="flat-color-icons:folder" width="22" height="22" color="#23c4f1"/>
              </button>
            </el-tooltip>
            <div class="settings" @click.stop>
              <Icon icon="fluent-color:clipboard-24" width="22" height="22" @click.stop="copyAccount(item.email)"/>
              <Icon icon="fluent:settings-24-filled" width="21" height="21" color="#909399"
                    v-if="showNullSetting(item)"/>
              <el-dropdown v-else>
                <Icon icon="fluent:settings-24-filled" width="21" height="21" color="#909399"/>
                <template #dropdown>
                  <el-dropdown-menu>
                    <el-dropdown-item v-if="item.mailAccessStatus === 'AVAILABLE'" @click="openMailClient(item)">{{ $t('mailClientSettings') }}</el-dropdown-item>
                    <el-dropdown-item v-if="hasPerm('email:send')" @click="openSetName(item)">{{ $t('rename') }}</el-dropdown-item>
                    <el-dropdown-item v-if="canForward" @click="openForward(item)">{{ $t('mailForwarding') }}</el-dropdown-item>
                    <el-dropdown-item v-if="item.accountId !== userStore.user.account.accountId" @click="setAsTop(item)">
                      {{ $t(isPinned(item) ? 'unpin' : 'pin') }}
                    </el-dropdown-item>
                    <el-dropdown-item v-if="item.accountId !== userStore.user.account.accountId && hasPerm('account:delete')"
                                      @click="remove(item)">{{ $t('delete') }}
                    </el-dropdown-item>
                  </el-dropdown-menu>
                </template>
              </el-dropdown>
            </div>
          </div>
        </el-card>

        <!-- Initial Loading Skeleton -->
        <template v-if="loading && !accounts.length">
          <el-skeleton v-for="i in 6" :key="`loading-${i}`" animated>
            <template #template>
              <el-card class="item">
                <el-skeleton-item variant="p" style="width: 70%; height: 20px; margin-bottom: 25px"/>
                <div style="display: flex; justify-content: space-between">
                  <el-skeleton-item variant="text" style="width: 20px"/>
                  <el-skeleton-item variant="text" style="width: 20px"/>
                </div>
              </el-card>
            </template>
          </el-skeleton>
        </template>

        <!-- Follow Loading Skeleton -->
        <template v-if="accounts.length > 0 && loading">
          <el-skeleton animated>
            <template #template>
              <el-card class="item">
                <el-skeleton-item variant="p" style="width: 70%; height: 20px; margin-bottom: 20px"/>
                <div style="display: flex; justify-content: space-between">
                  <el-skeleton-item variant="text" style="width: 20px"/>
                  <el-skeleton-item variant="text" style="width: 20px"/>
                </div>
              </el-card>
            </template>
          </el-skeleton>
        </template>

        <div class="noLoading" v-if="loadFailed">
          <el-button text type="primary" @click="getAccountList">{{ $t('accountRetry') }}</el-button>
        </div>
        <div class="noLoading" v-if="noLoading && accounts.length > 0">
          <div>{{ $t('noMoreData') }}</div>
        </div>
        <div class="empty" v-if="noLoading && accounts.length === 0">
          <el-empty :description="$t('accountNoResults')"/>
        </div>
      </div>

    </el-scrollbar>
    <el-dialog v-model="showAdd" :title="$t('addAccount')">
      <div class="container">
        <el-input v-model="addForm.email" ref="addRef" type="text" :placeholder="$t('emailAccount')" autocomplete="off"/>
        <el-button class="btn" type="primary" @click="submit" :loading="addLoading"
        >{{ $t('add') }}
        </el-button>
      </div>
      <div
          class="add-email-turnstile"
          :class="verifyShow ? 'turnstile-show' : 'turnstile-hide'"
          :data-sitekey="settingStore.settings.siteKey"
          data-callback="onTurnstileSuccess"
          data-error-callback="onTurnstileError"
      >
        <span style="font-size: 12px;color: #F56C6C" v-if="botJsError">{{ $t('verifyModuleFailed') }}</span>
      </div>
    </el-dialog>
    <el-dialog v-model="setNameShow" :title="$t('changeUserName')">
      <div class="container">
        <el-input v-model="accountName" type="text" :placeholder="$t('username')" autocomplete="off">
        </el-input>
        <el-button class="btn" type="primary" @click="setName" :loading="setNameLoading"
        >{{ $t('save') }}
        </el-button>
      </div>
    </el-dialog>
    <el-dialog v-model="forwardShow" :title="$t('mailForwarding')" width="420px">
      <p class="forward-desc">{{ $t('mailForwardingDesc') }}</p>
      <el-input v-model="forwardForm.email" :placeholder="$t('forwardEmailPlaceholder')" autocomplete="off"/>
      <template #footer>
        <div class="dialog-footer">
          <el-switch v-model="forwardForm.enabled" :active-value="1" :inactive-value="0" :active-text="$t('enable')" :inactive-text="$t('disable')"/>
          <el-button type="primary" :loading="forwardLoading" @click="saveForward">{{ $t('save') }}</el-button>
        </div>
      </template>
    </el-dialog>
    <MailClientSetupDialog
        v-model="mailSetupShow"
        :setup="mailSetup"
        :rotating="mailPasswordLoading"
        @rotate="rotateClientPassword"
        @clear-sensitive="clearMailPassword"
    />
  </div>
</template>
<script setup>
import {Icon} from "@iconify/vue";
import {nextTick, onBeforeUnmount, reactive, ref, watch, computed} from "vue";
import {
  accountList,
  accountAdd,
  accountDelete,
  accountSetName,
  accountSetForward,
  accountSetAllReceive,
  accountSetAsTop,
  getMailAccess,
  rotateMailPassword
} from "@/request/account.js";
import MailClientSetupDialog from '@/components/MailClientSetupDialog.vue'
import {isEmail} from "@/utils/verify-utils.js";
import {useSettingStore} from "@/store/setting.js";
import {useAccountStore} from "@/store/account.js";
import {useEmailStore} from "@/store/email.js";
import {useUserStore} from "@/store/user.js";
import {hasPerm} from "@/perm/perm.js"
import {useI18n} from "vue-i18n";
import {AccountAllReceiveEnum} from "@/enums/account-enum.js";

const {t} = useI18n();
const userStore = useUserStore();
const accountStore = useAccountStore();
const settingStore = useSettingStore();
const canForward = computed(() => hasPerm('email:forward') && Number(userStore.user.role?.forwardCount) > 0);
const emailStore = useEmailStore();
const showAdd = ref(false)
const addLoading = ref(false);
const accounts = reactive([])
const noLoading = ref(false)
const loading = ref(false)
const loadFailed = ref(false)
const verifyShow = ref(false)
const setNameShow = ref(false)
const setNameLoading = ref(false)
const forwardShow = ref(false)
const forwardLoading = ref(false)
const forwardForm = reactive({ email: '', enabled: 0 })
const mailSetupShow = ref(false)
const mailPasswordLoading = ref(false)
const mailSetup = reactive({ email: '', password: '', status: '', canRotate: false, imap: {}, smtp: {} })
const accountName = ref(null)
const addRef = ref({})
const scrollbarRef = ref(null)
let account = null
let turnstileId = null
const botJsError = ref(false)
let verifyToken = ''
let verifyErrorCount = 0
let mailSetupRequestId = 0
let mailPasswordRequestId = 0
const addForm = reactive({
  email: ''
})
const pageSize = 30
const searchDelay = 300
const orderLabels = {
  default: 'accountOrderDefault',
  emailAsc: 'accountOrderEmailAsc',
  emailDesc: 'accountOrderEmailDesc',
  domain: 'accountOrderDomain',
  newest: 'accountOrderNewest'
}
const orderKey = `account-order:${userStore.user.userId}`
const order = ref('default')
const keyword = ref('')
let queryVersion = 0
let searchTimer

try {
  const saved = localStorage.getItem(orderKey)
  if (Object.hasOwn(orderLabels, saved)) order.value = saved
} catch {
  // 浏览器禁用本地存储时沿用默认排序。
}

if (hasPerm('account:query')) getAccountList()

onBeforeUnmount(() => {
  clearTimeout(searchTimer)
  queryVersion++
})

watch(() => accountStore.changeUserAccountName, name => {
  const primary = userStore.user.account
  primary.name = name
  const row = accounts.find(item => item.accountId === primary.accountId)
  if (row) row.name = name
  if (accountStore.currentAccountId === primary.accountId) accountStore.currentAccount.name = name
})

window.onTurnstileError = (e) => {
  if (verifyErrorCount >= 4) {
    return
  }
  verifyErrorCount++
  console.warn('人机验加载失败', e)
  setTimeout(() => {
    nextTick(() => {
      if (!turnstileId) {
        turnstileId = window.turnstile.render('.add-email-turnstile')
      } else {
        window.turnstile.reset(turnstileId);
      }
    })
  }, 1500)
};

window.onTurnstileSuccess = (token) => {
  verifyToken = token;
};

function setName() {

  let name = accountName.value

  if (name === account.name) {
    setNameShow.value = false
    return
  }

  if (!name) {
    ElMessage({
      message: t('emptyUserNameMsg'),
      type: 'error',
      plain: true,
    })
    return;
  }

  setNameLoading.value = true
  accountSetName(account.accountId, name).then(() => {
    account.name = name
    setNameShow.value = false

    if (account.accountId === userStore.user.account.accountId) {
      userStore.user.name = name
      userStore.user.account.name = name
    }

    ElMessage({
      message: t('saveSuccessMsg'),
      type: "success",
      plain: true
    })
  }).finally(() => {
    setNameLoading.value = false
  })
}

function openSetName(accountItem) {
  accountName.value = accountItem.name
  account = accountItem
  setNameShow.value = true
}

function openForward(accountItem) {
  account = accountItem
  forwardForm.email = accountItem.forwardEmail || ''
  forwardForm.enabled = accountItem.forwardEnabled || 0
  forwardShow.value = true
}

function saveForward() {
  forwardLoading.value = true
  accountSetForward(account.accountId, forwardForm.email, forwardForm.enabled).then(() => {
    account.forwardEmail = forwardForm.email.trim().toLowerCase()
    account.forwardEnabled = forwardForm.enabled
    forwardShow.value = false
    ElMessage({ message: t('setSuccess'), type: 'success', plain: true })
    userStore.refreshUserInfo()
  }).finally(() => {
    forwardLoading.value = false
  })
}

function scopeHint(item) {
  return t(item.allReceive ? 'allMailboxesHint' : 'singleMailboxHint')
}

function setAllReceive(account) {
  let allReceiveAccount = accounts.find(account => account.allReceive === AccountAllReceiveEnum.ENABLED);
  if (allReceiveAccount && allReceiveAccount.accountId !== account.accountId) allReceiveAccount.allReceive = AccountAllReceiveEnum.DISABLED;
  account.allReceive = account.allReceive === AccountAllReceiveEnum.DISABLED ? AccountAllReceiveEnum.ENABLED : AccountAllReceiveEnum.DISABLED;
  accountSetAllReceive(account.accountId).catch(() => {
    account.allReceive = account.allReceive === AccountAllReceiveEnum.DISABLED ? AccountAllReceiveEnum.ENABLED : AccountAllReceiveEnum.DISABLED;
    if (allReceiveAccount) allReceiveAccount.allReceive = AccountAllReceiveEnum.ENABLED;
  }).then(() => {
    if (account.allReceive === AccountAllReceiveEnum.ENABLED) {
      ElMessage({
        message: t('setSuccess'),
        type: 'success',
        plain: true,
      })
    }
    changeAccount(account);
    emailStore.sendScroll?.refreshList();
  })
}


function showNullSetting(item) {
  return false
}

async function openMailClient(accountItem) {
  const requestId = ++mailSetupRequestId
  ++mailPasswordRequestId
  const access = await getMailAccess(accountItem.accountId)
  if (requestId !== mailSetupRequestId) return
  Object.assign(mailSetup, access, { password: '' })
  accountItem.mailAccessStatus = access.status
  mailSetupShow.value = true
  refreshMailAccessUntilReady(accountItem, requestId, 30)
}

function refreshMailAccessUntilReady(accountItem, requestId, attemptsLeft) {
  if (!mailSetupShow.value || requestId !== mailSetupRequestId || attemptsLeft <= 0) return
  if (!['CONFIGURING', 'RETRYING'].includes(mailSetup.status)) return
  setTimeout(async () => {
    if (!mailSetupShow.value || requestId !== mailSetupRequestId) return
    try {
      const access = await getMailAccess(accountItem.accountId)
      if (!mailSetupShow.value || requestId !== mailSetupRequestId) return
      Object.assign(mailSetup, access, { password: '' })
      accountItem.mailAccessStatus = access.status
      refreshMailAccessUntilReady(accountItem, requestId, attemptsLeft - 1)
    } catch {
      refreshMailAccessUntilReady(accountItem, requestId, attemptsLeft - 1)
    }
  }, 2000)
}

async function rotateClientPassword() {
  if (!mailSetup.accountId || mailPasswordLoading.value) return
  const accountId = mailSetup.accountId
  const requestId = ++mailPasswordRequestId
  mailPasswordLoading.value = true
  try {
    const access = await rotateMailPassword(accountId)
    if (requestId !== mailPasswordRequestId || !mailSetupShow.value || mailSetup.accountId !== accountId) return
    Object.assign(mailSetup, access)
  } finally {
    if (requestId === mailPasswordRequestId) mailPasswordLoading.value = false
  }
}

function clearMailPassword() {
  ++mailSetupRequestId
  ++mailPasswordRequestId
  mailPasswordLoading.value = false
  mailSetup.password = ''
}

function itemBg(accountId) {
  return accountStore.currentAccountId === accountId ? 'item-choose' : ''
}



function remove(account) {
  ElMessageBox.confirm(t('delConfirm', {msg: account.email}), {
    confirmButtonText: t('confirm'),
    cancelButtonText: t('cancel'),
    type: 'warning'
  }).then(() => {
    accountDelete(account.accountId).then(() => {
      if (accountStore.currentAccountId === account.accountId) {
        const primary = userStore.user.account
        changeAccount(accounts.find(item => item.accountId === primary.accountId) ?? primary)
      }
      refresh()
      ElMessage({
        message: t('delSuccessMsg'),
        type: 'success',
        plain: true,
      })
    })
  });
}

function saveOrder() {
  try {
    localStorage.setItem(orderKey, order.value)
  } catch {
    // 存储受限时仍可在本次会话中切换排序。
  }
  refresh()
}

function search(value) {
  resetQuery()
  if (!value.trim()) return getAccountList()
  searchTimer = setTimeout(() => {
    searchTimer = undefined
    getAccountList()
  }, searchDelay)
}

function refresh() {
  resetQuery()
  getAccountList()
}

function resetQuery() {
  // 输入时立即作废旧请求，防抖期间也不能追加旧页。
  queryVersion++
  clearTimeout(searchTimer)
  searchTimer = undefined
  loading.value = false
  loadFailed.value = false
  noLoading.value = false
  scrollbarRef.value?.setScrollTop(0)
  accounts.length = 0
}

function changeAccount(account) {
  accountStore.currentAccountId = account.accountId
  accountStore.currentAccount = account
}

function add() {
  showAdd.value = true
  setTimeout(() => {
    addRef.value.focus()
  }, 100)
}

function isPinned(account) {
  return account.accountId !== userStore.user.account.accountId && account.sort > 0
}

function setAsTop(account) {
  const pinned = !isPinned(account)
  accountSetAsTop(account.accountId, pinned).then(() => {
    ElMessage({
      message: t('setSuccess'),
      type: 'success',
      plain: true,
    })

    if (pinned) {
      order.value = 'default'
      saveOrder()
    } else {
      refresh()
    }
  });
}

async function copyAccount(account) {
  try {
    await navigator.clipboard.writeText(account);
    ElMessage({
      message: t('copySuccessMsg'),
      type: 'success',
      plain: true,
    })
  } catch (err) {
    console.error(`${t('copyFailMsg')}:`, err);
    ElMessage({
      message: t('copyFailMsg'),
      type: 'error',
      plain: true,
    })
  }
}

async function getAccountList() {
  if (loading.value || noLoading.value || searchTimer !== undefined) return

  const version = queryVersion
  const last = accounts.at(-1)
  loading.value = true
  loadFailed.value = false
  try {
    const list = await accountList(last?.accountId, pageSize, last?.sort, order.value, keyword.value.trim(), last?.email)
    if (version !== queryVersion) return

    noLoading.value = list.length < pageSize
    accounts.push(...list)
    // 当前邮箱可位于后续页，或不在本次搜索结果中。
    const current = list.find(item => item.accountId === accountStore.currentAccountId)
    if (current) accountStore.currentAccount = current
  } catch {
    if (version === queryVersion) loadFailed.value = true
  } finally {
    if (version === queryVersion) loading.value = false
  }
}

function submit() {

  if (!addForm.email) {
    ElMessage({
      message: t('emptyEmailMsg'),
      type: "error",
      plain: true
    })
    return
  }

  if (!isEmail(addForm.email)) {
    ElMessage({
      message: t('notEmailMsg'),
      type: "error",
      plain: true
    })
    return
  }

  if (!verifyToken && (settingStore.settings.addEmailVerify === 0 || (settingStore.settings.addEmailVerify === 2 && settingStore.settings.addVerifyOpen))) {
    if (!verifyShow.value) {
      verifyShow.value = true
      nextTick(() => {
        if (!turnstileId) {
          try {
            turnstileId = window.turnstile.render('.add-email-turnstile')
          } catch (e) {
            botJsError.value = true
            console.log('人机验证js加载失败')
          }
        } else {
          window.turnstile.reset('.add-email-turnstile')
        }
      })
    } else if (!botJsError.value) {
      ElMessage({
        message: t('botVerifyMsg'),
        type: "error",
        plain: true
      })
    }
    return;
  }

  addLoading.value = true
  accountAdd(addForm.email.trim().toLowerCase(), verifyToken).then(lifecycle => {
    const account = lifecycle.account
    addLoading.value = false
    showAdd.value = false
    addForm.email = ''
    account.mailAccessStatus = 'CONFIGURING'
    refresh()
    verifyToken = ''
    settingStore.settings.addVerifyOpen = account.addVerifyOpen
    ElMessage({
      message: t('addSuccessMsg'),
      type: "success",
      plain: true
    })
    verifyShow.value = false
    userStore.refreshUserInfo()
    openMailClient(account)
  }).catch(res => {
    if (res.code === 400) {
      verifyToken = ''
      if (turnstileId) {
        window.turnstile.reset(turnstileId)
      } else {
        nextTick(() => {
          turnstileId = window.turnstile.render('.add-email-turnstile')
        })
      }
      verifyShow.value = true
    }
    addLoading.value = false
  })
}
</script>
<style>
path[fill="#ffdda1"] {
  fill: #ffdd7d;
}
</style>
<style scoped lang="scss">
.account-box {

  border-right: 1px solid var(--el-border-color) !important;
  background-color: var(--el-bg-color);
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  @media (max-width: 767px) {
    height: calc(100% - 60px);
  }

  .head-opt {
    display: flex;
    align-items: center;
    flex: 0 0 38px;
    box-shadow: var(--header-actions-border);
    padding-left: 10px;
    padding-right: 10px;

    .icon {
      cursor: pointer;
    }

    .refresh {
      margin-left: 10px;
    }

    .add {
      margin-left: 2px;
    }

    .account-order {
      flex: 1;
      min-width: 0;
      margin-left: 12px;
    }
  }

  .account-search {
    padding: 10px 10px 0;
  }

  .scrollbar {
    width: 100%;
    flex: 1;
    min-height: 0;

    .empty {
      display: flex;
      justify-content: center;
      align-items: center;
      height: 100%;
    }

    .noLoading {
      display: flex;
      justify-content: center;
      align-items: center;
      padding: 10px 0;
      color: var(--secondary-text-color);
    }
  }

  .btn {
    width: 100%;
    margin-top: 15px;
  }

  .item {
    background-color: var(--el-bg-color);
    border-radius: 8px;
    padding: 9px 10px;
    margin-bottom: 6px;
    margin-left: 10px;
    margin-right: 10px;
    cursor: pointer;

    .pin {
      color: var(--el-color-primary);
      vertical-align: middle;
    }

    .account {
      font-weight: 600;
      margin-bottom: 8px;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }

    .opt {
      display: flex;
      justify-content: space-between;
      font-size: 12px;
      color: #888;

      .settings {
        display: flex;
        align-items: center;
        gap: 10px;
      }

      .send-email {
        padding: 0;
        border: 0;
        background: transparent;
        cursor: pointer;
        display: flex;
        align-items: center;
      }
    }

    :deep(.el-card__body) {
      padding: 0;
    }
  }

  .item:first-child {
    margin-top: 10px;
  }

  .item-choose {
    background: var(--choose-account-background);
    border-color: var(--el-color-primary);
  }
}


.setting-icon {
  position: relative;
  top: 6px;
}

:deep(.el-input-group__append) {
  padding: 0 !important;
  padding-left: 8px !important;
  background: var(--el-bg-color);
}

:deep(.el-dialog) {
  width: 400px !important;
  @media (max-width: 440px) {
    width: calc(100% - 40px) !important;
    margin-right: 20px !important;
    margin-left: 20px !important;
  }
}

.add-email-turnstile {
  margin-top: 15px;
}

.turnstile-show {
  opacity: 1;
}

.turnstile-hide {
  opacity: 0;
  pointer-events: none;
  position: fixed;
}

</style>
