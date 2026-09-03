# Runtime secrets

Create these files on the target host with mode `0600`; never commit their values:

- `stalwart_admin_token`: API key for the dedicated provisioning service account.
- `bridge_hmac_key`: at least 32 random bytes shared only with Cloud Mail Worker.
- `bridge_imap_password`: password for the dedicated IMAP impersonation account.
- `outbound_smtp_password`: private relay credential shared only by Stalwart and Mail Bridge.
- `cloudflared_tunnel_credentials.json`: credentials for the Bridge tunnel only.

The IMAP service account must be a normal Stalwart account with the narrowly
reviewed `impersonate` permission and the IMAP permissions required to list,
search and append messages. Readiness verifies its own login; canary acceptance
must additionally verify `target%impersonator` access to the canary mailbox.

The provisioning API key must belong to a dedicated service account. Start with
`authenticate`, `sysDomainGet`, `sysDomainQuery`, `sysAccountGet`,
`sysAccountQuery`, `sysAccountCreate`, `sysAccountUpdate`, and
`sysAccountDestroy`, then add only permissions proven necessary by the canary.
