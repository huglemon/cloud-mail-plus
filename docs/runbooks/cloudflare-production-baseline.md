# Cloudflare Production Baseline

## Purpose and safety boundary

This runbook records the configuration that must be captured before changing
Cloud Mail production. It contains names and verification status only. Never
paste tokens, passwords, secret values, private keys, raw email, or customer
data into this document.

All Cloudflare account, zone, resource, subscription, tunnel, deployment, and
version IDs must remain placeholders in the committed copy. Store the completed
inventory in the approved private operations vault.

This is a read-only baseline procedure. It does not authorize deployment,
resource creation, DNS changes, Email Routing changes, or server changes.

## Known service boundary

- Webmail entry: `mail.inwindoverseas.com`.
- Business mail domain in scope: `charcoalgo.com`.
- Its MX remains on Cloudflare Email Routing.
- Planned protocol bridge hostname: `bridge-mail.inwindoverseas.com`.
- Planned IMAP/SMTP hostname: `mailbox.inwindoverseas.com`.
- Stalwart ports exposed to clients: IMAPS 993 and SMTPS 465.
- Stalwart SMTP port 25 must remain private to the Docker network.

## Baseline record

Capture the following immediately before a production or canary release.

### Worker and deployment

- Cloudflare account ID: `<CLOUDFLARE_ACCOUNT_ID>`
- Production Worker name: `<PRODUCTION_WORKER_NAME>`
- Stable Worker version ID: `<STABLE_WORKER_VERSION_ID>`
- Active deployment ID: `<ACTIVE_DEPLOYMENT_ID>`
- Active version percentage: `<ACTIVE_VERSION_PERCENTAGE>`
- Deployment timestamp and operator: `<TIMESTAMP_AND_OPERATOR>`
- Git commit corresponding to stable version: `<STABLE_GIT_COMMIT>`
- Wrangler CLI version: `<WRANGLER_VERSION>`
- Compatibility date and flags verified: `<YES_NO_AND_NOTES>`
- Observability/logging enabled: `<YES_NO>`

Read-only commands from `mail-worker/`:

```bash
pnpm exec wrangler versions list
pnpm exec wrangler deployments list
pnpm exec wrangler secret list
```

Record only secret names from the final command. Do not capture values or shell
history that contains values.

### Worker bindings

- D1 binding `db`
  - database name: `<D1_DATABASE_NAME>`
  - database ID: `<D1_DATABASE_ID>`
  - latest migration/schema version: `<D1_SCHEMA_VERSION>`
  - pre-release backup reference: `<D1_BACKUP_REFERENCE>`
- KV binding `kv`
  - namespace name: `<KV_NAMESPACE_NAME>`
  - namespace ID: `<KV_NAMESPACE_ID>`
- R2 binding `r2`
  - bucket name: `<R2_BUCKET_NAME>`
  - bucket ID/account-qualified reference: `<R2_BUCKET_ID>`
  - versioning/lifecycle status: `<R2_VERSIONING_AND_LIFECYCLE>`
- Email binding `EMAIL`
  - binding present: `<YES_NO>`
  - allowed destination restrictions: `<NONE_OR_SUMMARY>`
- Assets binding `assets`
  - directory: `<ASSETS_DIRECTORY>`
  - `run_worker_first`: `<TRUE_FALSE>`
  - SPA fallback verified: `<YES_NO>`

Compare the dashboard binding list with the private production Wrangler file.
Every production binding must appear in both places before release.

### Variables and secrets

Record variable and secret names, not values.

- Plain variable names: `<VAR_NAME_1>`, `<VAR_NAME_2>`
- Secret names: `<SECRET_NAME_1>`, `<SECRET_NAME_2>`
- `MAIL_BRIDGE_URL` points to the expected Tunnel hostname: `<YES_NO_NOT_ENABLED>`
- Bridge authentication secret is dedicated and least-privileged:
  `<YES_NO_NOT_ENABLED>`
- No secret is stored under `[vars]`: `<YES_NO>`
- No production secret appears in Git, CI logs, artifacts, or build output:
  `<YES_NO>`

Expected integration secret-name inventory after rollout:

- `jwt_secret`
- `MAIL_BRIDGE_HMAC_KEY`
- `MAIL_BRIDGE_KEY` only while the legacy `/api/sent-append` path remains
- `STALWART_ADMIN_TOKEN` only if direct Worker management calls are retained
- `linuxdo_client_secret` only when LinuxDo OAuth is enabled

### Queues and event subscriptions

For each queue record name, queue ID, producer, consumer Worker/version, retry
count, batch settings, retention, DLQ, backlog, and oldest-message age.

- Email Sending events queue
  - name: `<EMAIL_EVENTS_QUEUE_NAME>`
  - queue ID: `<EMAIL_EVENTS_QUEUE_ID>`
  - DLQ name/ID: `<EMAIL_EVENTS_DLQ_NAME>` / `<EMAIL_EVENTS_DLQ_ID>`
  - event subscription IDs: `<EMAIL_EVENT_SUBSCRIPTION_IDS>`
