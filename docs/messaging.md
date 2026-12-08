# MMC Doc messaging architecture and integration contract

With the default public inbox, the bridge creates a separate conversation for each new private Telegram sender. The web operator joins each conversation, while each contact belongs to one conversation. `GET /api/messaging/conversations` returns the signed-in operator's inbox. Conversation and attachment-upload requests carry `X-Conversation-Id` to select the thread. Pusher events prompt an inbox refresh, and each thread retains its own catch-up cursor. The enrollment controls below apply to optional private mode.

## Ownership and trust

MMC Doc serves the documentation and the private web client. Express owns web authentication, authorization and mutations. MySQL provides history and ordered change tracking. MMC Doc owns migrations. The independent integration service consumes the shared schema and private object store. It owns Telegram polling, one-time enrollment, transport retries and reconciliation. Enable outbound work after enrolling the external identity and approving live delivery.

This system uses authenticated encryption **at rest**. MMC Doc and the independent service are trusted to process plaintext in memory. Browsers receive authorized plaintext over HTTPS. Pusher receives only a private channel identifier and a high-water cursor. Administrators with deployment or decryption-key access, compromised apps or browsers, and monitored devices can access plaintext. Database operators can see account identifiers, hashes, participation, timestamps, lifecycle state, ciphertext lengths, relationships and file sizes. Storage operators see object IDs and sizes. Keep request bodies, query parameters, cookie and authorization headers, filenames, exceptions from providers, and content out of access and error logs. Avoid analytics scripts in the messaging origin.

## Schema and ERD

The normative schema is [migration 001](../sql/migrations/001_messaging.sql) and [migration 002](../sql/migrations/002_integration_enrollment.sql). Table labels below omit the `messaging_` prefix. The login rate-limit and migration ledger tables stand alone.

```mermaid
erDiagram
  USERS ||--o{ SESSIONS : starts
  USERS ||--o| PARTICIPANTS : joins
  CONVERSATIONS ||--o{ PARTICIPANTS : contains
  PARTICIPANTS ||--o{ MESSAGES : authors
  PARTICIPANTS ||--o{ ATTACHMENTS : owns
  MESSAGES ||--|{ MESSAGE_REVISIONS : records
  MESSAGES ||--o{ MESSAGES : replies_or_forwards
  MESSAGES o|--o{ ATTACHMENTS : includes
  MESSAGES ||--o{ REACTIONS : receives
  MESSAGES ||--o{ BOOKMARKS : receives
  USERS ||--o{ REACTIONS : adds
  USERS ||--o{ BOOKMARKS : adds
  USERS ||--o| EXTERNAL_IDENTITIES : represents
  USERS ||--o{ EXTERNAL_ENROLLMENTS : authorizes
  EXTERNAL_IDENTITIES ||--o{ EXTERNAL_OPERATIONS : deduplicates
  EXTERNAL_IDENTITIES ||--o{ EXTERNAL_MESSAGES : maps
  MESSAGES ||--o{ EXTERNAL_MESSAGES : maps
  MESSAGE_REVISIONS ||--o{ INTEGRATION_OUTBOX : dispatches
  MESSAGES ||--o{ REALTIME_OUTBOX : invalidates
  CONVERSATIONS ||--o{ REALTIME_OUTBOX : orders
```

The provisioning command creates the web account, external account placeholder, one conversation, and two participants in one transaction. Revisions are immutable. A delete creates a tombstone. Pinned state is shared in MMC Doc, bookmarks are per web account, and the read cursor only drives that account's unread separator. It does not create a read receipt.

The migration runner uses a MySQL advisory lock and a checksum ledger. It applies additive, restartable DDL sequentially. MySQL DDL commits independently, so an interrupted migration can be rerun. Keep applied migration checksums stable. Legacy history belongs in the separately verified archive. The bridge uses `messaging_realtime_recipients`, a definer view exposing conversation and active session UUIDs, and scoped DML on integration tables. Grant the bridge no DDL, web password hashes, session token digests, or login limits.

### Bridge database permissions

Table names below use the `messaging_` prefix. Use separate web, migration, and integration credentials in production. Keep the view definer under a maintained schema principal.

