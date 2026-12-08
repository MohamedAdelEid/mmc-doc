# MMC Doc

MMC Doc serves its public, read-only documentation at `/`. The operator opens the Telegram inbox at `/messages`. Each person who messages the bot privately has a separate conversation. MMC Doc owns the database schema and publishes live change notifications through Pusher Channels.

- [Architecture, API, ERD and shared integration contract](docs/messaging.md)
- [Initial schema](sql/migrations/001_messaging.sql), [real-time view](sql/migrations/002_integration_enrollment.sql), and [multi-contact inbox](sql/migrations/003_telegram_inbox.sql)
- [Independent Telegram integration service](../telegram-integration/README.md)
- [Security and requirements audit](docs/audit.md)

## Local setup

1. Install Node.js 24 or later and MySQL 8.4. Create a database and a database account. Run `npm ci`.
2. Copy `.env.example` to `.env`. Set the MySQL connection and generate a random key with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`. Set `MMC_ENCRYPTION_KEYS` to a JSON object such as `{"v1":"<base64>"}` and `MMC_ACTIVE_KEY=v1`. Keep the key in a secret manager in production. Generate an independent key for `MMC_EXTERNAL_LOOKUP_KEY` if provisioning an external identity.
3. Run `npm run migrate` with the migration database account. For an existing database, make and verify a backup before changing the deployment. The migration runner only applies versioned schema changes.
4. Pipe a password from a protected input source into `npm run provision -- your-username`. Avoid putting the password on the command line or in shell history. The password must be 14–256 characters. Re-running the command replaces the web account credentials and revokes its sessions.
5. Run `npm start` and open `http://localhost:3847` for docs or `http://localhost:3847/messages` for messaging. A blank Pusher configuration permits local operation with explicit refresh. The connection control in the conversation refreshes pending updates.
6. To enable live updates, set all four `PUSHER_*` values for an approved Channels app. When live delivery is approved, start the bridge in public inbox mode and set `MMC_INTEGRATION_ENABLED=true`. Senders open the bot's private chat and send a message. The MMC operator opens the sender's conversation and replies from there.

## Deployment

- Run migrations once with a schema-management account before rolling out the web process. The web runtime needs only scoped DML access to its messaging tables. Use separate credentials for the independent service.
- Terminate HTTPS at a trusted reverse proxy, set `NODE_ENV=production` and `APP_ORIGIN` to the public HTTPS origin, and keep the application bound to a private interface. Set `TRUST_PROXY` only to the actual proxy address or network if forwarding trusted client IPs. Restrict MySQL and storage to trusted application hosts. For remote MySQL, configure and verify `DB_TLS_CA`.
- Mount the same private persistent storage directory on MMC Doc instances and the future worker. Restrict filesystem permissions to their service identities. Set explicit quotas and make the proxy's raw request body limit at least as large as `MMC_UPLOAD_LIMIT_MIB`. Back up MySQL, encrypted objects, and the keyring together. Never put the private directory under the web root or a static proxy mapping.
- Follow the [credential rotation procedure](docs/audit.md#credential-remediation) for any active credential previously committed to Git. Preserve the verified encrypted backup and its key version according to the approved archival policy.
- Validate public docs and the complete authenticated path on staging. Verify Pusher publication and reconnect with a real staging app, then check actual provider results after deploying the independent integration service.

## Tests

`npm test` runs the standalone tests. For the MySQL suite, set `MMC_TEST_MYSQL=1`, `DB_HOST=127.0.0.1`, and point `DB_NAME` to a **new empty** database whose name starts with `mmc_test_`. Set the remaining database connection variables and run `npm test` again. The test creates synthetic legacy records, provisions a test user, and populates the dedicated database. It does not reset or drop the database. Tests use local Pusher authorization signatures and exercise catch-up without calling a live Pusher app.

Set `MMC_TEST_BROWSER` to a locally installed Chrome or Chromium executable to include the headless browser smoke test in the MySQL suite. The browser test simulates Pusher WebSocket connections without contacting the provider.

## Legacy recovery

The legacy reset is a separate maintenance command for the explicitly confirmed legacy database only. It requires `MMC_RESET_CONFIRMED=1`, a non-production environment, exactly the approved legacy tables, and a successful table-locked encrypted backup. It is never part of startup or migrations.

Use `node scripts/export-legacy-backup.js <archive> .local/backups/legacy-restore.sql` to verify an archive and write a new SQL export under the private backup directory. Use the original keyring version and restore the SQL only into an empty, isolated recovery database. Treat the SQL export and historical key material as confidential. Keep both applications pointed at the new schema.
