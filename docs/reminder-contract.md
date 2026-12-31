# Reminder decision contract and fixture format

The typed contract between the host and the pure reminder-eligibility decision, and the versioned JSONL format that carries its cases. This is the design for NUT-5. It implements ADR-002 from [Architecture and rewrite scope](architecture.md) and supplies the inputs that NUT-9 (fixture generation from pinned MiPi `87e8fe8`) and NUT-10 (differential runner) consume.

The contract holds only what a pure rule needs. Storage shapes, wire protocols, notices and sending stay in the host.

## Version

`version` is the integer `1`. Every record, input or output, carries it. A record with any other value, or a non-integer value, is rejected with `unknown_version` before any field is read; nothing is submitted.

## Fixture envelope

One JSON object per line (JSONL, LF line endings, UTF-8, no trailing whitespace). Synthetic identifiers only; never message content, credentials or private transcripts.

```json
{
  "caseId": "row-2-overlap-spend-provider",
  "version": 1,
  "meta": {
    "correlation": {
      "ownerId": "owner-synthetic-1",
      "botId": "bot-synthetic-research",
      "taskId": "task-synthetic-7",
      "scheduledKey": "sched:rem-7:0",
      "conversationId": "conv-synthetic-2",
      "destination": "web"
    },
    "revision": 12
  },
  "facts": {
    "paused": false,
    "spendBlocked": true,
    "spendResetAt": 1767247201000,
    "providerUntil": 1767250801000,
    "now": 1767225600000,
    "pauseCheckAt": null
  }
}
```

`caseId` must be a non-empty string, unique within a fixture file, and stable across regeneration. `meta` carries correlation and the host's revision counter. It is logged by the harness for reproduction and commit guards, and is never passed to the rule: the rule input is exactly `{ "version": 1, "facts": { ... } }`. Keeping revision and correlation outside the rule is what prevents a rule from depending on storage bookkeeping. The harness validates `meta`: `correlation` has the six non-empty strings shown above, and `revision` is a non-negative safe integer; unknown envelope, `meta` or `facts` keys are `unknown_field`.

### Rule input facts

All times are UTC epoch milliseconds as safe JSON integers (an integer with absolute value at most 2^53 − 1, `Number.MAX_SAFE_INTEGER`). Fractions, strings, booleans and out-of-range numbers are rejected. All six keys are required in the canonical block; nullable deadlines are `null` when absent.

| Field | Type | Meaning | Consistency rule |
| --- | --- | --- | --- |
| `paused` | boolean | The pause switch (`MIPI_PAUSED`) is on | — |
| `spendBlocked` | boolean | Measured spend for the current Chicago day reached or exceeded the configured limit | — |
| `spendResetAt` | integer or null | A second past the next Chicago midnight, from the host | Required (`null` forbidden) when `spendBlocked` is true; forbidden when false; must be `> now` |
| `providerUntil` | integer or null | Latest active provider limit deadline, from the host; `null` when none is later than `now` | When non-null must be `> now`; a deadline `<= now` is stale and must be refreshed, not treated as absent |
| `now` | integer | Host observation time | Non-negative safe integer; one observation serves measure, decision, wake and message |
| `pauseCheckAt` | integer or null | A second past the next Chicago midnight, from the host; the pause wake | Required when `paused` is true; forbidden when false; must be `> now` |

`pauseCheckAt` is supplied by the host because time-zone calculations stay in the host (architecture, "Proposed boundaries"). The rule performs no calendar arithmetic: under pause it returns the host's `pauseCheckAt`, and under a spend hold it returns the host's `spendResetAt`. When both are needed for the reference table they have the same value, since both come from `afterNextChicagoMidnight(now)` (`src/lib/cap-day.ts`), but the contract validates them independently.

There is deliberately no run-cap or bot-run-count field. Reminder admission never consults the run cap (`heldAsMeasured`), and an unknown field inside `facts` is rejected, so the cap cannot silently enter the decision. Host tests prove the exclusion by varying the count and observing the same decision.

### Rejection

A rejected input produces one observable result and no submission:

```json
{ "caseId": "bad-stale-spend-reset", "version": 1, "status": "rejected", "error": "stale_spend_reset", "refreshRequired": true, "submit": false }
```