| Resource | Bridge permissions |
| --- | --- |
| `users`, `participants`, `realtime_recipients` | Read only. Limit `users` to `id`, `kind`, and `disabled_at`. |
| `conversations` | Read rows and update `sequence`. |
| `messages`, `attachments` | Read, insert, and update authorized records. |
| `message_revisions`, `external_messages`, `external_operations` | Read and insert records. |
| `external_identities`, `external_enrollments` | Read, insert and update bindings and token lifecycle. |
| `integration_outbox` | Read and update job state. MMC Doc inserts outbound jobs. |
| `realtime_outbox` | Read and insert change records. Update publication state. |

### Bridge database permissions

Use separate web, migration, and integration credentials in production. Keep the view definer under a maintained schema principal. The table names below use the `messaging_` prefix.

| Resource | Bridge permissions |
| --- | --- |
| `users`, `participants`, `realtime_recipients` | Read only. Limit `users` to `id`, `kind`, and `disabled_at`. |
| `conversations` | Read rows and update `sequence`. |
| `messages`, `attachments` | Read, insert, and update authorized records. |
| `message_revisions`, `external_messages`, `external_operations` | Read and insert records. |
| `external_identities`, `external_enrollments` | Read, insert and update bindings and token lifecycle. |
| `integration_outbox` | Read and update job state. MMC Doc inserts outbound jobs. |
| `realtime_outbox` | Read and insert change records. Update publication state. |

## Web API

All paths below are relative to `/api/messaging`. JSON returns `{ "ok": true, ... }` or `{ "ok": false, "error": "code" }` with the relevant HTTP status. Provider channel authorization has the Pusher response format. Reads require the session cookie. Mutations also require the exact configured Origin and the `X-CSRF-Token` response from `GET /session`, except initial sign-in, which checks Origin. Responses are private and non-cacheable.

| Method and path | Input and response |
| --- | --- |
| POST `/session` | JSON `username`, `password`. Sets the cookie and returns `csrf_token`. |
| GET / DELETE `/session` | Read session configuration or revoke the current session. |
| GET `/conversation/messages` | `before` (exclusive decimal cursor) and `filter` (`all`, `pinned`, `bookmarked`, `media`, `documents`). Returns ascending `messages`, next `before` or null, a snapshot `cursor`, and `read_cursor`. |
| POST `/conversation/search` | JSON `search`, optionally `before` and `filter`. A bounded scan can return an empty page with a non-null resume cursor. Search terms travel in the body. |
| GET `/conversation/changes` | `after` inclusive checkpoint. Returns current projections of changed messages, the last scanned `cursor`, and `more`. Drain pages until `more` is false. |
| PATCH `/conversation/read` | `cursor`. Advances the account's private unread checkpoint. |
| POST `/conversation/messages` | Caller-generated UUID `client_id`, `body`, optional `reply_to_id`, `attachment_ids`, or a text-only `forwarded_from_id`. Returns 201, or 200 for an identical retry. A changed request with the same ID returns 409. |
| PATCH `/conversation/messages/:message_id` | `action` plus fields. `edit` uses `body` and current numeric `revision`. `pin` and `bookmark` use boolean `enabled`. `reaction` uses `emoji`, or the empty string to remove it. `retry` requeues a safely failed outbound create. |
| DELETE `/conversation/messages/:message_id` | Own message only. Tombstones it and returns the current projection. |
| POST `/attachments` | Stream raw `application/octet-stream` with `Content-Length`. `X-File-Metadata` is URL-percent-encoded JSON containing `name`, `media_type`, `caption`, and optional lowercase SHA-256 `sha256`. The server computes SHA-256 and verifies the client claim when supplied. |
| HEAD / GET / DELETE `/attachments/:attachment_id` | Inspect authorized transfer headers, stream original bytes, or cancel an owned draft. `?preview=1` requests an allowlisted inline media response. Linked files require a visible message and conversation membership. |
| POST `/realtime/authorization` | Pusher `socket_id` and exact session `channel_name`. |

