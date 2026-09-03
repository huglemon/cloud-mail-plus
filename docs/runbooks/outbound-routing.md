# Stalwart → Mail Bridge outbound routing

This runbook configures authenticated `charcoalgo.com` submissions to follow:

```text
mail client → Stalwart submission → mail-bridge:2525
            → /external/send-raw → Cloudflare Email Sending + Cloud Mail Sent archive
```

The Bridge SMTP port is exposed only on the Compose `mail_internal` network. It
must never be published with a host `ports:` mapping.

## Security boundary

Three independent checks are required:

1. Stalwart submission requires user authentication and keeps
   `mustMatchSender = true`, so the authenticated mailbox must own the SMTP
   envelope sender.
2. Stalwart authenticates its private relay hop with the fixed
   `stalwart-outbound` service credential. Mail Bridge accepts only that
   credential and only configured sender domains.
3. Cloud Mail Worker verifies the Bridge HMAC and confirms the envelope sender
   is an active Cloud Mail/Stalwart-linked mailbox before sending.

The relay service identity is intentionally not a mailbox identity. The
end-user identity check belongs at Stalwart's authenticated submission stage;
the Bridge trusts only the private, authenticated Stalwart relay hop.

## Required Bridge configuration

Set these non-secret values in `deploy/stalwart/env/mail-bridge.env`:

```dotenv
CLOUD_MAIL_RAW_SEND_URL=https://mail.inwindoverseas.com/api/external/send-raw
OUTBOUND_SMTP_USERNAME=stalwart-outbound
OUTBOUND_ALLOWED_SENDER_DOMAINS=charcoalgo.com
OUTBOUND_MAX_BYTES=26214400
OUTBOUND_MAX_RECIPIENTS=50
```

Create `deploy/stalwart/secrets/outbound_smtp_password` with mode `0600`. Use
the same value in the Stalwart relay route through the mounted Docker secret
`/run/secrets/outbound_smtp_password`. Never place it in an object description,
log, command history, or committed env file.

`BRIDGE_HMAC_SECRET_FILE` continues to hold the dedicated Worker/Bridge HMAC
key. The outbound request contract is:

```text
POST /api/external/send-raw (HMAC canonical path: /external/send-raw)
Content-Type: message/rfc822
body: exact SMTP DATA MIME bytes
X-Envelope-From: one normalized sender
X-Envelope-Recipient: exactly one normalized recipient
X-Idempotency-Key: smtp:v1:<recipient-specific digest>
X-Bridge-Timestamp: epoch seconds
X-Bridge-Nonce / X-Bridge-Content-SHA256 / X-Bridge-Signature
```

For raw-send only, the HMAC canonical request adds a sixth line:
`SHA256(lowercase-envelope-from + "\\n" + lowercase-single-recipient + "\\n" + trimmed-idempotency-key)`.
The Worker normalizes these three headers before verification and uses the
verified values for delivery. Changing any envelope or idempotency header
therefore invalidates the signature.

The Worker success object may be returned directly or under `data` in the
standard result envelope.

## Stalwart objects

Use WebAdmin (Settings → MTA → Outbound) or the matching Stalwart CLI/JMAP
objects. Export the current objects before changing them.

Create an enabled Relay route named `cloud-mail-bridge`:

```text
address: mail-bridge
port: 2525
protocol: smtp
implicit TLS: false
invalid certificates: false
authentication username: stalwart-outbound
authentication secret: File /run/secrets/outbound_smtp_password
```

Keep the existing local route first. In the outbound routing strategy, select
`cloud-mail-bridge` only when the message source is authenticated, the sender
domain is `charcoalgo.com`, and the recipient is not local. Keep local delivery
and system/DSN traffic on their existing routes. Confirm the exact expression
against the installed Stalwart version before applying it; route and field
names are versioned configuration objects.

Also keep the proven direct Cloudflare SMTP relay as a route named
`cloudflare-direct-disabled`, but do not select it in the active strategy.
Record its exported object ID and the pre-change routing strategy in the change
record. Do not configure automatic failover from Bridge to direct relay: an
ambiguous Bridge/Worker result could otherwise send the same message through
both paths.

## Idempotency and SMTP result semantics

For a message with multiple `RCPT TO` values, Bridge calls Worker once per
normalized recipient. Each call uses the same exact raw MIME bytes and a stable,
recipient-specific key derived from the sender, full MIME digest, and recipient.
Cloud Mail derives a separate message-scope archive key from the normalized
sender and exact MIME digest, so concurrent recipient deliveries converge on
one Sent row while retaining independent delivery idempotency.

- A completed recipient is persisted in `outbound-ledger.json`; Stalwart retry
  does not call Worker again for it.
- An uncertain recipient is retried only with the same key. Worker either
  returns `duplicate` for a completed delivery or refuses an unknown outcome;
  it never performs a blind second Cloudflare send.
- Bridge returns SMTP `250` only after every recipient is successful or a
  confirmed duplicate.
- Temporary/unknown/in-progress outcomes return `451`, preserving the Stalwart
  queue for retry or reconciliation.
- A machine-readable `RAW_SEND_IDEMPOTENCY_CONFLICT` is permanent and maps to
  SMTP `550`; it is never retried as an ambiguous `409`.
- Permanent policy/input failures return `5xx` and must not be retried blindly.

Bridge does not log MIME content, credentials, sender addresses, recipient
addresses, HMAC values, or idempotency keys.

## Canary verification

1. Start only the updated Compose services and confirm both Bridge health and
   `mail-bridge:2525` reachability from the Stalwart container.
2. Send from one canary `@charcoalgo.com` account to one controlled external
   recipient. Confirm one Cloudflare provider event and one Cloud Mail Sent row.
3. Send one message to two controlled recipients. Confirm two Worker deliveries
   with different idempotency keys and identical MIME hashes.
4. Interrupt the second Worker response once, then allow Stalwart to retry.
   Confirm the first recipient is not sent again and the second uses the same
   idempotency key.
5. Confirm an unauthenticated client, a sender outside the allowed domain, a
   sender/authentication mismatch, and an oversized message are rejected.
6. Check SPF, DKIM and DMARC at Gmail and Outlook canaries before expanding.

## Manual rollback

Do not change MX records. Pause expansion, inspect the Bridge outbound ledger
and Worker delivery state, and reconcile every `UNCERTAIN` recipient first.
Then update only the Stalwart route strategy to select the recorded
`cloudflare-direct-disabled` route for authenticated `charcoalgo.com` external
mail. Send one canary and record that OKKI/IMAP Sent archival in Cloud Mail is
temporarily incomplete while direct relay is active.

After recovery, reconcile missing archives before switching the strategy back
to `cloud-mail-bridge`. Never synthesize Sent entries for recipients whose
delivery outcome is still unknown.
