# whatsapp-mcp-hermes (wa-archive)

Read-only WhatsApp history archive + MCP server, so a [Hermes Agent](https://github.com/NousResearch/hermes-agent)
can search and summarise your personal WhatsApp chats. Runs as a small container next
to the Hermes gateway; the agent talks to it over the internal Docker network via MCP —
it is not internet-facing.

Container image: `ghcr.io/extrange/whatsapp-mcp-hermes` (built by GitHub Actions on
every push to `main`; tags: `latest`, `sha-<short>`, and `v*` version tags).

## How it works

- Pairs with your account as a **linked device** (Baileys, WhatsApp Web multi-device
  protocol) via QR code — the same protocol family as WhatsApp Web itself.
- On pairing, WhatsApp pushes your **recent history** (~1 year) to the device once;
  the daemon archives it plus **every new message** into SQLite (`/store/messages.db`,
  FTS5 full-text index). Older messages can be backfilled on demand (~50 per request,
  your phone must be online) via the `request_history` tool.
- Incoming media (images/video/audio/documents) received **live** is downloaded to
  `/store/media/` automatically. History media is fetched **on demand**: `get_media`
  pulls it from the CDN the first time it is asked for (long-expired links fail with a
  clear reason). The media dir can be mounted read-only into the agent container (see
  deployment below) so its file tools can open non-image files directly.
- Messages that wait while the daemon is offline are queued by WhatsApp (up to 30 days)
  and delivered on reconnect (`messages.upsert` type `append` — both types are archived).
- Undecryptable placeholders are replaced in place when a readable copy arrives;
  deletions flag the stored row instead of dropping it; edits update the stored text.
- **Unread counts** per chat mirror the phone's badges: seeded from the pairing-time
  history sync, incremented as messages arrive, zeroed when the chat is read on any
  device (app-state sync) or via `mark_read`.
- **Identity resolution**: contacts (`contacts.upsert/update`), `lid-mapping.update`
  and history-sync `contacts[]`/`lidPnMappings` feed a `contacts` + `lid_mappings`
  store; output renders saved name → business/verified name → push name → phone number.
- **Archived-chat state** is tracked from app-state sync (`chats.upsert/update`), so
  `list_chats` can exclude archived chats like the phone's main list does.

## The one write action: `mark_read`

Everything is read-only **except** `mark_read`, which applies the chat-level
app-state mark (`chatModify { markRead: true }`) — the same mechanism as the phone's
own "Mark as read" menu action. It clears the unread badge on your devices; read state
is account-level, so senders' sides reflect it too.

Limitation: group messages ingested from history sync can lack the sender
`participant` (the synced payload omits it, and on-demand re-fetches don't restore
it), and a group mark built on someone else's message without one would be malformed —
Baileys rejects it. When the newest message can't form a valid mark, the tool falls
back to your newest message (or the newest known-sender message) as the anchor and
says so in the result; the phone may still show newer messages as unread in that case.
Every message stores its full `key_json`, so live messages never lose the sender
again, and upserts repair older rows when a richer copy arrives.

Every call is appended to `/store/audit.log` (viewable via the `get_audit_log` tool).

## MCP tools (9)

| Tool | Read-only | Purpose |
|---|---|---|
| `list_chats` | ✓ | Chats by latest activity with unread counts; archived excluded by default |
| `list_messages` | ✓ | One chat, paginated, rendered lines with resolved names |
| `search_messages` | ✓ | FTS5 full-text search across chats |
| `resolve_contact` | ✓ | Number/JID/LID/name → saved, business & push names, LID↔PN, chat state |
| `request_history` | ✓ | Ask your phone for older messages of a chat |
| `get_media` | ✓ | On-demand media fetch; inline image (≤4 MB) or read-only `/wa-media/…` path |
| `get_status` | ✓ | Connection health, last inbound, last upsert error, DB stats, re-pair flag |
| `mark_read` | — | Mark a chat read via the chat-level app-state mark (audited) |
| `get_audit_log` | ✓ | Recent `mark_read` audit entries |

## Configuration

### Environment

| Var | Default | Purpose |
|---|---|---|
| `WA_ARCHIVE_TOKEN` | *(required)* | Bearer token for the MCP endpoint |
| `WA_ARCHIVE_STORE` | `/store` | Data directory (bind mount) |
| `WA_ARCHIVE_PORT` | `8787` | HTTP port (container-internal) |
| `WA_ARCHIVE_PAIR_PHONE` | — | If set, logs an 8-digit pairing code instead of relying on the QR scan (WhatsApp → Linked devices → Link with phone number) |
| `WA_ARCHIVE_DEVICE_NAME` | `Hermes Archive` | Linked-device name shown on your phone |
| `WA_MEDIA_MAX_MB` | `25` | Skip media downloads larger than this |
| `WA_WATCHDOG_SILENCE_HOURS` | `48` | Force a socket reconnect after this long with no inbound messages (zombie-session heuristic; `0` disables) |
| `WA_DEBUG_EVENTS` | — | Comma-separated Baileys event names to log raw payloads for (e.g. `chats.update,contacts.upsert,lid-mapping.update,messaging-history.set`) |

### Hermes integration

The agent registers this container as an MCP server (`config.yaml`):

```yaml
mcp_servers:
  whatsapp:
    url: http://wa-archive:8787/mcp
    headers:
      Authorization: "Bearer ${env:WA_ARCHIVE_TOKEN}"
```

The token lives in the stack's untracked `.env` and is injected into both containers
by compose; Hermes resolves `${env:WA_ARCHIVE_TOKEN}` from its process environment.

### Deployment (compose sidecar)

Reference the published image and bind-mount the store (plus an optional read-only
media mount into the agent container):

```yaml
services:
  wa-archive:
    image: ghcr.io/extrange/whatsapp-mcp-hermes:latest
    restart: always
    user: "1000:1000"
    environment:
      TZ: Asia/Singapore
      WA_ARCHIVE_TOKEN: ${WA_ARCHIVE_TOKEN}
    volumes:
      - ./data/wa-archive:/store
    networks:
      - link-wa-archive-hermes-agent-xiaoyun

  # in the agent service:
  # volumes:
  #   - ./data/wa-archive/media:/wa-media:ro
```

## Operations runbook

```bash
# First-time pairing
docker compose up -d wa-archive
docker compose logs -f wa-archive        # QR code prints here
# Scan with the phone: WhatsApp → Settings → Linked Devices → Link a device
# (or open <store>/qr.png — it refreshes until paired)
# Wait a few minutes for the initial history sync, then ask the agent
# "list my WhatsApp chats".

# Health check from inside the network
docker exec <agent-container> node -e \
  "fetch('http://wa-archive:8787/healthz').then(r=>r.json()).then(console.log)"

# Re-pairing (session logged out / device unlinked / phone offline >14 days)
# The daemon re-emits <store>/qr.png automatically; scan again.
# get_status reports qr_pending: true when a scan is needed.

# Full reset (fresh pairing, drops archive)
docker compose stop wa-archive
rm -rf <host-store-dir>   # session creds + DB + media
docker compose up -d wa-archive
```

## Security notes

- The store contains **full session credentials** (`auth/`) and your message archive.
  Keep it untracked, `0700`, and unpublished.
- The MCP endpoint requires the bearer token on every request; `/healthz` is
  unauthenticated but container-internal only.
- The daemon never marks itself online (`markOnlineOnConnect: false`) so your phone
  keeps its notifications.
- **Unofficial protocol caveat**: WhatsApp does not officially support third-party
  clients. A passive linked device carries a small risk of account restriction.
  If anything looks wrong: unlink the device (WhatsApp → Settings → Linked Devices)
  — that kills this integration instantly.

## Development

```bash
devenv shell                                   # nix dev shell (hooks + node 24)
npm ci                                         # deps (typescript + @types are dev deps)
npm run build                                  # tsc -> dist/
WA_ARCHIVE_TOKEN=dev WA_ARCHIVE_STORE=/tmp/wa-dev npm start
npm test                                       # tsc + node:test suite (also a hook)
```

Pure JID/mark logic lives in `lib/jids.ts` (dependency-free); store behaviour
is tested against temp-dir SQLite stores via `openStore(storeDir)`. CI runs the
hooks via `devenv test` (`extrange/actions` reusable workflow): whitespace/EOL/
YAML/JSON/large-file checks, actionlint, gitleaks/detect-private-keys,
`tsc --noEmit`, and the test suite. Dependency updates are managed by Renovate
(`extrange/renovate-config:all`, branch automerge gated on that CI — so a
breaking update never reaches main without the suite going red first).

## Dev notes

- Node ≥22, ESM, TypeScript (strict; `tsc` compiles `index.ts` + `lib/` +
  `tests/` to `dist/`). Dependencies: `baileys` (protocol), `better-sqlite3`
  (store; pinned to `^12.11.1` to satisfy Baileys' optional peer range),
  `@modelcontextprotocol/sdk` (stateless streamable HTTP), `zod`,
  `qrcode`/`qrcode-terminal` (pairing).
- Message handling must treat `messages.upsert` types `notify` **and** `append`
  identically for archiving — `append` carries the offline backlog; Baileys' own doc
  examples that drop non-`notify` events would silently lose it.
- Store upserts on `(chat_jid, id)` so decrypted copies replace `CIPHERTEXT`
  placeholders; edits replace text via `messages.update`; REVOKE protocol messages
  flag rows deleted.
- The proto enums live under their parent types (`proto.Message.ProtocolMessage.Type`,
  not a top-level `proto.ProtocolMessage`) — verify against the installed Baileys
  version before touching them.
