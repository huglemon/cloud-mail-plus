# Cloud Mail and Stalwart Rollback Runbook

## Objective

Restore the last known-good Cloud Mail and mail-client path within 10 minutes
without changing `charcoalgo.com` MX and without deleting data or integration
resources.

This runbook is intentionally reversible. A rollback pauses new integration
work, preserves queued/raw messages for replay, and routes traffic to known-good
versions. Credential rotation and destructive cleanup are separate, explicitly
approved operations.

## Hard prohibitions

During rollback, do not:

- change, remove, or reorder MX records;
- delete or reverse D1 schema migrations;
- delete D1 rows as a rollback mechanism;
- delete R2 buckets, raw MIME objects, or attachments;
- purge Queue messages or delete Queues/DLQs;
- destroy Stalwart principals created by provisioning;
- expose Stalwart port 25 or 8080 publicly;
- print, copy into tickets, or commit secret values;
- deploy `mail-worker/wrangler.toml` or an example/template config over
  production.

## Required rollback record

Fill this in the approved private operations record before release:

- incident/rollback owner: `<OWNER>`
- production Worker name: `<PRODUCTION_WORKER_NAME>`
- stable Worker version ID: `<STABLE_WORKER_VERSION_ID>`
- candidate Worker version ID: `<CANDIDATE_WORKER_VERSION_ID>`
- stable Git commit: `<STABLE_GIT_COMMIT>`
- active deployment ID: `<ACTIVE_DEPLOYMENT_ID>`
- stable Email Routing target/rule IDs: `<STABLE_ROUTING_RULE_IDS>`
- canary rule ID: `<CANARY_RULE_ID>`
- stable Stalwart image digest: `<STALWART_IMAGE_DIGEST>`
- stable Bridge image digest: `<MAIL_BRIDGE_IMAGE_DIGEST>`
- stable Compose/config checksums: `<COMPOSE_AND_CONFIG_CHECKSUMS>`
- direct Cloudflare relay configuration reference: `<RELAY_CONFIG_REFERENCE>`
- D1 backup reference: `<D1_BACKUP_REFERENCE>`
- R2/Queue baseline snapshot: `<R2_AND_QUEUE_BASELINE>`
- Tunnel ID and connector IDs: `<TUNNEL_AND_CONNECTOR_IDS>`
- start time: `<TIMESTAMP>`

## Pre-release backup and restore proof

The release owner must record all backup references in the private operations
record. Do not commit exported customer data or credentials.

1. Export D1 immediately before applying the candidate schema. Validate that
   the export is non-empty and can be opened by SQLite tooling in an isolated
   temporary database.
2. Record the R2 bucket's lifecycle/versioning state and object count. Do not
   change retention during the release.
3. Stop Stalwart only inside the approved maintenance window, archive both its
   data and configuration mounts, and record archive SHA-256 values. Restore the
   archive to an isolated directory/container and prove the restored instance
   reaches healthy state before resuming the release.
4. Export the Stalwart MTA route and outbound strategy objects before and after
   the change. The direct Cloudflare relay must remain a disabled, reviewed
   fallback object.
5. Record the stable Worker version, Stalwart image digest, Bridge image digest,
   Compose checksum, queue IDs, DLQ IDs, and Tunnel connector state.

An archive existing on disk is not a recovery proof. Production rollout remains
blocked until the isolated D1 and Stalwart restore checks pass.

## Rollback triggers

Stop rollout and begin rollback when any of these occurs:

- a valid inbound message is missing from Cloud Mail or Stalwart Inbox;
- duplicate-suppression failure creates repeated Inbox messages;
- outbound mail is rejected, loops, bypasses Cloudflare Email Sending, or is
  archived more than once;
- Worker errors, Queue retries, DLQ growth, or oldest-message age exceed the
  agreed release threshold;
- principal provisioning creates the wrong mailbox, leaks a credential, or
  cannot be reconciled safely;
- Webmail, IMAPS 993, or SMTPS 465 fails the release smoke test;
- an unexpected binding, route, secret name, Tunnel ingress, or firewall change
  is detected.

## Immediate containment

1. Announce rollback and freeze deployments, migrations, principal changes, and
   credential generation.
2. Record the current Worker deployment/version IDs, route IDs, Queue backlogs,
   DLQ counts, Tunnel connector health, and Stalwart/Bridge image digests.
3. Preserve logs with headers and secrets redacted. Do not capture message
   bodies or attachments unless separately authorized for a specific case.
4. Take a fresh D1 backup/reference if the service is stable enough to do so.
5. Do not acknowledge or purge failed Queue messages merely to clear metrics.

## Scenario A: Worker or Webmail regression

1. Select `<STABLE_WORKER_VERSION_ID>` from the recorded baseline and restore it
   using Cloudflare Workers Versions/Deployments rollback controls.
