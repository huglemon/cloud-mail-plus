# Cloud Mail Bridge

Private integration service between Cloud Mail Worker and Stalwart 0.16.20.
It exposes HMAC-authenticated provisioning, inbound SMTP delivery, and Sent
APPEND endpoints. It also accepts authenticated Stalwart outbound SMTP on the
private Compose network and forwards exact MIME bytes to Cloud Mail's dedicated
HMAC `send-raw` endpoint. Cloudflare Tunnel is the sole HTTP ingress; port 2525
must remain unpublished and reachable only from the Compose network.

Runtime secrets are read through `*_FILE` variables from Docker secrets. Copy
`deploy/stalwart/env/mail-bridge.example.env` to the host-only `.env` file and
create the files documented in `deploy/stalwart/secrets/README.md`.
See `docs/runbooks/outbound-routing.md` for the per-recipient idempotency and
manual direct-relay fallback procedure.

```bash
pnpm install --frozen-lockfile
pnpm test
pnpm run check
```

Do not deploy until `charcoalgo.com` exists as an enabled Stalwart Domain and
the dedicated API key plus IMAP impersonation account pass the canary checks.