IDs are lowercase UUIDs. Treat ordering cursors as unsigned 64-bit integers serialized as decimal strings. Never advance the live cursor from a send response or a history page except the initial snapshot. The web app loads that initial snapshot, subscribes, and catches up immediately after subscription or reconnect. It retries a local send with the same payload and ID. Clock, sequence and deliveries are separate concepts.

## Shared encryption and storage

Generate independent random 32-byte keys outside MySQL. Share the versioned encryption keyring through a secret manager with authorized MMC Doc and integration processes. `MMC_ENCRYPTION_KEYS` is a JSON map from case-sensitive key ID to canonical Base64, and `MMC_ACTIVE_KEY` selects the write key. First distribute an updated keyring to every reader, then switch the active ID. Retain older keys until live rows, objects and backups requiring them have been re-encrypted or retired. The repository contains no bulk re-encryption job. The lookup HMAC key has a separate lifecycle and requires coordinated migration to change.

An encrypted value is `ASCII("MMC1:" + key_id + ":") || nonce[12] || GCM_tag[16] || ciphertext`. Use AES-256-GCM, a fresh cryptographically random 96-bit nonce per write under that key, a 128-bit authentication tag, and AAD equal to the full ASCII envelope header followed by the UTF-8 context below. JSON plaintext is encoded as UTF-8. Never use bytes or JSON from decryption until authentication succeeds.

| Value | AAD context | Plaintext |
| --- | --- | --- |
| Message revision | `message:<message UUID>:<revision>` | JSON `{"body":"…"}`, at most 8000 UTF-16 code units |
| Upload metadata | `attachment:<attachment UUID>:metadata` | JSON `{"name":"…","caption":"…","media_type":"…","sha256":"lowercase hex"}` |
| Attachment object | `attachment:<attachment UUID>:bytes` | Exact original bytes in the MMC2 streaming format below |
| Reaction | `reaction:<message UUID>:<user UUID>` | JSON `{"emoji":"…"}` |
| Web request fingerprint | `request:<message UUID>` | 32-byte digest of the canonical web request, managed by MMC Doc |
| External identity | `identity:<identity UUID>` | JSON `{"identity":"stable authorized sender identifier"}` |
| External message reference | `reference:<identity UUID>:<message UUID>:<part decimal>` | JSON `{"reference":"provider conversation/message reference"}` |

Objects live directly under `MMC_STORAGE_PATH` as `<attachment UUID>.mmc`. Write exclusively to `<attachment UUID>.mmc.part`, authenticate the stream, flush, and rename before committing `ready`. Compute SHA-256 on the original bytes. Encrypt the original filename, media type, caption and checksum. Use a safe fallback when incoming providers supply no filename. `byte_count` is the original byte length. File IDs are generated UUIDs. Content is stored without transcoding.

Reserve `staging` rows in a short transaction under the conversation lock. Count staged and ready bytes against the quota. Link ready files to their message in the transaction that creates the message and event. Unlinked canceled or 24-hour-old drafts expire. Keep linked files, tombstones, revisions and sync rows until an explicit retention policy is approved. MMC Doc accepts configured limits up to 2 GiB and three simultaneous transfers per process. Browser downloads use the native download manager for progress and cancellation. Inline media streams sequentially through a MIME allowlist. HTTP byte-range seeking and resumable uploads are outside the current protocol.

