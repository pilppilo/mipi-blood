# Titles pilot: differential test, divergences and benchmark

MiPi's `src/lib/titles.ts` (TypeScript) versus `mipi.titles` (`titles.blood`). The point is
to prove behavioural equivalence by running both implementations on the same inputs and
comparing outputs, not by reading the code.

## Run it

```sh
blood build mipi.titles.cli.main -o .build/titles_cli   # JSON-lines driver: titles_cli.blood (titles_cli.exe on Windows)
node scripts/titles_difftest.mjs                         # compare Blood binary with the TS fixtures
node scripts/titles_difftest.mjs --regen                 # rebuild fixtures from MiPi's TS (needs MIPI_DIR)
node scripts/titles_difftest.mjs --bench                 # time both (needs MIPI_DIR)
```

Fixtures: `scripts/corpus/titles.jsonl` (inputs) and `scripts/corpus/titles.ts_expected.jsonl`
(TS results), 852 cases — 52 fixed edge cases plus 800 generated from a seeded PRNG
(mulberry32, seed 20261229) mixing words, labels, tags, quotes, Unicode spaces, combining
marks, emoji, ZWJ sequences and CJK.

`MIPI_DIR` names a MiPi checkout and is required only by `--regen` and `--bench`, which import
`src/lib/titles.ts` directly (Node 24). The comparison needs nothing but the checked-in fixtures.
With `MIPI_DIR` set, `node scripts/smoke.mjs` fails if the fixtures do not regenerate byte for
byte from that checkout ([pinned-build.md](pinned-build.md)). They did from a checkout at `0b43e24`,
whose `titles.ts` is identical at `a7fe40d` and `87e8fe8`.

## Result

| Stage | Differing cases |
|---|---|
| First run (straight port) | 87 / 852 |
| After reconciliation | 2 / 852 — both the documented UTF-16 cut divergence below |

The 87 differences were real semantic gaps, all in the port, all fixed:

1. **Unicode whitespace.** JS `\s` includes NBSP, U+1680, U+2000–U+200A, U+2028, U+2029,
   U+202F, U+205F, U+3000 and U+FEFF (BOM); Blood's `str.trim()` is ASCII-only. Fixed with
   codepoint-based helpers using the JS `\s` set everywhere MiPi uses `\s` (trim, word count,
   label spacing, `[^\S\n]`).
2. **Title edge sets.** MiPi's leading class is `^["'“‘*#\s]+` (no `”`/`’`), trailing is
   `["'”’*\s.!?:;,]+$` — my first port trimmed `”`/`’` on the left too. Fixed to match.
3. **UTF-16 code units.** MiPi measures `string.length` (UTF-16 units) against the 60 limit
   and cuts at 59 units; my first port counted code points. Fixed to count UTF-16 units.

## Remaining divergences (intentional)

- **D-1 — cut boundary.** At 59 UTF-16 units TS can split a surrogate pair. For
  `"a"*58 + "😀b"` TS returns `"a"*58 + "\ud83d…"` (a lone surrogate, invalid text); Blood
  stops before the emoji and returns `"a"*58 + "…"`. Same for 40 emoji (TS: 29 emoji + half
  a surrogate + `…`; Blood: 29 emoji + `…`). Blood `str` is always valid UTF-8, so the two
  cases in the corpus that differ are exactly these two (`#38`, `#40`), and they are the only
  reason the benchmark checksums differ.
  - Note for MiPi: this looks like a real (small) bug in `src/lib/titles.ts` — `shorten`
    can emit a title ending in an unpaired surrogate for emoji-heavy first messages or model
    replies. A TS fix would cut on grapheme/code-point boundaries (e.g. `Array.from(line)`).
- **D-2 — case folding.** JS `/i` folds a few exotic Unicode pairs (KELVIN SIGN as `k`,
  LONG S `ſ` as `s`); the port matches ASCII case-insensitively only. Not observed in the
  corpus.

## Benchmark

`cases=852`, `rounds=300` → 255,600 texts × 3 ops (`wantsTitle`, `firstTitle`, `cleanTitle`):

| Implementation | Total | Per text (3 ops) |
|---|---|---|
| TypeScript on Node 26 | 292 ms | 1,143 ns |
| Blood native binary (release) | 230 ms | 901 ns (includes process start + corpus JSON decode) |

Rough parity on this text-heavy workload; no tuning of either side.

## Missing functionality the pilot ran into

- `std` has no regex or bounded/Unicode character-class matching, and no Unicode-aware
  `trim`/whitespace predicate. Replacing MiPi's four regexes took ~120 lines of hand-written
  UTF-8 scanning in a 300-line module.
- `blood pkg search regex` shows a first-party pure package `regex 0.1.0` (compiled
  `regex.Matcher`, capture groups, optional Unicode tables via `compile_with_unicode`,
  `CompileOptions`/`Dialect`). It is not used here — the port is dependency-free, MiPi's
  `REASONING` pattern uses a backreference (`\1`) that DFA engines usually reject, and this
  pilot did not need the dependency. Worth evaluating properly in the capability assessment
  for markdown / text scanning in a real port.