2. Confirm `mail.inwindoverseas.com` still targets
   `<PRODUCTION_WORKER_NAME>` at the stable version.
3. Compare D1, KV, R2, `EMAIL`, assets, Queue, vars, and secret-name bindings to
   the baseline before allowing traffic.
4. Do not redeploy from the repository template as a substitute for version
   rollback.
5. Run the Webmail smoke checks below.

If a canary Worker/version is separate from production, disable only the exact
canary address rule or repoint it to the stable target. Do not alter catch-all or
MX records.

## Scenario B: inbound Stalwart delivery failure

1. Stop expansion beyond the current canary or account batch.
2. Pause only the inbound Stalwart sync consumer, or remove only its candidate
   consumer deployment. Keep the Queue and DLQ intact.
3. Leave Cloudflare Email Routing pointing to stable Cloud Mail so D1/R2 archive
   receipt continues.
4. Confirm raw MIME objects exist in R2 for every pending Queue item.
5. Keep pending items for replay after the Bridge/Stalwart defect is fixed.
6. If a canary exact-address rule targets a candidate Worker, return only that
   exact rule to the recorded stable Worker/version.

Expected degraded state: Cloud Mail continues receiving; Stalwart Inbox delivery
is delayed, observable, and replayable. No MX change is required.

## Scenario C: outbound Bridge failure

1. Stop the Stalwart-to-Bridge outbound route for new traffic.
2. Restore Stalwart's recorded direct Cloudflare Email Sending relay route from
   `<RELAY_CONFIG_REFERENCE>`.
3. Reload/restart only the affected service using the already recorded stable
   configuration and image; do not recreate Stalwart storage.
4. Verify SMTP authentication and one canary delivery through Cloudflare Email
   Sending.
5. Record that Cloud Mail outbound archival may be temporarily incomplete while
   direct relay is active; do not synthesize or duplicate Sent messages during
   the incident.

## Scenario D: provisioning failure

1. Disable creation of new provisioning jobs at the application feature gate.
2. Pause only the provisioning consumer. Preserve pending/retry/DLQ jobs.
3. Do not physically delete Cloud Mail accounts or Stalwart principals.
4. Mark affected mappings for reconciliation using their account ID,
   idempotency key, generation, and status; never record passwords.
5. Keep already active principals usable unless there is a confirmed security
   issue. Credential revocation requires separate explicit approval.

## Scenario E: Tunnel or Bridge exposure issue

1. Disable the specific Bridge public-hostname route or Access service token,
   while preserving the Tunnel and connector configuration for diagnosis.
2. Pause inbound/provisioning consumers so they retry rather than discard work.
3. Use the direct Cloudflare relay fallback for outbound if required.
4. Confirm no new public firewall port was opened and ports 25/8080 remain
   unreachable from the Internet.
5. Secret rotation is a separate production security change and must follow the
   explicit confirmation process.

## Verification after rollback

Run one controlled canary for each applicable path and record IDs privately:

- [ ] `mail.inwindoverseas.com` loads and an authorized user can sign in.
- [ ] Existing Cloud Mail inbox content is readable.
- [ ] A new inbound message is archived once in D1/R2.
- [ ] If inbound sync remains enabled, the message appears once in Stalwart.
- [ ] IMAPS 993 authentication succeeds for an existing test account.
- [ ] SMTPS 465 sends one message through the expected relay path.
- [ ] Cloudflare Email Sending reports the canary outcome.
- [ ] No mail loop or duplicate Sent/Inbox copy is observed.
- [ ] Queue/DLQ counts are stable or intentionally paused and preserved.
- [ ] D1 schema and R2 objects remain present.
- [ ] MX snapshot matches the pre-release baseline exactly.
- [ ] Stalwart port 25 and admin port 8080 remain closed publicly.
- [ ] Bridge port 2525 remains private to the Docker network.
- [ ] The disabled direct-relay snapshot can be applied without editing MX.

## Recovery and replay

Rollback completion is not permission to replay automatically.

1. Fix and test the defect in an isolated or canary environment.
2. Reconcile D1 mail/principal state against Stalwart using idempotency keys and
   generation guards.
3. Verify each pending Queue item's R2 raw MIME object before replay.
4. Resume one consumer with one canary item; verify exactly-once observable
   outcome despite at-least-once delivery.
5. Increase consumer throughput gradually while watching retries, DLQ growth,
   duplicate suppression, and oldest-message age.
6. Resume provisioning and outbound Bridge routes only after their independent
   smoke tests pass.

## Closeout

Record:

- restored Worker/deployment/version IDs;
- final route and Tunnel state;
- Queue/DLQ counts and oldest-message age;
- Stalwart and Bridge image/config checksums;
- D1 backup and R2 preservation confirmation;
- smoke-test results and remaining degraded behavior;
- incident owner, end time, and follow-up work.

Do not mark the rollback complete until MX is confirmed unchanged and all
preserved data/resources are accounted for.