- Inbound Stalwart sync queue
  - name: `<INBOUND_SYNC_QUEUE_NAME>`
  - queue ID: `<INBOUND_SYNC_QUEUE_ID>`
  - DLQ name/ID: `<INBOUND_SYNC_DLQ_NAME>` / `<INBOUND_SYNC_DLQ_ID>`
- Principal provisioning queue
  - name: `<PROVISIONING_QUEUE_NAME>`
  - queue ID: `<PROVISIONING_QUEUE_ID>`
  - DLQ name/ID: `<PROVISIONING_DLQ_NAME>` / `<PROVISIONING_DLQ_ID>`

Mark resources that do not yet exist as `NOT CREATED`; do not invent an ID.
Confirm that inbound raw MIME is stored in R2 and only an object key plus
metadata is placed on Queue messages.

### Routes, domains, and DNS

- Worker custom domain `mail.inwindoverseas.com`
  - route ID: `<WEBMAIL_CUSTOM_DOMAIN_ROUTE_ID>`
  - target Worker/version: `<WORKER_AND_VERSION>`
  - TLS status: `<STATUS>`
- `charcoalgo.com` Email Routing
  - zone ID: `<CHARCOALGO_ZONE_ID>`
  - enabled: `<YES_NO>`
  - catch-all action and target: `<CATCH_ALL_SUMMARY>`
  - exact-address rules and rule IDs: `<EXACT_RULE_SUMMARY_AND_IDS>`
  - DNS/MX verification: `<STATUS>`
- `charcoalgo.com` Email Sending
  - sending domain ID: `<EMAIL_SENDING_DOMAIN_ID>`
  - enabled/DNS verified: `<STATUS>`
  - daily quota and current usage: `<QUOTA_AND_USAGE>`
- Canary exact-address route
  - rule ID: `<CANARY_RULE_ID_OR_NOT_CREATED>`
  - address and target version: `<CANARY_ADDRESS_AND_TARGET>`

Before and after every release, export or screenshot the complete MX record set
and verify it is byte-for-byte unchanged. Do not edit MX as part of this project.

### Cloudflare Tunnel

- Tunnel name: `<MAIL_BRIDGE_TUNNEL_NAME_OR_NOT_CREATED>`
- Tunnel ID: `<MAIL_BRIDGE_TUNNEL_ID>`
- Public hostname: `<BRIDGE_TUNNEL_HOSTNAME>`
- Private ingress target: `<PRIVATE_BRIDGE_ORIGIN>`
- Connector IDs and health: `<CONNECTOR_IDS_AND_STATUS>`
- Access/service-token policy IDs: `<ACCESS_POLICY_IDS>`
- TLS mode and origin verification: `<TLS_SUMMARY>`
- Public firewall ports added for Bridge: `NONE`

The Tunnel may expose only the Bridge API hostname. It must not expose Stalwart
port 25 or an administration UI.

### Stalwart and VPS baseline

- Stalwart image tag: `<STALWART_IMAGE_TAG>`
- Stalwart image digest: `<STALWART_IMAGE_DIGEST>`
- Compose SHA-256: `<STALWART_COMPOSE_SHA256>`
- Bridge image digest: `<MAIL_BRIDGE_IMAGE_DIGEST_OR_NOT_DEPLOYED>`
- Bridge Compose/config checksum: `<MAIL_BRIDGE_CONFIG_SHA256>`
- Docker network names: `<DOCKER_NETWORK_NAMES>`
- Persistent volume names and backup references: `<VOLUMES_AND_BACKUPS>`
- Firewall provider/rule IDs for 443, 465, and 993:
  `<FIREWALL_RULE_IDS>`
- Public port scan confirms 25 and 8080 closed: `<YES_NO_AND_TIMESTAMP>`
- Certificate issuer/expiry for protocol hostname: `<TLS_CERT_SUMMARY>`

Read-only server inventory command:

```bash
ssh <SSH_OPERATOR>@<VPS_HOST> \
  'docker inspect stalwart --format={{.Image}} && sha256sum /opt/stalwart/docker-compose.yml'
```

Do not put the SSH password or a command containing a password in this runbook.

## Release gate checklist

- [ ] Stable Worker version ID and matching Git commit are recorded privately.
- [ ] Dashboard and private Wrangler binding inventories match.
- [ ] D1 backup reference and restore verification are current.
- [ ] R2 retention/versioning behavior is understood.
- [ ] Queue consumers, retry settings, DLQs, and backlogs are recorded.
- [ ] Secret names are present and no secret values were captured.
- [ ] Custom domain and Email Routing targets are recorded.
- [ ] Email Sending domain and event subscriptions are healthy.
- [ ] Tunnel ingress and Access policy are recorded, or marked `NOT CREATED`.
- [ ] Stalwart image/Compose checksums and firewall state are recorded.
- [ ] MX snapshot is unchanged.
- [ ] Rollback owner has reviewed `docs/runbooks/rollback.md`.

If any required item is unknown, production deployment remains blocked.
