# Production Recovery and Regression-Proofing Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Restore the latest Cloud Mail functionality from the canonical source, remove accidental regressions, and prove the release is safe before production deployment.

**Architecture:** Treat the canonical `main` working tree as the source of truth, reconcile its intentional uncommitted changes into a clean recovery branch, and prohibit deployment from stale or dirty worktrees. Validate frontend behavior, Worker APIs, forwarding, attachments, sync alerts, and production configuration with automated tests and a deployment smoke checklist.

**Tech Stack:** Vue 3, Vite, Cloudflare Workers, Hono, D1/SQLite, R2, Vitest, Wrangler, pnpm.

---

### Task 1: Freeze and inventory the release state

**Files:**
- Inspect: `mail-vue/src/layout/index.vue`, `mail-vue/src/layout/header/index.vue`, `mail-vue/src/views/login/index.vue`, `mail-vue/src/views/setting/index.vue`
- Inspect: `mail-vue/src/layout/account/index.vue`, `mail-vue/src/views/sys-setting/index.vue`
- Inspect: `mail-worker/src/api/account-api.js`, `mail-worker/src/api/setting-api.js`, `mail-worker/src/service/forward-service.js`

**Steps:**
1. Record canonical `HEAD`, branch, dirty files, and the last production version.
2. Compare canonical `main` with the stale production worktree.
3. Create a recovery branch/worktree from the canonical source without discarding user changes.
4. Refuse any deployment while `git status --porcelain` is non-empty.

**Expected result:** A reproducible recovery source and a written list of every regression.

### Task 2: Restore and verify the frontend contract

**Files:**
- Modify: `mail-vue/src/layout/index.vue`
- Modify: `mail-vue/src/layout/header/index.vue`
- Modify: `mail-vue/src/views/setting/index.vue`
- Modify: `mail-vue/src/views/login/index.vue`
- Test: `mail-vue` build and source-level regression checks

**Steps:**
1. Ensure no active AI assistant component is imported by the layout, header, or settings page.
2. Ensure login accepts and submits the complete email address without appending a selected domain.
3. Preserve domain selection only where explicitly intended for mailbox/user creation.
4. Ensure the account page exposes per-mailbox forwarding only when permission and quota allow it.
5. Build with `pnpm --prefix mail-vue run build` and fail on syntax/build errors.

**Expected result:** AI entry remains hidden, login behavior is stable, and the latest forwarding UI is present.

### Task 3: Restore and verify forwarding backend behavior

**Files:**
- Modify: `mail-worker/src/api/account-api.js`
- Modify: `mail-worker/src/api/setting-api.js`
- Modify: `mail-worker/src/service/account-service.js`
- Modify: `mail-worker/src/service/forward-service.js`
- Modify: `mail-worker/src/service/forward-destination-service.js`
- Modify: `mail-worker/src/security/security.js`
- Modify: `mail-worker/src/init/init.js`
- Test: forwarding/API test coverage

**Steps:**
1. Verify `/account/setForward` is present and permission-protected.
2. Verify the administrator forwarding destination pool APIs are present.
3. Verify destination validation, enabled-state checks, and daily quota enforcement.
4. Verify the scheduled daily counter reset remains wired.
5. Verify inbound delivery calls the forwarding service and failures are observable.

**Expected result:** Existing forwarding data remains intact and the newer verified-pool, per-mailbox forwarding logic is available.

### Task 4: Repair attachment and CID regression coverage

**Files:**
- Modify: `mail-worker/src/service/raw-send-service.js`
- Modify: `mail-worker/test/helpers/test-db.js` or the raw-send fixture schema
- Modify: `mail-worker/test/raw-send-api.spec.js`

**Steps:**
1. Add the `attachments` table to the raw-send test fixture.
2. Add tests for ordinary attachments, inline CID images, missing Content-ID, and duplicate idempotency requests.
3. Run `pnpm test -- --runInBand`.
4. Confirm all tests pass and no attachment write is performed twice for a retry.

**Expected result:** The 7 current raw-send failures are resolved and attachment/CID synchronization is covered by tests.

### Task 5: Validate sync reliability and alerting

**Files:**
- Inspect: `mail-worker/src/service/alert-service.js`
- Inspect: queue consumers, sent/inbound sync services, and the WeCom alert integration
- Test: alert and dead-letter tests

**Steps:**
1. Verify failed and blocked sync records are reported with actionable identifiers.
2. Verify dead-letter queues and repeated failures produce alerts without noisy duplicates.
3. Verify the alert webhook is configuration-only and no secret is committed to source.
4. Run all Worker tests and inspect failures by category.

**Expected result:** Sync failures, queue failures, and delivery failures are observable and reportable.

### Task 6: Release gate and production verification

**Files:**
- Inspect: `.github/workflows/deploy-cloudflare.yml`
- Inspect: `mail-worker/wrangler.production.toml`
- Modify: release guard scripts/workflow if required

**Steps:**
1. Require a clean commit and explicit source revision before deployment.
2. Run frontend build, Worker tests, static checks, and Wrangler dry-run.
3. Deploy only the clean recovery revision.
4. Verify production routes, login behavior, hidden AI entry, forwarding APIs, mail send/receive, attachments, and alert health.
5. Record the deployed version ID and rollback target.

**Expected result:** Production matches the reviewed recovery revision and the release has a documented rollback path.

