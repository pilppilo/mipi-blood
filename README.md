# MiPi in Blood

This is [MiPi](../MiPi) — the always-on personal assistant that remembers your conversations, keeps track of what matters to you, and reminds you when you ask — rewritten in [Blood](https://github.com/anomalyco/blood).

MiPi itself is TypeScript on Cloudflare Workers. Blood is a young general-purpose language that compiles to native code and WebAssembly, is memory-safe, and has no garbage collector. This repository is the rewrite: the same assistant, the same behaviour, a different language under it.

> This is an experiment, not the shipping MiPi. Until a piece is ported and proven here, [the TypeScript MiPi](../MiPi) remains the source of truth — its code and its tests are the spec this rewrite follows.

## Why

- **A faster core.** Blood compiles ahead of time with no runtime and no GC, which suits the parts of MiPi that run constantly: routing, parsing, bookkeeping, the agent loop.
- **A language worth shaping.** Blood is early pre-alpha and changing quickly. Building something real in it is the best way to find what is missing or broken, and to send those findings back upstream.

## Status

Early. The repository starts from the `blood new` scaffold (`package.blood`, `main.blood`) and nothing of MiPi has been ported yet.

The intended order of work:

1. **Pilot on a small standalone tool** — one of MiPi's script CLIs (the ledger CLI or the arch-map scanner): pure logic and file IO, no Worker runtime, small blast radius.
2. **Core logic next** — pure modules ported test-first, with MiPi's own test cases rewritten in Blood as the specification.
3. **The edge last** — the Cloudflare Worker surface (Durable Objects, bindings) is the hardest fit for Blood today; the realistic end state is Blood compiled to WebAssembly for the core, called from the existing Worker, or native Blood for the standalone pieces.

## Building and testing

Blood `0.0.26` is the pinned toolchain. Install it from [anomalyco/blood](https://github.com/anomalyco/blood) (Clang 16+ required to build).

```sh
blood check      # type-check the package
blood test       # run the tests
blood run        # run the package's main
```

The inner loop is edit → `blood test`; finish with `blood check` and `blood lint`. Blood's syntax and conventions are summarised in [`AGENTS.md`](AGENTS.md), and the full agent skill ships with the Blood toolchain.

## Contributing to Blood

Faults and gaps found while building this — a compiler diagnostic that misleads, a missing standard-library function, a surprise that contradicts the docs — are collected and reported to [anomalyco/blood](https://github.com/anomalyco/blood) upstream.

## Licence

MIT — see [LICENSE](LICENSE). MiPi is MIT-licensed too.
