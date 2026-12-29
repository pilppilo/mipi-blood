# MiPi requirements vs Blood capabilities (v0.0.26)

Step 02 of the rewrite agenda: what MiPi actually needs, what Blood has today, and where the
gaps are — before choosing an architecture. Sources: MiPi's repo at `a7fe40d`
(`wrangler.jsonc`, `package.json`, `docs/architecture.md`, source greps), and Blood `0.0.26`'s
bundled skill, `blood guide {ffi,concurrency,packages,traps}`, `blood map --sig` for
`std.*`/`std.crypto.*`/`std.hash.*`/`crypto.*`/`regex.*`, and `blood pkg search`.

> **Drift check (2026-12-29):** first written against `699af57`; refreshed after the MiPi
> checkout was fast-forwarded 86 commits to `a7fe40d`. The ported module is unaffected:
> `src/lib/titles.ts` and `test/titles.test.ts` have the same SHA-256 at both commits, so the
> titles port and its fixtures still match `origin/main`.

## 1. What MiPi is built on today

Evidence in brackets is from the MiPi checkout.

**Platform.** One Cloudflare Worker (`src/worker/index.ts`) with a static SPA asset
binding, one Durable Object class `MipiAgent` (`storage: sqlite`), and on staging a second
DO with a container (`MipiSandbox`) plus an R2 bucket (`wrangler.jsonc`, `preview_urls: false`).
No KV, no D1, no cron triggers, no Queues, no Workflows (a `Queue` grep hit is local class
names) — scheduling is the DO's own alarm (`setAlarm`, 9 refs; `blockConcurrencyWhile`,
9 refs; `ctx.storage.sql`, 88 refs; `waitUntil`, 16 refs).

**Agent runtime.** Pi Durable (`@earendil-works/pi-durable` 1.12.0) + Pi AI
(`@earendil-works/pi-ai` 1.12.0) + chord + pi-schema. `src/agent/pi/` wraps: the turn loop against the
model, tool calls, compaction, SQLite-backed state through the harness, alarms/tasks,
images. `src/agent/agent-do.ts` is the composition root; only `src/agent/pi/` imports
`@earendil-works/*` (boundary rule in `check-boundaries.ts`).

**Network surface.**
- Inbound HTTP on the Worker: `/api/sessions` (list + WebSocket upgrade), `/api/telegram`
  webhook, `/api/relay[/:key]`, `/api/health`, `/api/admin/*`, `/api/unlock`,
  `/api/conversations/*`, vault paths, push paths, browser/extension paths.
- WebSockets: 108 refs, `WebSocketPair` 4 refs — session socket for the web app and the
  computers relay (`src/extensions/optional/computers/relay.ts`, incl. `setWebSocketAutoResponse`).
- Outbound `fetch` (37 refs): model providers with streaming replies (SSE handled through
  pi-ai), Telegram Bot API, Web Push service endpoints, web fetch, MCP plugs (`mcp` clients).

**Data.** JSON wire contract (`src/protocol.ts`), JSON documents in DO SQLite, fixture
databases per release plus a startup guard that refuses data from a newer build. HTML
rewriting for `web_fetch` uses the runtime's `HTMLRewriter` (5 refs); markdown is parsed
with `markdown-it` 15.2.1 (`src/lib/markdown.ts`, 567 lines, tokens only, custom rules) and
rendered per door; Telegram HTML formatting in `src/doors/telegram/html.ts`.

**Crypto** (Web Crypto, 67 `crypto.subtle` refs): AES-256-GCM and AES-128-GCM, PBKDF2-HMAC-SHA256
(vault passphrase), HKDF-SHA256, ECDH P-256 (RFC 8291 push encryption), ECDSA P-256/ES256
(RFC 8292 VAPID), SHA-256. Argon2id only in the browser client (`src/client/passphrase-kdf.ts`,
via `@noble/hashes`); `@noble/hashes` also for hex in one extension.

**Client.** React 19 SPA (104 TS/TSX files in `src/client/`), Vite, Partysocket for the
session WebSocket, happy-dom tests; talks JSON over HTTP + WS.

**Extensions & doors.** Built-in: browser, history-search, memory, plans, reminders, vault,
web-fetch. Optional: bitwarden, cloudflare-sandbox, computers, opencode-go, plugs,
web-search. Doors: relay, telegram, web, web-push. 90 files in `src/extensions/`, 23 in
`src/doors/`; 345 TS/TSX files in `src/` in all.