| Error code | When | `refreshRequired` |
| --- | --- | --- |
| `malformed_json` | Line is not a JSON object | false |
| `unknown_version` | `version` is not integer `1` | false |
| `unknown_field` | Unknown key in the envelope or in `facts` | false |
| `missing_field` | Required key absent | false |
| `wrong_type` | Field present with the wrong JSON type | false |
| `unsafe_integer` | Number is not a safe integer (fraction or outside ±(2^53 − 1)) | false |
| `out_of_range` | A time or revision is negative | false |
| `missing_spend_reset` | `spendBlocked` true and `spendResetAt` null | false |
| `unexpected_spend_reset` | `spendBlocked` false and `spendResetAt` non-null | false |
| `missing_pause_check` | `paused` true and `pauseCheckAt` null | false |
| `unexpected_pause_check` | `paused` false and `pauseCheckAt` non-null | false |
| `stale_spend_reset` | `spendResetAt <= now` | true |
| `stale_provider_until` | `providerUntil <= now` | true |
| `stale_pause_check` | `pauseCheckAt <= now` | true |

`refreshRequired: true` means the host must re-read the changed fact and decide again; the stale eligibility cannot be submitted. Every rejection carries `submit: false` and no outcome; a caller that cannot surface the error must leave the occurrence pending and recoverable, never submit.

Validation order is fixed so a line with several faults reports one predictable code: parse, version, envelope fields, `facts` fields, field types (including safe integers), then consistency and staleness. The order is documented so the generator and the implementation do not diverge on fixture cases.

## Rule output

The rule takes the versioned facts and returns exactly one decision:

```json
{ "caseId": "row-2-overlap-spend-provider", "version": 1, "outcome": "hold", "reason": "spend-cap", "nextCheckAt": 1767250801000, "submit": false }
```

| Field | Type | Rule |
| --- | --- | --- |
| `version` | integer | `1`; any other value is invalid output and produces no submission |
| `caseId` | string | Echoed unchanged; used to join outputs to inputs by unique ID |
| `outcome` | `"eligible"` or `"hold"` | `eligible` proposes one submission; `hold` proposes none |
| `reason` | null, `"paused"`, `"spend-cap"`, `"provider-limit"` | `null` exactly when eligible; otherwise the highest-precedence hold |
| `nextCheckAt` | integer or null | `null` exactly when eligible; when held, a safe integer strictly greater than `now` |
| `submit` | boolean | `true` exactly when `outcome` is `eligible`; always `false` on a hold or rejection |

The decision table from [One due web reminder](reminder-admission.md), expressed over the facts:

| Facts | Outcome | Reason | Next check |
| --- | --- | --- | --- |
| `paused` true (even with other holds) | hold | `paused` | `pauseCheckAt` |
| not paused, `spendBlocked` true, `providerUntil` non-null | hold | `spend-cap` | `max(spendResetAt, providerUntil)` |
| not paused, `spendBlocked` true, `providerUntil` null | hold | `spend-cap` | `spendResetAt` |
| not paused, not spend-blocked, `providerUntil` non-null | hold | `provider-limit` | `providerUntil` |
| all clear | eligible | `null` | `null` |

### Validating reason and next-check independently

`reason` and `nextCheckAt` are validated as separate fields against the same facts, never as a merged "decision" string. The differential runner reports a reason delta and a deadline delta separately, because the two can diverge: the gate reader `readProactiveHold` reports no deadline under pause while the task's `heldUntil` returns the next Chicago midnight, and the memory pass's `backgroundHoldNow` returns only the provider deadline. A case where reasons match and deadlines differ is a deadline failure, not a pass.

Output validation rules:

- An eligible output with a non-null reason, a non-null next check, or `submit` false is invalid.
- A hold with a null reason, an unknown reason, a null or non-increasing next check, or `submit` true is invalid.
- A hold reason that disagrees with the facts' precedence (`paused` before `spend-cap` before `provider-limit`) is invalid, even if the deadline is plausible.
- An output with an unknown version, unknown fields, wrong types, or an unsafe integer is invalid, produces no submission, and is an observable error.

