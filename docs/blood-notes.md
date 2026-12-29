# Blood language notes (v0.0.26)

Study notes taken before planning the MiPi port. Source: the skill bundled with the
toolchain (`~/.blood/toolchains/v0.0.26/share/skill/`: `SKILL.md`, `references/{language,errors,traps,packages}.md`,
`examples/`) and `blood guide <topic>`. Blood is pre-alpha; everything here is pinned to `0.0.26`.

## The shape of the language

- Compiled (LLVM) general-purpose language, no GC, no runtime. Targets: native
  (macOS arm64, Linux x86-64-v3, Linux arm64) and WebAssembly (`wasm32-unknown-unknown`
  freestanding, `wasm32-wasip1` with stdio/wasi). Built on Clang 16+.
- A program is `.blood` files in a package (`package.blood` manifest, optional
  `workspace.blood`). The compiler is store-backed: verdicts live in a user cache
  (`~/.blood/toolchains/...` → per-project cache in `~/.cache/blood`), `blood load DIR` binds a checkout.
- **No imports.** `namespace a.b` at the top of a file applies to the rest of the file; other
  files' public items are reached by qualified path (`std.text.join`, `shop.cart.add`).
  `@prelude` items resolve bare: `Vec`, `Box`, `Option`, `Result`, `Map`, `Set`, `Ordering`,
  `Copy`, `Eq`, `Shared`, `Mutex`, `Atomic`, `NotFound`...
- `//` line comments and `///` docs only (`/* */` refused). One statement per line; `;` optional.
- **Visibility**: `pub` exported, `priv` hidden; bare top-level items are still public today
  but the planned rule flips them to package-private, so write `pub`/`priv` explicitly.

## Cheat sheet (the parts that surprise people from TS/JS)

| Write | Not |
|---|---|
| `pub fn`, `pub struct`, `priv fn` | bare new items |
| `let i: u64 = 0; i += 1` | `let mut i` (`let` is mutable by default) |
| `fn bump(mut n: u64)` called `bump(mut n)`; dot calls `v.push(x)` supply `mut` themselves | `f(x)` for mut/move params |
| `@derive(Copy)` on a struct/enum to make it bitwise-copyable | `copy struct` |
| `loop (i: u64 = 0, acc: u64 = 0) { ... continue(i + 1, acc + i) }` | `recur(..)` / fallthrough |
| `fn f(x: T) -> U needs { S } fails { E } { ... }` | needs/fails after the return type |
| `.Some(x)`, `.None`, `.Ok(x)`, `.Err(e)`; `if x is .Some(v)`; `let .Some(v) = x else { return }` | `Option.Some { value: x }`, 2-arm matches for bools |
| `f()?`, `f() ?? v`, `f() catch { E { .. } => v }` | try/catch statements |
| `fail TooBig { n: 1 }` with `fails { TooBig }` | exceptions |
| `"hi $name (${u.age + 1})"`, `s.push(t)`, `std.text.join(xs, ",")` | `+` on strings, `$u.age` (needs `${...}`) |
| `for i in 0..n`, `1..=n`, `for x in xs`, `for x in mut xs` | typed binders, range patterns |
| `xs.filter { x => x.ok }`, `A -> B` (closure type) | `\|x\| ...`, `\|A\| -> B` |
| `x.to_u64()`, `x.to_i64()`, `min(a, b)` | `as`, `u64::MAX` (write `std.u64.MAX`) |
| `'\n'`, `x + 1`, `[]`, `Map.new()` | `10u8`, `Vec.new<T>()` when inferred |
| `[]` builds an empty typed `Vec`; `Vec.filled(n, 0)` | `Vec.new<T>()` when type is inferable |
| `s.len()`, `v.len()` | `s.len` (field form still parses, deprecated) |
| `v[i]` traps; `v.get(i)?` clones or fails; `v.get_view(i)` borrows (`Option<view T>`) | `v.get(i)?` for normal absence |

Types: `u8 u16 u32 u64 i8..i64 f32 f64 bool u32(char) str`; **no usize/isize** — lengths are `u64`.
Tuples `(a, b)` with `.0`/`.1`. Arrays `[T; N]`; slices `[T]` (borrowed); `Vec<T>`;
`Box<T>` (8-byte heap pointer); `str` (24 bytes, ≤23 inline); `std.bytes.Bytes` growable byte buffer.

Structs: fields can have defaults, `Row { n: 5, ..old }` copies the rest. Enums: variants with
positional fields (`.Pt(3, 4)`), single named field (Rule P′: `.Some(x)`), multi-field named
(`.Note { tag: "ok", score: 1 }`), unit (`.None`). `match` must be exhaustive; `is` tests a pattern
and binds; guards allowed (`pat if cond` — must be pure/read-only).

