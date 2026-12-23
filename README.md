# FreshRSS AI Connect (2.0.0)

Servio sidecar that lets an AI agent (goldnat, Claude, ChatGPT ...) **read** a self-hosted [FreshRSS](https://freshrss.org) feed reader through its Google Reader compatible API.
Free core = **17 read-only tools** (`freshrss.*`): feeds, categories, labels, entries (newest first, paging, filters for status / starred / feed / category / dates), unread and favourite lists, entry ids and counts, search over recent entries, unread counters and top feeds.
Subscribing, renaming, marking read, starring, labelling, deleting and every user / extension change belong to the Pro package (`freshrss-ai-connect-pro`, user confirmation needed there).

## Security
- Inbound: OAuth 2 + PKCE and a scope check (servio-sidecar-kit 1.2.0), per-user rate limit, binds `127.0.0.1` (put a TLS reverse proxy in front).
- Upstream: the **API password of a plain, non-admin FreshRSS user** (not its login password). FreshRSS itself decides what that user can read; feed ids overlap between users, so every feed id is checked against the account's own subscriptions first.
- The login token lives in memory only and is never returned (the 1.x `authenticate` tool that returned it is gone); the write token (`/token`), edit-tag, mark-all-as-read, subscription edit / export are never called; ids validated; feed URLs masked.

## Run
```
FRESHRSS_URL=http://127.0.0.1:8080 FRESHRSS_USER=reader FRESHRSS_API_PASSWORD=... SERVIO_PUBLIC_URL=https://your-host/sidecars/freshrss-ai-connect SERVIO_USERS_FILE=users.json node src/index.js
```
`npm test` runs the unit tests against a fake FreshRSS.