**Testing & ops.** vitest with `@cloudflare/vitest-plugin` (workerd/miniflare) for
worker-side tests, plain node tests for scripts; observability traces enabled; staging lane
first on push, production by hand after backup (`docs/architecture.md`).

## 2. Blood capability snapshot (v0.0.26)

**Language/runtime.** Compiled LLVM, no GC, no runtime; native (Linux x86-64-v3/arm64,
macOS arm64) and WebAssembly. Structured concurrency (`scope`/`fork`/`all`/`race`,
`Tasks`, `PoolTasks`, channels, `Mutex`, `Shared`, atomics) — no `async/await`; I/O is
blocking calls behind services. Failures are typed rows (`fails { E }`), services are
explicit (`needs { S }` / `provide { L }`), tests provide fakes (`MemFs`, `Clock.Fixed`,
`Stdio.Capture`, `SimNet`, `Tasks.Deterministic`).

**WASM.** `wasm32-unknown-unknown` (freestanding) and `wasm32-wasip1` (stdio only),
single-threaded (`Tasks.width() == 1`, `PoolTasks` inline), SIMD128 on by default.
Exports via `@export`/`@c_fn` with C ABI (`[T]` = ptr+len; JS numerics: u32 as signed,
u64 as BigInt; refresh views after `memory.grow`); imports via `extern service` with
`--allow-undefined`; `--emit cdylib` exports `memory`. No Fs/Net/Process/Clock services on
freestanding wasm; no wasm-bindgen equivalent — host glue is hand-written.

**std (no package needed).** `std.json` (encode/decode, `@derive(std.Json)`, `Cursor`
streaming, pretty), `std.text`/`bytes`/`path`/`num`/`sort`/`enc`/`url`/`time`/`mime`/`rand`,
`std.compress` (gzip/deflate/zstd), `std.sys.*` services (Fs, Net, Stdio, Env, Process,
Clock, Random, Poll, Signals, Tty, Dns, Unix, TlsRoots) + `Host` bundle, `std.Log`,
`std.SecureMap`, `cli` (`@derive(cli.Command)`).
`std.crypto` (marked **unaudited**): AES-GCM (128/256), ChaCha20-Poly1305, HKDF (SHA-256/
384/512), HMAC, PBKDF2, Argon2, scrypt, SHA-1/256/512, SHA-3, BLAKE2b/s, Ed25519, X25519,
SipHash. **No P-256/ECDSA/ECDH/RSA.** `std.hash`: BLAKE3 (unaudited), xxh64, wyhash, fnv,
crc32/crc32c.

**First-party packages** (`blood pkg add <name>`, `.Blood` source): `http` (HTTP/1.1+2
clients/servers, routing, OpenAPI, SSE, WebSockets; needs Net), `http.tls`, `tls`, `sql` +
`bsqlite` (SQLite 3 in Blood, also from C/WASM) + `pg`, `kv` (embedded KV store; needs Fs),
`log`, `metrics`, `otel`, `schedule` (cron/backoff/jitter), `cache`, `ratelimit`, `pool`,
`regex` (pure, compiled Matcher, capture groups, optional Unicode tables), `diff`, `md`,
`html` (entities/escaping), `xml`/`toml`/`yaml`/`csv`/`proto`/`msgpack`/`cbor`/`semver`/
`mime`…, `tree_sitter` (ffi), `image`, `time` (time zones; needs Fs), `verify` (property
tests/model checking), `ui` + `ui.app` + `ui.web` (desktop/iOS/browser hosts), `tui`/
`terminal`, `git`, `walk`, `watch`, `lua`, `mcp`, `jwt`, `grpc`, `quic`, `crypto` (early
service: AES-GCM, Argon2, Ed25519, HMAC, PBKDF2), `crypto.openssl` (early, Linux ffi).
No workers/Cloudflare/websocket-only/actor package (`blood pkg search` for wasm, workers,
cloudflare: no matches).

**Tooling.** `blood check`/`lint`/`test` (inline + sibling tests, `--seeds`, `--fuzz`,
`--replay`, `--trace`, `--slowest`), `blood build [--emit exe|cdylib|staticlib|dylib|ir]
[--target …]`, `blood run`, `bench`, `profile`, `map`, `show`, `guide`, `pkg add/lock/update`,
`rewrite` for upgrades, `load`; self-hosting compiler in-repo with an AGENTS.md workflow
and ratchet CI.

## 3. Requirements × capability matrix

Legend: **yes** = supported and fits; **pkg** = needs a first-party package; **partial** =
exists with a real caveat; **gap** = missing, would need building/contributing; **host** =
needs platform glue outside Blood.

