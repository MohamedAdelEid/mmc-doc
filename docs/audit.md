# MMC Doc security and requirements audit

## Coverage

| Area | Status | Finding and resolution |
| --- | --- | --- |
| Public docs and application boundaries | Implemented | MMC Doc continues to serve the public page at `/` and private messaging at `/messages`. Provider code and bot configuration live in the independent service. |
| Schema, identity and account lifecycle | Implemented | Two versioned migrations cover ordered history, revisions, attachments, outboxes and an external enrollment record. MMC Doc owns migrations. The operator provisions the web user. The bridge binds the external participant through a short-lived token and a preverified numeric Telegram ID. |
| Web security | Implemented | Scrypt protects credentials. Cookies are HTTP-only and use SameSite Strict, plus Secure for HTTPS. Sessions expire and revoke. Mutations validate the origin and CSRF token. Content renders as text, SQL parameters are bound, and each protected object and Pusher channel is scoped to an authorized session. |
| Shared encryption | Implemented | AES-256-GCM protects records with a random 96-bit nonce, authenticated context and versioned keys. HKDF separates attachment keys from record encryption. MMC2 uses libsodium secretstream with authenticated frames, an authenticated end frame and a verified complete SHA-256. |
| Original files and streaming | Implemented with browser and provider limits | Web and bridge stream files into encrypted private storage and verify originals on download. Web transfers support cancellation and retry. Native browser downloads provide progress. Inline media streams sequentially. Byte-range seeking and transfer resumption are outside this version. |
| Advanced web messaging and UI | Implemented | The web client supports cursor-based history, optimistic sends, copy, text forwarding, replies, edits, tombstones, reactions, pins, bookmarks, search, media and document views, and dark mode. Message text and captions use automatic text direction. The browser test covers desktop and mobile layout, literal rendering of markup, file download, and reconnect catch-up. |
| Telegram message operations | Implemented with provider limits | The bridge supports text, inbound edits, mapped replies, original document delivery, and provider-supported outbound edits and deletions. It preserves the bytes supplied by Telegram, including when those bytes are already a transformed rendition. Single-part text editing is supported. |
| Unsupported provider capabilities | Unsupported | There is no reliable conventional private bot update for inbound message deletion or reactions. Pins, bookmarks, reactions and unread markers remain web-local. The service makes no claims about read receipts, recipient delivery, typing or presence. |
| Event and delivery reliability | Implemented with conservative failure handling | Stable web IDs, database operations, provider references and per-part checkpoints deduplicate work. Shared advisory locks coordinate publishers and provider workers. Unknown provider send outcomes become uncertain and require reconciliation. |
| Runtime and production isolation | Requires separate provider and DB approval | The configured managed database account cannot create a restricted bridge user. Development uses the available shared account. Use separate, least-privilege roles and approved staging credentials before enabling live Telegram delivery and promoting either service. |

## Credential remediation

The repository history contains credential-like values associated with `DB_PASS`, `MMC_CREATE_KEY`, and `MMC_DATA_KEY` in historical revisions affecting the old authentication code and setup. Treat any value still accepted by infrastructure as compromised.

1. Identify the credential's owner and verify whether the historical value remains active through the provider's administrative interface. Keep the credential values out of issue trackers, terminal history, logs and reports.
2. Create new scoped MySQL runtime and migration principals where supported. Prepare configuration changes across both apps, validate database access, then revoke the old account or credentials. Rotate any active Pusher secret separately through its provider and redeploy all authorized publishers and channel signers together.
3. Retain the legacy content key securely for as long as historical encrypted rows in the recovery archive require it. Treat the archive AES keyring as a separate dependency from the legacy content key.
4. Rotate current application encryption by distributing the new keyring entry to both readers before selecting it as the active write key. Preserve old key IDs while live data or backups use them. Rotate the identity lookup HMAC key only through a coordinated digest migration.
5. If the repository has been shared, coordinate any history rewrite and removal of old clones after revoking the credentials. Restrict local NTFS ACLs for environment files, backups, storage and one-time enrollment files.

## Database change

The authorized remote connection was verified over TLS against the configured database name. Only the two legacy MMC Doc tables were present before reset. A table-locked authenticated backup was verified before deletion. Its confidential file resides in the ignored `.local/backups` directory. The fresh schema has both migrations, one web account, an external participant placeholder and an empty conversation. Enrollment and live outbound delivery require separate activation.

## Verification

- The encrypted legacy archive contained 9 rooms and 126 messages. A restore into a separate loopback MySQL database returned the same row counts.
- MMC Doc passed all 13 checks on MySQL 8.4 and headless Chrome. The browser exercised reconnect recovery with a simulated Pusher socket, literal markup rendering, browser downloads, responsive layout, and sign-out.
- The bridge passed all 10 checks using a separate MySQL fixture. The suite exercised both applications' AES envelope readers, encrypted files in both directions, enrollment and revocation, updates through the shared outboxes, supported edits and deletions, rate-limit retry, uncertain outcomes, and mocked Pusher fanout.
- Both production dependency audits returned zero advisories. The two environment files, generated web credential, and encrypted archive have protected Windows ACLs and are outside Git tracking.

## Production gates

Run an authorized staging Pusher connection and reconnect test. Provision a dedicated bot token and verify approved live traffic with the intended Telegram account. Grant a restricted bridge database user. Set explicit retention for linked files, revisions, tombstones and backups. Confirm security of the public web deployment, enforcement of HTTPS, configured TLS for MySQL, private storage permissions and recovery of the independent encrypted backup.


<!-- NODE_ENV=development
APP_ORIGIN=http://localhost:3847
HOST=127.0.0.1
PORT=3847
# TRUST_PROXY=loopback

DB_HOST=srv2121.hstgr.io
DB_PORT=3306
DB_NAME=u932811814_chat
DB_USER=u932811814_chat
DB_PASS="AdelSaad140150##"
# DB_TLS_CA=/path/to/mysql-ca.pem

# Generate a random 32-byte key and use canonical Base64.
MMC_ENCRYPTION_KEYS='{"v1":"YsBZKps3xcv+fuA5oim/RQKp69uiplYd46ts1n2BNL4="}'
MMC_ACTIVE_KEY=v1
# Separate random 32-byte Base64 secret, shared with the integration operator.
MMC_EXTERNAL_LOOKUP_KEY=QeMz2t+OtM6+GOvHzPsil65vRNUoOM/nh0z+V19owz0=

# Defaults to .private-storage beside server.js when unset.
# MMC_STORAGE_PATH=/path/to/private/mmc
MMC_UPLOAD_LIMIT_MIB=20
MMC_STORAGE_QUOTA_MIB=512
MMC_SESSION_HOURS=12
MMC_INTEGRATION_ENABLED=true

# All four are required in production. Omit all four for local development.
PUSHER_APP_ID=2218322
PUSHER_KEY=526f66cf5f265cf6a3bc
PUSHER_SECRET=11c97ea08762cf54d108
PUSHER_CLUSTER=eu -->