## Fixture files

```
fixtures/reminder-decision/v1/
  valid-inputs.jsonl     contract-valid envelopes, synthetic data only (12 cases)
  invalid-inputs.jsonl   { caseId, expectError, refreshRequired, input } per line (17 cases)
  expected.jsonl         generated from pinned MiPi 87e8fe8 by scripts/reminder_fixtures.mjs
```

`valid-inputs.jsonl` lines are canonical envelopes in the fixture format above. `invalid-inputs.jsonl` lines hold the same input shape plus the expected error and refresh flag; the input itself is either an envelope object to be parsed/validated (for structural faults) or its `{ version, facts }` body (which is what the rule adapter receives after the harness has checked the envelope). All records use synthetic IDs.

`expected.jsonl` is generated by `scripts/reminder_fixtures.mjs` (`MIPI_DIR` must name a MiPi checkout containing commit `87e8fe83ffaed193fb0f5de8f3f47ade430746ef`). The generator checks out that commit in a temporary worktree and invokes the real pinned modules, not a handwritten oracle: `measureToday` then `heldAsMeasured` for the reason, `heldUntil` for the task wake, and `readProactiveHold` plus `backgroundHoldNow` as separate observations so their deadlines are never merged with the task wake. In particular `readProactiveHold.heldUntil` is `null` under pause while `taskHeldUntil` is the next Chicago midnight plus one second. The first line is metadata with the full MiPi commit, generator name, seed and version; twelve `expected` records cover the valid inputs, and five `scenario` records cover cap equality/disabled cap, varied bot run counts, one-shot cap raised before midnight, provider cleared early, and Chicago DST rollover values. Running the generator twice must produce byte-identical output; refreshing expectations requires reviewing the diff and recording why it changed. `scripts/reminder_contract.mjs` validates the checked-in vectors and the generated expectations, including the scenario invariants.

## Differential runner

`scripts/reminder_difftest.mjs` compares a candidate with `fixtures/reminder-decision/v1/expected.jsonl` by unique `caseId`. It validates the expected side against the contract facts and the candidate against the output contract, and reports reason deltas and deadline deltas in separate lists. Every failure carries the `caseId` and the fixture revision (contract version and MiPi commit); malformed candidate lines carry their line number.

```sh
node scripts/reminder_difftest.mjs --outputs candidate.jsonl   # compare an artifact
node scripts/reminder_difftest.mjs --bin .build/reminder_cli   # feed valid-inputs.jsonl on stdin
node scripts/reminder_difftest.mjs --self-test                 # prove injected faults fail
```

The runner never writes `expected.jsonl`; refreshing expectations is out of scope. Its self-test injects a wrong deadline (reported only as a deadline delta), a wrong reason (reported only as a reason delta), a missing row, a duplicate ID, a malformed output line, a wrong version and an invalid expected decision, and requires an identical control to pass.

The Blood implementation is the pure rule in `reminders.blood` (`mipi.reminders.decide`) with no I/O or ambient time, and the separate bounded fixture adapter in `reminder_cli.blood` (`mipi.reminders.cli.main`). Build the adapter with `blood build mipi.reminders.cli.main -o .build/reminder_cli`; the runner then defaults to that binary and requires zero reason or deadline deltas across the 12 reference cases. Invalid input lines produce an observable rejection JSON line with `submit: false` and no decision.

## Valid and invalid vector coverage

The checked-in vectors under `fixtures/reminder-decision/v1/` cover:

- Every row of the decision table and each precedence pair: pause over cap and provider, cap over provider.
- Boundary times: provider deadline one millisecond ahead, exact equality with `now` (stale), midnight rollover, Chicago DST boundary values and values that look like midnight in UTC but not in Chicago.
- Consistency faults: missing reset, reset on a clear day, missing pause check, pause check on an unpaused day, expired deadlines requiring refresh.
- Encoding faults: unknown version, unknown field (including `botRunCount` and `runCap` inside `facts`), missing field, wrong type, fractional and unsafe integers, malformed JSON.
- The base valid cases stay in the accepted set; the invalid cases must each be rejected with their stated code and `submit: false`.
