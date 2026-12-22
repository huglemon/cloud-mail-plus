/**
 * [INPUT]: 依赖 Hono 单例与各 api/* 模块的导入副作用（导入即注册路由）。
 * [OUTPUT]: 导出已注册全部路由的 Hono app。
 * [POS]: 路由总表。新增 API 模块必须在此导入，否则运行时不可达。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import app from './hono';
import '../security/security'

import '../api/email-api';
import '../api/user-api';
import '../api/login-api';
import '../api/setting-api';
import '../api/account-api';
import '../api/star-api';
import '../api/test-api';
import '../api/r2-api';
import '../api/resend-api';
import '../api/user-api';
import '../api/my-api';
import '../api/role-api'
import '../api/all-email-api'
import '../api/init-api'
import '../api/analysis-api'
import '../api/reg-key-api'
import '../api/public-api'
import '../api/telegram-api'
import '../api/oauth-api'
import '../api/external-api'
import '../api/raw-send-api'
import '../api/provisioning-admin-api'
import '../api/sync-alert-admin-api'
import '../api/agent-api'
import '../api/translation-api'
import '../api/ai-access-api'
import '../api/ai-mailbox-api'
import '../api/ai-mailbox-mcp-api'
export default app;