Generics: `<T>` on fns/types/traits; bounds `T: std.Ord + std.Copy`. **No trait objects** (`dyn` is
refused) — polymorphism is enums + `<T: Trait>` + `impl`. `@derive(...)` writes impls:
`Copy, Eq, Ord, Hash, Show, Default, std.Json, cli.Command, bind.Pack, abi.C, abi.Metal, std.Draw, std.SoA`.
`==`/`!=` need `Eq`; `< <= > >=` need `Ord`; no other operator overloading. No `as` casts.

Strings: `"$name ${expr}"` interpolation, `r"..."` raw, `"""` blocks (dedented, still interpolates),
`b"..."` byte literals, `'a'` ASCII char literals typed by their slot.

Numbers: `/` truncates toward zero; `+ - *` overflow-checked in dev **and** release
(`@overflow(wrap)` opts into wrapping for those ops; `/`, `%`, shifts stay checked);
no implicit int widening in arithmetic (only comparisons and shift counts widen unsigned).

## Ownership and memory (zero-RC)

- `Vec`, `Map`, `str`, `buf<T>` are plain values; `str` ≤23 bytes inline (SSO); `Box<T>` 8B;
  `Vec` wraps one buffer. No refcounts unless you ask: `Shared<T>` (atomic RC, `linear`),
  `Channel<T>`/`Sink<T>` are for sharing across threads.
- Modes: bare parameter = read borrow; `mut` = exclusive borrow; `move` = take ownership.
  A local's last use moves it for free. `.clone()` deep-copies an owner; `.to_owned()` turns a
  view into an owner; `@derive(Copy)` types copy bitwise. Non-Copy, non-linear types are affine.
- `view T` / slices borrow and do NOT keep buffers alive (`view_escapes` refused). Strings can be
  borrowed as `view str = s[a..b]` (annotate to avoid a copy); `[T]` slices of owned data need
  `view_of()`; arena slices live only inside `provide { std.mem.Arena } { .. }`.
- `linear` types (e.g. `Shared<T>`, some file handles) must be consumed exactly once.
- `for x in xs` borrows; `for x in mut xs` mutates in place; `for x in move xs` consumes the `Vec`.
- `Map`/`Set`/`OrderedMap` are **unseeded** (not HashDoS-safe) → `std.SecureMap` for untrusted keys.
  `Map` keeps insertion order until `.remove()`; `OrderedMap` keeps it on `.remove()`.
- Clone traps: `Vec.get/filter/find/slice`, `Map.get/keys/values/entries`, `Set.items` clone;
  prefer `get_view`, `view_of()[..]`, `retain`, `for_each`, `keys_view`, `items_view`.

## Failures, services, effects

- Errors are values with rows: `fn read(...) -> str fails { std.sys.IoError, Malformed }`.
  `fail E { .. } ; ?` propagates; `??` defaults; `catch` arms match error patterns; every
  `catch` must cover the set or end `_ => ?` / `_ => v`. Errors must be structs/enums, `Discard`.
- **Anything outside the program is a service.** `needs { std.sys.Fs, std.sys.Stdio }`; tests and
  `main` supply layers with `provide { std.sys.Host } { .. }` or a fake. Service bundles:
  `std.sys.Host` = Fs, Stdio, Env, Process, Net, Unix, Dns, Poll, Signals, Tty, Random, TlsRoots, Clock.
  `std.os` (libc, args, print) is FFI and NOT in Host; use `std.sys.Stdio`, `std.sys.Env`.
  `blood maybe?` no: `main` auto-wires default layers for its `needs` (non-generic top-level `main` in root package);
  helpers must declare matching `needs`.
- Services everything else is built on: `std.sys.{Fs, Stdio, Env, Process, Net, Clock, Random, ...}`.
  Fakes for tests: `std.sys.MemFs`, `std.sys.Clock.Fixed/Test`, `std.sys.Stdio.Capture`,
  `std.sim.NetEnv`, `std.tasks.Tasks.Deterministic`. Tests are roots and may provide layers.
- Runtime traps (not catchable failures): `bounds_check`, `integer_overflow`, `division_by_zero`,
  `utf8_boundary`, `assertion_failed`, plus ownership traps. A failure of a native `main` prints
  `blood failure: <Type>` and exits 1.

## Concurrency

