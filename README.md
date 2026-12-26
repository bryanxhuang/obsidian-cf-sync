# obsidian-cf-sync

End-to-end encrypted, real-time Obsidian sync built on **Cloudflare Workers**, **SQLite Durable Objects (WebSocket Hibernation)**, **Cloudflare R2**, and **Obsidian Native Keychain (`SecretStorage`)**.

## Architecture

- **`shared/`** — Pure WebCrypto E2EE (`PBKDF2-HMAC-SHA256 600,000 iterations` → `HKDF-SHA256` subkeys → `AES-256-GCM` with `OCS1` header + AAD binding `(vaultId, fileId, blobId/revId)`), strict path validator (blocks traversal & case-insensitive `.obsidian/plugins/`), and 3-way Markdown merge (`diff-match-patch`).
- **`worker/`** — Cloudflare Worker + SQLite Durable Object (`VaultSyncDO`) with WebSocket Hibernation, constant-time Bearer token auth (`SHA-256` + `crypto.subtle.timingSafeEqual`), 30-second single-use WebSocket auth tickets, monotonic cursor catch-up (`GET /changes?since=seq`), optimistic concurrency (`409 Conflict`), version history & deleted-file recovery, and zero-buffering R2 blob streaming.
- **`plugin/`** — Mobile + Desktop Obsidian plugin (`55 KB` minified bundle, `minAppVersion: 1.11.5`) storing both the Worker Auth Token and E2EE Passphrase strictly in Obsidian Keychain (`app.secretStorage` / `SecretComponent`).

## Verification

```bash
npm run typecheck    # Strict TypeScript check across shared, worker, and plugin
npm test             # Layer 1 adversarial crypto/path/merge + Layer 2 real Miniflare Worker/DO/R2/WS tests
npm run build:plugin # Production esbuild bundle -> plugin/main.js
```

## Deploy to Cloudflare ($0/mo Free Tier)

1. Generate a strong Worker auth token (save it in your password manager):
   ```bash
   openssl rand -hex 32
   ```
2. Verify `worker/wrangler.jsonc` has your R2 bucket name (`"bucket_name": "notes"`).
3. Authenticate Wrangler and set the secret + deploy:
   ```bash
   cd worker
   npx wrangler login
   npx wrangler secret put SYNC_AUTH_TOKEN
   npx wrangler deploy
   ```
4. Copy the deployed Worker URL (`https://obsidian-cf-sync.<your-subdomain>.workers.dev`).

## Install Plugin on Desktop & Mobile

### Desktop (Mac / Windows / Linux)
1. Build the plugin (`npm run build:plugin`).
2. Copy `plugin/main.js`, `plugin/manifest.json`, and `plugin/styles.css` into:
   `<YourVault>/.obsidian/plugins/obsidian-cf-sync/`
3. Reload Obsidian and enable **Cloudflare Sync (E2EE)** under **Settings → Community plugins**.

### Mobile (iOS / Android)
1. Push this repo to GitHub (copy `plugin/main.js`, `plugin/manifest.json`, `plugin/styles.css` to a GitHub Release).
2. Install Obsidian's **BRAT** community plugin on Mobile → **Add Beta plugin** → paste your GitHub repo URL.

### First-Time Configuration (Desktop first, then Mobile)
1. Open **Settings → Cloudflare Sync (E2EE)**.
2. Enter your **Worker URL** and **Vault ID** (e.g. `vault-main`).
3. Use the two **Keychain** pickers (`SecretComponent`) to store:
   - **Worker auth token**: the `SYNC_AUTH_TOKEN` you set via `wrangler secret put`
   - **E2EE passphrase**: a strong 16+ char passphrase (identical on all devices)
4. Click **Connect & sync now**.