| # | MiPi need | Blood today | Verdict | Notes / what it would take |
|---|---|---|---|---|
| 1 | HTTP server, routing, webhooks, SSE, WebSocket (native or hosted) | `http` package (HTTP/1.1+2 server, routing, SSE, WS); `http.tls`; needs Net | **pkg** | Runs natively. On Workers there are no sockets to listen on, so not usable inside a Worker. |
| 2 | outbound HTTPS fetch to model/Telegram/push APIs, streaming replies | `http` client + SSE reader; `http.tls`; std Net/TLS services | **pkg** | Native: fine. On Workers (wasm) `fetch()` is a host import → the Worker JS must expose it to wasm. |
| 3 | Durable Object actor: single instance, SQLite storage, transactions, alarm, hibernatable WebSockets, `blockConcurrencyWhile` | no actor/DO equivalent; `bsqlite` + `kv` give storage, `schedule` gives timing; no hibernation or automatic concurrency guard | **gap / host** | The hardest platform fit. Either keep the DO in JS/TS and host Blood wasm inside it, or design an actor layer (storage+alarm+single-flight) in Blood — a substantial design/contribution. |
| 4 | Persistence: structured records, migrations, startup guard, backup/restore | `bsqlite` (real SQLite), `kv` (embedded), JSON over Fs; `std.json` encode/decode | **yes / pkg** | Native OK. In Workers, persistent storage is a host capability (DO storage / D1 / R2) — would come through a wasm import layer. |
| 5 | Scheduled work / reminders / daily caps | language has Clock; `schedule` pkg (cron, backoff, jitter); Clock.Test/Fixed for tests | **yes / pkg** | Policy (caps, gates) is app logic; no alarm primitive without the platform (host timer in Workers). |
| 6 | WebSocket sessions + computers relay (server side) | `http` server WS (native); on Workers, WS is host API (`WebSocketPair`, hibernation) | **pkg / host** | Native path fine; hosted path needs JS glue around wasm (or keep door in JS). |
| 7 | JSON everywhere (wire protocol, storage docs, model messages) | `std.json`: derive, encode/decode, `Cursor` streaming, pretty print | **yes** | Acting on `Value` clones; use `Cursor`/`get_view` in hot paths. |
| 8 | Text: markdown, HTML entity/escape, Telegram HTML, HTML→text | `md` pkg; `html` pkg is entities/escaping only; no `HTMLRewriter` equivalent (`tree_sitter` exists as ffi) | **partial** | `html-text.ts` (skip tags, blocks, entities) would be a hand-written tokenizer or an upstream std/pkg contribution; Telegram HTML is simple escaping. |
| 9 | Vault crypto: AES-256-GCM, PBKDF2-SHA256, HKDF-SHA256, SHA-256, AES-128-GCM | `std.crypto` has all of these (+ Argon2, scrypt, ChaCha20) | **yes, but** | `std.crypto` and `crypto` are **unaudited** (skill says not for production). MiPi's vault/web-push today rely on platform WebCrypto. Adopting Blood crypto changes the trust story — needs a decision (audit, or keep crypto in a thin host boundary). |
| 10 | Web Push: ECDH P-256, ECDSA P-256 (ES256 VAPID), HKDF-SHA256, AES-128-GCM | HKDF and AES-GCM exist; **no P-256** in `std.crypto` or `crypto` pkg (Ed25519/X25519 only). `crypto.openssl` (Linux, ffi, early) has it | **gap** | Would need P-256 ECDSA+ECDH in std.crypto (pure Blood, big contribution, needs care re: constant time), OpenSSL ffi on Linux, or the JS host's WebCrypto on Workers. Candidate upstream contribution. |
| 11 | Time zones (America/Chicago day, reminders, stamping) | `std.time`; `time` pkg (zone data from **Fs**) | **partial** | Native: fine with tzdb on disk. Workers/wasm: no Fs — embed tzdata or get "now/local day" from the host import. |
| 12 | Concurrency: actor loop, concurrent sockets, background pass, waitUntil | structured `scope`/`fork`/`all`/`race`, `Tasks`, `PoolTasks`, channels, `Mutex`/`Shared`, atomics; no async/await | **yes** | Fits the single-actor model well natively; wasm32 is single-threaded (fine for an actor). `waitUntil` is a host concept. |
| 13 | Networking glue: MCP plugs (client), web search, web fetch | `http` client, `mcp`/`mcp.stdio` pkg (early), `jsonrpc`, SSE, WS | **pkg** | — |
| 14 | Extension/tool system: profiles, `needs`-based capability model, vault policy gating | Blood's `needs`/`provide` + `caps`/`Grants` in manifests map conceptually well; dynamic tool lists built from enums/generics (no trait objects) | **partial** | A redesign, not a translation: TS is dynamic (MCP tools are runtime-described). Workable with enums/tables; needs experimentation. |
| 15 | Web client (React SPA, WS, Vite, 79 files) | `ui.web` (browser host, pure) + `ui`/`ui.web` packages; no JS/DOM interop story documented for TS interop | **partial** | Rewriting a React SPA in Blood UI is a separate, large project; keeping the React client and reusing the JSON/WS protocol is the low-risk option. |
| 16 | Cloudflare deployment: Worker fetch entry, static assets, DO bindings, R2, containers, observability | WASM cdylib can be imported into a Worker and called from JS (manual pointer/ABI glue); no Workers SDK, no binding wrappers; container/R2/assets have no Blood story | **host** | Everything platform-specific lives in a TypeScript host shell; Blood owns pure logic behind a narrow C ABI. Or deploy a native Blood server (dropping Workers). |
| 17 | Testing: unit/contract/fixture DBs, worker-environment tests | `blood test` + fakes (`MemFs`, `SimNet`, `Clock.Fixed`), fuzz/seeds, `verify` pkg; no workerd emulation (tests run native/wasm natively) | **yes / partial** | Pure logic tests are strong; "does the Worker integration work" needs the JS harness (vitest/wrangler) around the wasm host. |
| 18 | Ops: logs, metrics, traces, benchmarks | `std.Log`, `log`, `metrics`, `otel` (all early except std.Log), `blood bench`/`profile` | **partial / pkg** | Otel is early; Worker observability is platform-side. |
| 19 | Build/toolchain: reproducible builds, pinned toolchain, CI | `blood build`, pinned toolchain versions, `pkg lock`, `blood rewrite` for upgrades | **yes** | Pre-alpha: pin `0.0.26`, upgrade on schedule. |
| 20 | Language-level: dynamic tool dispatch, many `Any`-ish JSON shapes, closures with captures | generics/traits/enums, no `dyn` trait objects, stored closures can't capture, no exceptions/async | **partial** | The codebase must be shaped the Blood way (enums + tables + plain fns). Expect real redesign work, not line-for-line porting. |