- Structured concurrency, not async/await: `scope`/`fork` for tasks, `all { a, b }` → tuple,
  `race`, `race_ok`, `std.tasks` (`Tasks.Deterministic`, `PoolTasks` for multi-core
  `par_map`/`par_for`/`par_for_chunks_mut`), `Channel`/`Sink`, `Mutex`, `std.sync.Shared`,
  `Atomic`, `WaitFlag`, `CancelToken`.
- On Wasm32 single-threaded (`Tasks.width() == 1`, `PoolTasks` runs inline).
- No guaranteed tail-call elimination: use `loop ... continue(..)` for bounded stack.

## Standard library and packages (what matters later)

- Everyday: `str`/`std.text` (`split`, `lines`, `trim`, `replace`, `join`, `show`, `from_utf8`),
  `std.bytes.Bytes`, `Vec`, `Map`, `Set`, `OrderedMap`, `std.num` (`parse_u64`, `min`, `max`, `clamp`),
  `std.path`, `std.json` (`@derive(std.Json)`, `encode`, `decode`, `Cursor` for streaming,
  `format_pretty`), `std.url`, `std.time`, `std.mime`, `std.rand`, `std.enc` (hex/base64),
  `std.sort`, `std.compress` (gzip/deflate/zstd), `std.mime`, `cli` (`@derive(cli.Command)`).
- Packages via `blood pkg add <name>` (offline `blood pkg search`): `http` (client/server,
  routing, OpenAPI, SSE, WebSocket; `http.tls` for HTTPS), `sql` (`sql.sqlite`/`sql.pg`),
  `bsqlite` (SQLite in Blood), `kv`, `redis`, `pg`, `log`, `metrics`, `otel`, `schedule`
  (cron/backoff), `cache`, `ratelimit`, `pool`, `regex`, `diff`, `tree_sitter`, `image`,
  `toml`, `yaml`, `csv`, `xml`, `proto`, `msgpack`, `cbor`, `semver`, `md`, `lua`, `mcp`,
  `grpc`, `quic`, `jwt`, `tls`, `crypto`, `ui`/`tui`/`terminal`, `git`, `walk`, `watch`, `verify`.
- **Unaudited crypto/TLS**: `std.crypto`, BLAKE3 `std.hash`, `bls`, `kzg`, `merkle`,
  `secp256k1`, `tls`, `jwt` — not for production.

## Tooling and tests

- `blood check` (types), `blood lint` (also `--fix`, `--dead`), `blood test` (inner loop; runs
  `test "..." { assert ... }` blocks in files and sibling `*_tests.blood`; exits 2 on zero
  matches; `--list`, `-k TEXT`, `--seeds N`, `--fuzz`, `--replay`, `--trace`, `--slowest N`),
  `blood build [ENTRY] [-o OUT] [--dev|--release] [--emit exe|dylib|cdylib|staticlib|ir] [--target TRIPLE]`,
  `blood run [--dev|--release] [ENTRY|FILE.blood] [-- ARGS...]`, `blood bench`, `blood profile`.
- Learn/inspect: `blood guide <topic>` (`overview language ownership effects bytes packages
  concurrency testing ui perf ffi style naming traps upgrading`), `blood map [PATH] [--sig|--docs|--outline]`,
  `blood show [--docs|--sig|--callers] SYM...`, `blood pkg search`, `blood pkg add --dry-run`.
- `dbg(expr)` prints to stderr (stripped in release; banned in external deps — use `std.Log`).
- Tests: `std.r#test.TempDir` for temp dirs, `MemFs`, `Clock.Fixed`; `blood test` auto-syncs the
  store after edits.

## Gaps and sharp edges to remember

- No imports; no async/await; no trait objects (`dyn`); **stored closures can't capture**
  (a closure value is `fn(T) -> R`, callbacks passed straight to calls `A -> B` can capture);
  no exceptions; no `as`; no `/* */`; `test`, `region`, `recur` are keywords; `//` comments only.
- No `Vec.first/last/iter`; `Map` has no `for` loop (`for_each`); no positional `..` in patterns.
- Unseeded maps by default; checked arithmetic everywhere; checked indexing traps.
- No guaranteed tail-call elimination; `defer` runs on structured exits, not traps.
- Closures in `if/while/match/for` headers need parentheses: `if (xs.any { x => x > 0 }) { .. }`.
- `.len()` is a method; `st.len` on `std.sys.Stat` is a field.
- `#`/`/*` comments refused; doc comments `///` above definitions only.
- `blood test` may skip untested `main()` — test what you care about.
- Wasm32 is single-threaded; `PoolTasks` inline.
- Pre-alpha: no backward compatibility before 1.0; syntax has moved every release (see `blood rewrite`).
