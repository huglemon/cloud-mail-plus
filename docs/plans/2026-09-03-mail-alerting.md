# Mail Alerting Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Report mail synchronization, dead-letter, service-health, and disk-space incidents to the user's WeCom webhook without exposing the webhook in source control.

**Architecture:** The Worker will send deduplicated incident notifications, monitor D1 sync states on the existing five-minute schedule, and consume the inbound/sent/event DLQs so failed messages are reported before retention expires. A server-side monitor will check Docker health, Bridge/Stalwart reachability, and disk usage using a root-readable secret file and a system timer/cron.

**Tech Stack:** Cloudflare Workers, D1, KV, Queues, Wrangler secrets, Node/Bash on the mail server, WeCom webhook.

---

### Task 1: Add Worker alert delivery and D1 anomaly monitoring

**Files:**
- Create: `mail-worker/src/service/alert-service.js`
- Modify: `mail-worker/src/index.js`
- Test: `mail-worker/test/service/alert-service.spec.js`

Implement webhook validation, markdown payload formatting, KV-backed incident deduplication, and a scheduled query for `PENDING`, `RETRYING`, `FAILED`, and blocked sync rows. Webhook failures must be retriable and must never log the webhook URL or secret.

### Task 2: Consume all production DLQs and report failed messages

**Files:**
- Modify: `mail-worker/src/service/queue-dispatcher.js`
- Modify: `mail-worker/src/index.js`
- Modify: `mail-worker/wrangler.production.toml`
- Test: `mail-worker/test/service/alert-service.spec.js`

Add consumers for inbound, sent-sync, and email-event DLQs. The alert consumer will summarize message counts and payload identifiers, send a notification, and acknowledge only after successful reporting. Configure the three DLQs with bounded retries and a second-level alert if reporting itself fails.

### Task 3: Add server health and capacity monitoring

**Files:**
- Create: `ops/mail-health-check.sh`
- Create: `ops/install-mail-health-check.sh`
- Modify: `docs/plans/2026-09-03-mail-alerting.md`

Check Stalwart and Bridge health, container restart counts, and disk usage. Read the webhook from `/opt/cloud-mail-bridge/secrets/wecom_webhook`, send deduplicated alerts, and install a five-minute system cron/timer on the server. Do not include credentials, full email addresses, or message bodies in notifications.

### Task 4: Verify and deploy safely

Run focused tests, build the Worker, deploy with the existing private production configuration, install the server monitor, and send one explicit setup test notification. Verify production health and confirm that all three DLQs have active consumers.
