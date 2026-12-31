# MiPi in Blood

This repository explores a new architecture for [MiPi](../MiPi), a personal assistant with persistent purpose bots. The TypeScript application remains in production. Its tests and observed behavior help us identify what owners depend on. We choose boundaries here around those responsibilities.

Start with **[Architecture and rewrite scope](docs/architecture.md)**. The proposal separates decisions made in Blood from durable execution in the host. The first milestone asks when a purpose bot may act on a due reminder and what happens when the host retries.

## Status

The [titles pilot](docs/titles-difftest.md) compares three text operations across 852 cases. It establishes a way to compare implementations. Its benchmark says little about a full turn. The package entry point still runs the greeting scaffold.

The architecture decisions ADR-001 to ADR-003 are accepted; the runtime and deployment decision stays open. No production traffic or data has moved. [One due web reminder](docs/reminder-admission.md) records what MiPi does today for that reminder, so a new rule can be compared against it. [Occurrence identity and admission](docs/occurrence-admission.md) and the [reminder decision contract](docs/reminder-contract.md) define the state machine, read set, commit guard and versioned fixture vectors; the executable expected decisions are generated from pinned MiPi `87e8fe8` by `scripts/reminder_fixtures.mjs`, and the pure Blood rule (`reminders.blood`) plus fixture adapter (`reminder_cli.blood`) match all 12 reference cases with zero reason or deadline deltas through `scripts/reminder_difftest.mjs`; the recovery harness and runtime experiment are next. The [capability assessment](docs/capability-assessment.md) records the constraints behind the open deployment decision.

## Building and testing

Blood `0.0.26` is the pinned toolchain. `package.blood` names it, and any other version refuses to run. Install it from [anomalyco/blood](https://github.com/anomalyco/blood) (Clang 16+ required to build).

```sh
blood check              # type-check the package
blood test               # run the tests
blood run                # run the package's main
node scripts/smoke.mjs   # clean-checkout smoke: toolchain, check, tests, lint, every entry point, titles comparison
```

The inner loop is edit → `blood test`; finish with `blood check` and `blood lint`. On its own `blood test` proves little about the build: its tests run on the built-in VM and pass with no C compiler installed. [Reproducing pinned builds](docs/pinned-build.md) covers setup, the smoke command and CI. Blood's syntax and conventions are summarised in [`AGENTS.md`](AGENTS.md), and the full agent skill ships with the Blood toolchain.

## Contributing to Blood

Faults and gaps found while building this — a compiler diagnostic that misleads, a missing standard-library function, a surprise that contradicts the docs — are collected and reported to [anomalyco/blood](https://github.com/anomalyco/blood) upstream.

## Licence

MIT — see [LICENSE](LICENSE). MiPi is MIT-licensed too.
