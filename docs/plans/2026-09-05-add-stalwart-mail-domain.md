# Add Handanyimucharcoal Mail Domain Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement the plan task-by-task.

**Goal:** Add `handanyimucharcoal.com` to the Stalwart-managed mailbox domain set while preserving all existing Cloud Mail domains and enabling authenticated SMTP sending for the new domain.

**Architecture:** Replace the Worker’s single `STALWART_DOMAIN` assumption with a normalized comma-separated `STALWART_DOMAINS` allowlist, retaining backward compatibility with the existing variable as a fallback. Apply the allowlist consistently to inbound sync, provisioning dispatch, reconciliation, and admin APIs. Configure the VPS Bridge/Stalwart outbound sender allowlist separately so Cloud Mail remains multi-domain while only the two requested domains are Stalwart-managed.

**Tech Stack:** Cloudflare Workers, D1, Queues, Vue/Cloud Mail, Node.js Mail Bridge, Stalwart, Docker Compose.

---

### Task 1: Add multi-domain normalization and tests

**Files:**
- Create or modify: `mail-worker/src/utils/mail-domain-utils.js`
- Test: `mail-worker/test/utils/mail-domain-utils.spec.js`

Implement normalization from `STALWART_DOMAINS` or legacy `STALWART_DOMAIN`, rejecting malformed domains, removing duplicates, and exposing a case-insensitive membership helper.

### Task 2: Apply the allowlist to Worker inbound and provisioning flows

**Files:**
- Modify: `mail-worker/src/email/email.js`
- Modify: `mail-worker/src/service/provisioning-queue-service.js`
- Modify: `mail-worker/src/service/provisioning-job-service.js`
- Modify: `mail-worker/src/api/provisioning-admin-api.js`
- Tests: `mail-worker/test/email/inbound-enqueue-order.spec.js`, `mail-worker/test/provisioning-queue-service.spec.js`, `mail-worker/test/provisioning-reconcile.spec.js`

Use the normalized domain set for inbound Stalwart enqueue decisions, due-job dispatch, and admin reconciliation. Requests for domains outside the allowlist must remain rejected. Existing behavior must remain unchanged for `charcoalgo.com`.

### Task 3: Configure production Worker and Bridge domain scope

**Files:**
- Modify: `mail-worker/wrangler.production.toml`
- Modify: `deploy/stalwart/env/mail-bridge.example.env`
- Modify: relevant production env on the VPS only after inspection

Set the Worker managed-domain list to `charcoalgo.com,handanyimucharcoal.com` while leaving the full Cloud Mail `domain` list unchanged. Add the new domain to `OUTBOUND_ALLOWED_SENDER_DOMAINS` and verify authenticated SMTP uses the existing `imap.inwindoverseas.com:465` endpoint.

### Task 4: Configure Stalwart and verify DNS prerequisites

Inspect the existing Stalwart domain list, certificate coverage, SPF/DKIM/DMARC and MX records. Add/enable `handanyimucharcoal.com` only if it is not already configured. Do not change unrelated domains or MX records.

### Task 5: Verify and deploy

Run Worker tests in single-worker mode, build the frontend, run Bridge checks, deploy the Worker, restart only the affected Bridge service if needed, and test one authenticated SMTP send from a `@handanyimucharcoal.com` mailbox. Record the resulting Worker version and server verification results without storing credentials.