MMC2 uses libsodium secretstream with XChaCha20-Poly1305. The object starts with ASCII `MMC2:<key_id>:` followed by the 24-byte secretstream header. Derive its 32-byte key via HKDF-SHA256 from the selected keyring key, ASCII salt `MMC attachment secretstream v1`, and the UTF-8 attachment byte context as HKDF info. AAD is the ASCII MMC2 prefix including its key ID and colon, followed by the UTF-8 context. Each 64 KiB of plaintext becomes a `TAG_MESSAGE` frame with 17 bytes of overhead. The last data frame may be shorter. An empty `TAG_FINAL` frame always ends the stream. The database byte count determines the expected frame lengths, and the encrypted metadata supplies the expected SHA-256. Both readers enforce framing, verify each frame before releasing it, and retain the final plaintext frame until the final tag and complete SHA-256 pass. A late integrity failure aborts the HTTP or provider transfer. MMC1 remains the AES-256-GCM format for shared records. [libsodium secretstream](https://doc.libsodium.org/secret-key_cryptography/secretstream)

## Independent service protocol

### Identity and idempotency

1. After web provisioning, use the bridge's enrollment command with the operator-verified decimal Telegram user ID. It stores a digest of a random, expiring token bound to that identity and the external participant. The intended user submits `/start <token>` in a private bot chat. Enrollment and token consumption commit together. Use decimal user IDs with no leading zeroes. Require chat ID and sender ID to match. `/unlink` and the operator revoke command disable the binding. Reenrollment is restricted to the same identity for an existing conversation.
2. Resolve a sender with an HMAC-SHA256 digest keyed by the canonical Base64-decoded `MMC_EXTERNAL_LOOKUP_KEY`. HMAC the UTF-8 bytes of compact JSON `["identity",provider,identity]`. Use the equivalent of JavaScript `JSON.stringify` without whitespace. The digest is 32 raw bytes. Check that the external identity and backing user are active. Recheck under the conversation lock before a write. Unrecognized or revoked identities produce no message, attachment, or outbox work.
3. Compute references with HMAC over compact JSON `["reference",provider,identity,reference]`. For the future service, define `reference` as the canonical decimal chat ID and decimal provider message ID joined by a single colon. An inbound message uses part 0. A web message may have several outbound parts, starting at 0 in deterministic send order. Persist each confirmed reference and its part. Check the unique reference before accepting inbound content or applying edits. Ignore echoes that map to a web-authored message.
4. Compute an inbound operation digest with compact JSON `["operation",provider,identity,update_id]`, using the same keyed HMAC. Use a stable update identifier from the provider. Insert the digest in `messaging_external_operations` in the same transaction as the corresponding mutation. Duplicate keys acknowledge the same operation. Preserve operation and reference mappings for the entire retry horizon. A duplicate received before acknowledgement may leave a staged file to expire. It must never create a second message.

### Incoming writes

For each authorized event, validate version, shape, length, media, and policy. Stage files before the database mutation. Within the mutation:

1. Lock `messaging_conversations` by ID using `SELECT ... FOR UPDATE`. Check the current identity and membership, verify the operation digest, and resolve any existing external mapping. When a reference is already mapped, a duplicate create is a no-op. Use the authoritative mapped message for an edit or delete. Validate that the external participant authored it. A reply target must exist, be undeleted, and belong to the same conversation. If the reference cannot be resolved, save the body without linking a reply.
2. Increase the locked conversation's `sequence` by one for every visible mutation. Create with a UUID for `id` and `client_id`, the conversation and external user IDs, the new sequence as the immutable creation sequence, `revision=1` and `delivery='local'`. Write revision ciphertext. Insert the external mapping and link ready files owned by the external participant. For an edit, create the next immutable revision and update `revision` and `edited_at`. For a supported deletion signal, set `deleted_at` and clear `pinned_at`. Use SQL UTC time and configure the connection time zone to UTC.
3. Insert `messaging_realtime_outbox(conversation_id,sequence,message_id)` with the allocated change sequence. Commit it together with the message change and operation digest. Do not insert a web integration outbox row for incoming content. Return success to the upstream provider only after durable commit.

All writers use the conversation lock. Keep network, file access, and provider calls outside mutation transactions. Retry transient MySQL deadlocks before acknowledgement using the same operation digest. Do not log provider request bodies, exceptions containing content, or raw identifiers.

### Outgoing operations and retries

MMC Doc writes `message.created` to `messaging_integration_outbox` only when outbound integration is enabled and the conversation has an authorized external recipient. It records edits and deletions for previously integrated messages, including while new delivery is paused. The job and the message change commit together. The referenced revision is immutable. Files are immutable once linked. Recheck recipient authorization before each provider call. Web-local pins, bookmarks, reactions, and private read cursors create no provider operations.

Use one active dispatcher per conversation, or lease rows in sequence with the conversation lock. Claim the earliest eligible operation and block dependent operations for that message while a prior operation is incomplete. Set `status='processing'`, increase `attempts`, assign a random `lease_token` and finite `lease_until`, then commit before calling the provider. Start create operations by setting message delivery to `sending` and appending a real-time change in the same claim transaction. Process each part of a multipart send in deterministic order and checkpoint each confirmed provider reference. Never send a part already mapped.

On definitive success, confirm the same lease token, insert or verify provider mappings, mark the job `succeeded`, and advance the message's create delivery to `sent`. `sent` means acknowledged by the provider. Set `delivered` only if the transport supplies a documented delivery confirmation. If no external create has begun and a later tombstone is already committed, the worker can complete create/edit/delete without sending any content. Preserve the deletion operation in the log.

On a known transient rejection before acceptance, set `pending`, clear the lease, and schedule `available_at` with capped backoff and jitter. On a known permanent rejection, set `failed` and a stable, sanitized `error_code` such as `unsupported_file` or `provider_limit`. Mark the message `failed` only for a definitively failed create. Web retry requeues that same create job, and confirmed parts stay mapped. With a timeout, crash after an attempted call, or expired lease with an ambiguous provider outcome, set both create delivery and job status to `uncertain` and require reconciliation. The future transport may have no idempotency key for sends. Never blindly resend an uncertain part. Resume editing or deletion only after the create mapping is confirmed. External edit and delete outcomes are recorded on their own jobs, while MMC Doc retains the local revision or tombstone.

For every visible create delivery transition, use the conversation lock, allocate the next sequence, and insert a real-time outbox row in the same transaction. Failed edits or deletes have a local outcome and a separate operator-visible job outcome. They must not downgrade a previously confirmed create.

### Pusher publication and catch-up

Both applications can drain `messaging_realtime_outbox` using the same database advisory lock. The publisher resolves recipients through `messaging_realtime_recipients`, batches the highest unpublished sequence, and sends `conversation.updated` on each active session's authenticated `private-mmc-<session UUID>` channel with payload `{"cursor":"<decimal>"}`. It records success after publication. A partial failure can repeat a signal. The durable change log remains available for subsequent sessions. The view excludes revoked, expired and disabled sessions. An already in-progress publication can include the prior session channel and an opaque cursor.

There are no message bodies, attachment references, credentials, reactions, or external status details in the event. An event is a hint, not a message. Fetch ordered catch-up pages and deduplicate by cursor. MySQL retains the change log so the history snapshot and catch-up remain correct even after an outage.

### External feature limits

The web side supports text-only local forwarding, quote display, local reactions, pinning, bookmarks, and its unread cursor. Outbound replies can map to provider replies when the target external part exists. Send original-quality files as documents when the transport's media path would transform them. For inbound media, preserve the exact bytes supplied by the provider. Any changes made before the provider exposed those bytes are outside MMC Doc. Check the provider's text, caption, file-size, edit and deletion restrictions for each operation. The hosted Telegram Bot API documents a 20 MB download ceiling for `getFile` and time limits for deleting messages. Use explicit failure for unsupported operations, and never invent presence, typing, read receipts, or recipient delivery. [Telegram Bot API](https://core.telegram.org/bots/api)

The bridge needs scoped MySQL credentials, the private storage mount, the shared keyring, the lookup key, and compatible file and storage limits. Its provider token and polling settings belong to its own repository and deployment. Reconcile uncertain operations with operator review. Use the bridge's revoke command for external identities, and keep archival and retention maintenance under MMC Doc schema ownership.

### Integration acceptance checks

- Unmapped, revoked, group, or forged sender events cause no writes. Duplicate creates, duplicate incoming edit operations, and web message echoes create no extra rows.
- Interleave two independent writers and an active web client. Confirm committed order, exact cursor recovery after a broker outage, and deduplication after duplicate publication.
- Confirm multipart sends checkpoint every confirmed part, safe retries skip confirmed parts, and an uncertain response neither sends duplicates nor claims delivery.
- Verify a provider edit creates a revision, an unsupported delete stays explicit, and a revoked web session receives no new content or authorized downloads.
- Compare checksums after round-tripping text documents and binary files. Exercise media returned already transformed by the provider, limit failures, interrupted uploads, incomplete staging cleanup, and attachment access after tombstoning.
- Validate key rotation across old and new database rows and files. Inspect DB dumps, stored objects, Pusher events, reverse proxy logs, and error logs for unexpected plaintext.
