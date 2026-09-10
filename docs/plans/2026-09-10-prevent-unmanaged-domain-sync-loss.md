# Prevent Unmanaged Domain Sync Loss Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Prevent active Stalwart mailboxes from silently skipping inbound synchronization when the Worker fails to recognize their managed domain, alert WeCom immediately, and safely replay affected messages.

**Architecture:** The configured Stalwart-domain allowlist remains the normal policy. An account with a proven active Stalwart principal becomes a narrow safety fallback: it may enter inbound sync even if the runtime domain setting is unexpectedly absent. Cron reconciliation and alerts will target only active-principal rows incorrectly marked `SKIPPED / UNMANAGED_DOMAIN`; ordinary Cloud Mail-only domains remain unchanged.

**Tech Stack:** Cloudflare Workers Email Routing and Cron, D1/SQLite, Queues, R2 raw MIME storage, Vitest, WeCom webhook.

---

## Incident facts and safety boundary

- On 2026-09-10, rows 204–211 for `hi@charcoalgo.com` and `kent@charcoalgo.com` were received by Cloud Mail but marked `SKIPPED / UNMANAGED_DOMAIN`.
- Their account and `mail_principal_link` state are both `ACTIVE`; they were eligible for Stalwart delivery.
- The active Worker version exposes both `STALWART_DOMAIN=charcoalgo.com` and `STALWART_DOMAINS=charcoalgo.com,handanyimucharcoal.com`.
- Never replay generic `SKIPPED` mail. Recovery is limited to complete messages with `UNMANAGED_DOMAIN` plus an active desired/actual principal and principal id.
- Reuse the existing `inbound:<sourceKey>` idempotency key; no duplicate mail must be created.

### Task 1: Add an active-principal safety fallback

**Files:**

- Modify: `mail-worker/src/email/email.js:75-130`
- Modify: `mail-worker/src/service/account-provisioning-service.js` (or the smallest existing provisioning read module)
- Test: `mail-worker/test/email/inbound-enqueue-order.spec.js`

**Step 1: Write failing tests**

Add mocked principal-state lookup tests:

```js
it('queues an active Stalwart mailbox if the runtime allowlist is absent', async () => {
  mocks.selectPrincipalState.mockResolvedValue({
    desiredState: 'ACTIVE', actualState: 'ACTIVE', principalId: 'h',
  });
  await email(message(), { admin: 'admin@example.com', r2: {}, STALWART_DOMAINS: '' }, {});
  expect(mocks.receive.mock.calls[0][1]).toMatchObject({
    stalwartSyncStatus: 'PENDING', stalwartSyncError: '',
  });
  expect(mocks.enqueueInboundSync).toHaveBeenCalledOnce();
});
```

Add the inverse test: no active principal and no allowlisted domain stays `SKIPPED / UNMANAGED_DOMAIN` and does not enqueue.

**Step 2: Verify failure**

Run:

```bash
pnpm vitest run --pool=forks --maxWorkers=1 --minWorkers=1 test/email/inbound-enqueue-order.spec.js
```

Expected: FAIL because current code treats the empty allowlist as unmanaged.

**Step 3: Implement the minimal fallback**

Add a read-only helper using:

```sql
SELECT desired_state AS desiredState, actual_state AS actualState,
       stalwart_principal_id AS principalId
FROM mail_principal_link WHERE account_id = ? LIMIT 1
```

Calculate separately:

```js
const domainManaged = isManagedMailDomain(env, accountDomain);
const principal = account ? await selectPrincipalState(env, account.accountId) : null;
const principalActive = principal?.desiredState === 'ACTIVE'
  && principal?.actualState === 'ACTIVE' && Boolean(principal?.principalId);
const shouldSyncToStalwart = Boolean(account && (domainManaged || principalActive));
```

Use `shouldSyncToStalwart` for initial state and enqueue. When `principalActive && !domainManaged`, emit a structured error containing only account id and domain. Do not create accounts, change principal state, or widen any configured domain list.

**Step 4: Verify**

Run:

```bash
pnpm vitest run --pool=forks --maxWorkers=1 --minWorkers=1 test/email/inbound-enqueue-order.spec.js test/utils/mail-domain-utils.spec.js
```

Expected: PASS.

**Step 5: Commit**

```bash
git add mail-worker/src/email/email.js mail-worker/src/service/account-provisioning-service.js mail-worker/test/email/inbound-enqueue-order.spec.js
git commit -m "fix: protect active mailboxes from domain config drift"
```

### Task 2: Safely reconcile false terminal skips

**Files:**

- Modify: `mail-worker/src/service/inbound-sync-service.js:8-180`
- Test: `mail-worker/test/inbound-sync-service.spec.js:160-260`

**Step 1: Write failing tests**

Seed an eligible active-principal row with `SKIPPED / UNMANAGED_DOMAIN` and prove `recoverInboundSync(env)` queues it. Add an inverse test proving a skipped row with no active principal remains untouched.

**Step 2: Verify failure**

Run:

```bash
pnpm vitest run --pool=forks --maxWorkers=1 --minWorkers=1 test/inbound-sync-service.spec.js
```

