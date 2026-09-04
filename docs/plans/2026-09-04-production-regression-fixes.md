# Production Regression Fixes Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Restore the confirmed production behaviors for mailbox settings visibility, Sent mailbox loading, and concurrent email-list refreshes.

**Architecture:** Keep the existing Stalwart integration and Cloud Mail domain configuration unchanged. Restore the UI gating at the account-list boundary, restore the Worker query's explicit receive/send type filter, and make the shared email-scroll component reject stale responses while queueing a requested refresh.

**Tech Stack:** Vue 3, Cloudflare Workers, Drizzle ORM, Vitest.

---

### Task 1: Restore mailbox settings visibility contract

**Files:**
- Modify: `mail-vue/src/layout/account/index.vue:13-31`
- Test: existing frontend/manual build checks

**Step 1: Remove the account-list status label.**

Do not render `mailAccessStatus` beside the mailbox address.

**Step 2: Gate the client-settings menu item.**

Render the item only when `item.mailAccessStatus === 'AVAILABLE'`.

**Step 3: Remove dead status-label code.**

Remove `mailStatusLabel` if no remaining template uses it.

**Step 4: Build the client.**

Run `pnpm build` in `mail-vue` and expect success.

### Task 2: Verify the latest-mail polling contract

**Files:**
- Inspect: `mail-worker/src/service/email-service.js:595-624`
- Inspect: `mail-worker/src/api/email-api.js`
- Inspect: `mail-vue/src/views/send/index.vue`

**Step 1: Trace the callers.**

Confirm that `/email/latest` is used for receive polling and that the Sent view uses `/email/list` with `type=SEND`.

**Step 2: Keep receive polling receive-only.**

Do not change `latest()` solely because it differs from the historical implementation; changing it to return Sent messages would alter the receive polling contract.

**Step 3: Record the result.**

Document that no code change is required for this finding. Investigate Sent-list issues through `/email/list` and the shared scroll component.

**Step 4: Run focused Worker tests.**

Run `pnpm vitest run test/mail-access-api.spec.js` in `mail-worker` and expect success.

### Task 3: Restore stale-response protection for email lists

**Files:**
- Modify: `mail-vue/src/components/email-scroll/index.vue:319-889`
- Test: add a focused component/helper test if the existing frontend test setup supports it

**Step 1: Restore request sequencing.**

Assign a serial to every list request and ignore a response whose serial is no longer current.

**Step 2: Queue refreshes requested while a request is in flight.**

When `refresh=true` arrives during an active request, record one pending refresh and execute it after the current request settles.

**Step 3: Preserve existing loading and pagination behavior.**

Do not change page size, scroll position, deduplication, or component event contracts.

**Step 4: Run the frontend build and relevant tests.**

Run `pnpm build` in `mail-vue`; run the Worker suite separately because the component has no configured browser test harness.

### Task 4: Full verification and release review

**Files:**
- Inspect only: production configuration and Stalwart-domain scope

**Step 1: Run Worker tests.**

Run `pnpm test` in `mail-worker`.

**Step 2: Build the Vue client.**

Run `pnpm build` in `mail-vue`.

**Step 3: Review the diff.**

Confirm no changes to Cloud Mail's full domain list, `STALWART_DOMAIN`, forwarding services, AI-entry hiding, attachment handling, or server configuration.

**Step 4: Commit the code fix.**

Create one focused commit after verification.