## 4. Gaps worth upstream contributions (candidates, not yet filed)

1. **P-256 ECDSA + ECDH in `std.crypto`** (web-push needs it; also needed by TLS and
   common protocols). Pure Blood, needs constant-time care; or a reviewed backend again.
   → ledger candidate F-004.
2. **Workers/wasm host layer**: a documented or first-party way to call Blood wasm from a
   Worker (export/import ABI, memory views, strings, async fetch/WS bridging). Today it is
   hand-written per project.
3. **Actor/durable-state primitive**: something between `Tasks` and a full DO — single
   instance, serialized entry, storage, alarms. Could be a package rather than std.
4. **Time zones without Fs** (embedded tz data or compile-time selection) for wasm targets.
5. **HTML→text / streaming HTML rewrite** analogous to `HTMLRewriter`, for `web_fetch`.
6. Already logged: F-003 (regex/Unicode whitespace in std; pkg `regex` exists — evaluate
   first), F-001/F-002.

## 5. What the matrix already says about architecture (input for step 05)

- **Native Blood service** is the path where Blood's capabilities line up almost completely
  (HTTP+WS+TLS, SQLite/KV, time zones, structured concurrency, crypto minus P-256). What is
  lost: Workers/Durable Object platform (global edge, hibernating sockets, zero-ops),
  R2/containers, and the existing Worker auth/asset setup.
- **Blood compiled to wasm inside the current Worker** keeps the platform and lets Blood
  own pure logic and (with a hand-written host layer) more; it depends on the missing
  Workers host layer and on what a DO-hosted wasm module can practically do (no threads,
  no Fs, storage/fetch/WS through imports).
- **Full rewrite on Workers in Blood** needs the actor/storage/bindings story solved
  (gap #3) — the platform primitives simply don't exist yet; this is a contribution-sized
  project of its own.
- **Independent of architecture**: crypto (unaudited std vs WebCrypto), the P-256 gap, the
  UI rewrite question, and P-256/tz/host gaps are the decisions to take with evidence from
  the step-04 experiments.