Expected: FAIL because the current recovery query excludes `SKIPPED` and the transition map forbids `SKIPPED -> QUEUED`.

**Step 3: Implement constrained recovery**

1. Permit `SKIPPED` only as a source for the `QUEUED` state transition.
2. Extend recovery selection only with:

```sql
e.stalwart_sync_status = 'SKIPPED'
AND e.stalwart_sync_error = 'UNMANAGED_DOMAIN'
AND p.actual_state = 'ACTIVE'
AND p.desired_state = 'ACTIVE'
AND p.stalwart_principal_id IS NOT NULL
```

3. Let forced recovery bypass the terminal guard only for this selected category; continue rejecting forced replay of `SYNCED` and `FAILED`.

Do not include `NOT_QUEUED`, deleted accounts, inactive users, missing raw MIME, or normal Cloud Mail-only domains.

**Step 4: Verify and commit**

```bash
pnpm vitest run --pool=forks --maxWorkers=1 --minWorkers=1 test/inbound-sync-service.spec.js
git add mail-worker/src/service/inbound-sync-service.js mail-worker/test/inbound-sync-service.spec.js
git commit -m "fix: recover active mailboxes skipped by domain drift"
```

Expected: PASS before commit.

### Task 3: Alert on unsafe domain skips

**Files:**

- Modify: `mail-worker/src/service/alert-service.js:51-89`
- Test: `mail-worker/test/service/alert-service.spec.js`

**Step 1: Write failing tests**

Mock D1 to return an active-principal qualified row:

```js
{ emailId: 211, status: 'SKIPPED', error: 'UNMANAGED_DOMAIN',
  updatedAt: '2026-09-10 04:16:44' }
```

Assert `monitorInboundSync(env)` sends one WeCom message containing `收件邮件 211：SKIPPED，UNMANAGED_DOMAIN`. Add an inverse test for normal skipped mail that sends no webhook.

**Step 2: Verify failure**

Run:

```bash
pnpm vitest run --pool=forks --maxWorkers=1 --minWorkers=1 test/service/alert-service.spec.js
```

Expected: FAIL because the monitor query currently excludes every `SKIPPED` state.

**Step 3: Implement exact monitor condition**

Add only this branch to the inbound-alert query:

```sql
OR (
  e.stalwart_sync_status = 'SKIPPED'
  AND e.stalwart_sync_error = 'UNMANAGED_DOMAIN'
  AND p.actual_state = 'ACTIVE'
  AND p.desired_state = 'ACTIVE'
  AND p.stalwart_principal_id IS NOT NULL
)
```

Keep the one-hour KV deduplication. Webhook text must contain state, error code, and row time only—never email body, sender, recipient, raw key, or credentials.

**Step 4: Verify and commit**

```bash
pnpm vitest run --pool=forks --maxWorkers=1 --minWorkers=1 test/service/alert-service.spec.js
git add mail-worker/src/service/alert-service.js mail-worker/test/service/alert-service.spec.js
git commit -m "fix: alert on active mailbox sync skips"
```

Expected: PASS before commit.

### Task 4: Regression, deploy, and incident verification

**Files:**

- Verify: `mail-worker/test/email/inbound-enqueue-order.spec.js`
- Verify: `mail-worker/test/inbound-sync-service.spec.js`
- Verify: `mail-worker/test/service/alert-service.spec.js`
- Verify: `mail-worker/test/account-lifecycle.spec.js`

**Step 1: Run the relevant suite**

```bash
pnpm vitest run --pool=forks --maxWorkers=1 --minWorkers=1 \
  test/email/inbound-enqueue-order.spec.js \
  test/inbound-sync-service.spec.js \
  test/service/alert-service.spec.js \
  test/account-lifecycle.spec.js \
  test/utils/mail-domain-utils.spec.js
```

Expected: all tests pass.

**Step 2: Build and scope-review**

```bash
pnpm --prefix ../mail-vue run build
git status --short
git log --oneline -3
git diff HEAD~3..HEAD -- mail-worker/src/email/email.js mail-worker/src/service/inbound-sync-service.js mail-worker/src/service/alert-service.js
```

Expected: build exits 0 and only the intended fallback, recovery, alert, and test changes appear.

**Step 3: Deploy production Worker**

```bash
npx wrangler deploy --config wrangler.production.toml
```

Expected: exits 0 and prints a new Worker Version ID. This is a production write and requires explicit production-deployment authorization.

**Step 4: Verify recovery after one five-minute cron run**

Run read-only D1 query:

```sql
SELECT email_id, to_email, stalwart_sync_status, stalwart_sync_error, stalwart_sync_updated_at
FROM email
WHERE email_id IN (204,205,206,207,208,209,210,211)
ORDER BY email_id;
```

Expected: each eligible historical row progresses to `QUEUED` then `SYNCED`; none remains `SKIPPED / UNMANAGED_DOMAIN`. Confirm WeCom produces one deduplicated incident alert. If any row reaches `FAILED`, stop and inspect its bridge error before further replay.

**Step 5: Commit plan documentation**

```bash
git add docs/plans/2026-09-10-prevent-unmanaged-domain-sync-loss.md
git commit -m "docs: plan managed-domain sync recovery"
```

