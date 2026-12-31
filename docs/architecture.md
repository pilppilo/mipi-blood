# Architecture and rewrite scope

Accepted design (ADR-001 to ADR-003, 2026-12-31), checked against MiPi `87e8fe8`. The [titles pilot](titles-difftest.md) and the pure [reminder eligibility rule](../reminders.blood) with its fixture adapter exist in Blood; the recovery harness and runtime experiment are next.

## What we want to improve

An owner gives a research bot a reminder. The bot has used its daily work allowance. Two alarms arrive, the owner pauses MiPi, and the process restarts. Can we explain whether that reminder ran, why it waited, and where the answer went without reconstructing a sequence of callbacks?

Design around that question. Give each decision one owner, make its inputs explicit and test recovery at the point where a decision becomes durable. Measure progress in complete owner workflows. Counting translated files would reward moving helpers while leaving the difficult behavior untested.

The existing design already shares an agent across channels, centralizes gates and commits reply intent with settlement. Its reminder admission is also already strong. The task admits the input, records the expected answer and advances its own checkpoint in one commit, under the request id `sched:<reminder>:<occurrence>`, so a retried admission admits nothing twice. Keep those properties. Blood does not earn its place by restating them. Today a reminder spans a scheduled task, an alarm, gate documents, Pi Durable submission, answer reconciliation and potentially a channel outbox. The opportunity is to make the rules across those steps testable independently of the runtime, and the workflow simpler to explain.

## Product commitments

- One owner can work with MiPi and distinct purpose bots. Each bot retains its own identity, conversation, memory and enabled tools. A channel binding grants no additional authority.
- Web, Telegram and relay can enter the same agent. Preserve each input's destination even when inputs join a running turn. Web reads the transcript, Telegram receives a push and relay polls.
- Preserve pause, budgets, Stop, approval and untrusted-content controls. A retry cannot silently authorize a new action. Keep credentials inside the existing Vault path.
- Preserve recoverable history and pending work. A deliberate behavior change needs a recorded example, owner impact, decision and regression test. Treat implementation details and accidental quirks as reviewable.

## Proposed boundaries

Start with one application and one authoritative writer per owner. Keep the existing Durable Object as that writer for any initial integration. A native CLI is a test harness. It has no production state.

| Responsibility | Owns | Receives or returns |
| --- | --- | --- |
| Channel adapters | Authentication, parsing, retry protocol and rendering | Validated input with a stable source key and destination |
| Host coordinator | Identity and binding lookup, clock, consistent reads, transactions, alarms and recovery | Calls a decision with the minimum facts, checks freshness and commits the result |
| Blood decision functions | Rules for a specific transition, beginning with reminder eligibility | Typed facts in, outcome and reason out. No network, storage, credentials or ambient time |
| Turn runtime | Queueing, steering, cancellation, model streams and tool execution under existing checks | Stable submission key in, observed outcome out |
| Settlement and delivery | Correlating inputs to results, recording changes, transcript and delivery intent, retries | One settled outcome per input, dispatched according to its stored destination |

These are responsibilities inside the application. They need no independent services, shared event bus or new database. Add a function for a second workflow only when its rules are understood. Avoid a universal command format that exposes the entire agent state to every decision.

The host translates platform facts at the boundary. Blood never receives a Pi Durable handle or raw storage document. Keep time-zone calculations, usage measurement, provider selection and secret handling in the host. Keep the reason a measured limit blocks work in one place. If an adapter has to repeat that rule, revisit the boundary.

## First milestone — one due occurrence

Begin with an existing one-shot reminder belonging to a purpose bot with a web destination. Start at the due wake and finish at one durable submission or an explainable hold. Use a fake clock, store and turn receiver. No model call, reminder creation, recurrence, real alarm, Telegram send or production write is required. The reference behavior, row by row and against its tests, is in [One due web reminder](reminder-admission.md).

### Decision contract

The coordinator checks identity, due time, cancellation and prior submission. It refreshes usage and reads a consistent snapshot. For the first experiment use a versioned JSON-lines fixture envelope around a typed Blood function. Keep correlation and revision metadata outside the rule.

| Input fact | Meaning |
| --- | --- |
| paused | The pause switch (`MIPI_PAUSED`) is on. It is stored when the agent opens and read from there |
| spendBlocked | Measured spend for the current Chicago day reached or exceeded the configured limit. No limit means never blocked |
| spendResetAt | A second past the next Chicago midnight, from the host. Required when spend is blocked |
| providerUntil | The latest active provider limit deadline, from the host. A limit with no known reset lasts five minutes. Absent when none is later than `now` |
| now | Host observation time, UTC epoch milliseconds like both deadlines |

Reject malformed or unknown versions and inconsistent facts. Re-read expired deadlines before acting. No daily bot run count enters this function. Prove that exclusion by varying the count in the host tests.

The table states the reference behavior. A hold keeps the occurrence pending and stores the next check as the task's wake. Nothing in the reference moves a stored wake when facts change.

| Facts at observation | Outcome | Next check |
| --- | --- | --- |
| Paused, even with other holds | Hold for pause | Next Chicago midnight |
| Spend blocked and provider held | Hold for spend | Later of reset and provider deadline |
| Spend blocked alone | Hold for spend | Reset |
| Only provider held | Hold for provider | Provider deadline |
| Clear, including an exhausted bot run allowance | Eligible | Attempt durable admission |

Pause outranks the spend cap, the spend cap outranks a provider limit, and a new Chicago day clears the spent figure on read. The reason comes from `heldAsMeasured`, which never consults the run cap. The wake comes from `heldUntil`, and only that function gives pause a deadline. The heartbeat's `readProactiveHold` returns no deadline under pause, and the memory pass's `backgroundHoldNow` returns only the provider deadline. Record all three, and compare the reason and the wake separately. A deadline is a time to check again. It never grants permission to run.

The reference measures spend in a commit of its own directly before the admitting commit. One observation time serves the measure, the decision, the wake and the message. Pause and provider limits are read inside the admitting commit. The measure and the admission are therefore two commits, and facts read in the first are not guarded by the second; the fixture set includes changes between observation and commit so the difference is tested rather than assumed. [Occurrence identity and admission](occurrence-admission.md) separates what the reference does from the proposed single-commit guard.

Two branches sit outside this table and outside the first slice. Where the destination can push (Telegram), a held one-shot goes out as plain text without the model and the task completes: at the spend cap, after that day's one notice; at a provider limit, after one notice for that limit; while paused, with no notice. A reminder whose bot is archived parks with core and completes, and restoring the bot sends it once under `held:<reminder>`. Do not reuse the table for either.

The reference has no way to cancel a reminder before it is admitted. The schedule tool creates and lists, and nothing aborts the task. The cancellation check below is new, and needs its own decision before it is specified.

### Proposed changes to the reference

Each needs a recorded example, owner impact, decision and regression test before an implementation is expected to show it.

- A paused occurrence looks again once the pause clears, and keeps the midnight wake as a recovery fallback. Reference: the switch changes only when the agent opens, and a stored wake survives that restart.
- An occurrence held for a provider looks again once the limit clears early. Reference: the limit is forgotten on the provider's next success, but the stored wake stays where it was.
- Cancellation before admission. Reference: the schedule tool creates and lists, nothing calls the reminder task's `abort` handler, and archiving the bot parks a pending one-shot instead of dropping it. This is a proposed enhancement and is kept out of the compatibility fixture set until its own decision is recorded; see [Occurrence identity and admission](occurrence-admission.md).

### Commit and recovery

1. Identify the occurrence by its persisted task identity within the owner. Retain the original scheduled request key and destination across retries. A later occurrence must have a distinct key.
2. Check the task and all facts used in the decision at commit time. If any changed, discard the proposal and repeat. A revision counter is a harness device. In the real host its equivalent is reading the gate documents inside the admitting commit, as the reference does. Prove that before integration instead of assuming it.
3. On hold keep the occurrence pending. On eligibility prefer one commit that records admission and queues the input, as the reference does, with the admission before any other table write. Commit a pending submission intent and retry it with the same key only where admission crosses a boundary that cannot share a transaction. Require receiver deduplication across restarts before enabling that path.
4. After a crash, recover from committed records. A duplicate wake returns the prior admission. Recheck pause and cancellation before dispatching pending work. Once submitted, existing run control owns Stop. Never infer that an external action failed from a missing acknowledgement.

| Acceptance scenario | Evidence required |
| --- | --- |
| Two wakes race or process dies before commit | One accepted input after recovery |
| Receiver accepts, acknowledgement is lost | Retry uses the same key and produces no second turn |
| Owner pauses or cancels between read and commit | Stale eligibility cannot submit |
| Provider hold outlasts spend reset, then clears early | Correct initial deadline. The wake stays stored, and the decision uses facts read then |
| Held at the spend cap, then the owner raises the cap before midnight | No early wake. Nothing re-evaluates the occurrence until its stored time |
| Two bots share an alarm | No cross-bot key collision, destination or memory access |
| Unknown input version or invalid output | No new submission, observable error and recoverable pending task |

Log only synthetic identifiers, decision version, reason, timing and retry outcome in fixtures. Keep message content, credentials and private transcripts out of comparison artifacts.

## Sequence and stop conditions

| Stage | Deliverable | Exit condition |
| --- | --- | --- |
| 1. Reference behavior | Synthetic TS cases for the decision table and host scenarios, with source revision and reproducible expected results | Explain each expected outcome and label proposed improvements separately |
| 2. Blood and recovery harness | Typed rule, inline tests, differential runner and fake transactional host | Every table row and crash case passes, with zero unexplained differences |
| 3. Runtime experiment | Run the same cases through a freestanding Wasm export in a local Worker and native CLI | Demonstrate valid data transfer, bounded allocation, failure handling and repeatability. Compare end-to-end latency, CPU, memory and bundle size to TS including serialization |
| 4. Complete the workflow | Simulated turn through settlement, then web transcript and Telegram outbox | Restart around settlement, verify one reply intent per destination, test quiet results, failures, Stop and mixed-channel inputs |
| 5. Decide whether to expand | Review measured costs, code ownership, recovery guarantees and operational complexity | Choose the host and document the evidence before moving another capability or changing production |

An outbox can prevent duplicate intent. A remote send with an ambiguous outcome still requires a channel-specific retry or reconciliation policy. Do not promise exactly-once external delivery.

Prefer an in-process Worker integration if the experiment meets the existing application's budgets and eliminates duplicated rules. If crossing the boundary costs more than the isolated rule warrants, keep it in TypeScript and evaluate a larger coherent decision before expanding. A passing first slice proves the method, not the case for expansion. A native service would also need a proven replacement for owner serialization, persistent alarms, socket recovery, deployment and restore. A fast CLI alone cannot justify that move. See the [platform tradeoffs](capability-assessment.md).

## Beyond the first workflow

Next candidates in order are interactive admission and Stop across channels, bot work and its separate charging rules, then memory visibility and tool authorization. Each needs its own failure scenarios and compatibility decision. Keep the React app, Pi Durable, Cloudflare bindings, Vault, cryptography, extensions and existing data formats in place during the experiment. Replacing those systems, supporting a second distribution, and migrating live data require separate scope. They are excluded from this experiment, not ruled out.

Before any cutover, run both decision paths read-only against the same sanitized facts with TypeScript alone applying effects. Compare reasons, deadlines and proposed submissions. Block promotion on unexplained differences, lost work, duplicate admissions or a weaker safety check. Rehearse disabling Blood and resuming pending work with existing keys. Switch authority for one workflow at a time. If storage must change, first prove backup, restore and old-reader compatibility on a disposable copy.

## Decision record

The owner accepted ADR-001, ADR-002 and ADR-003 on 2026-12-31. They are recorded here as accepted; the first fixture and implementation work may proceed on them. A later change requires a new recorded decision, not a silent edit.

| ADR | Status | Decision | Consequence | Alternative not taken |
| --- | --- | --- | --- | --- |
| 001 | Accepted | One authoritative writer per owner. The existing Durable Object writes, and Blood never writes independently during the experiment | Comparison and reversal stay safe | A separate Blood writer with coordination, which adds a distributed failure mode |
| 002 | Accepted | Pure decisions, with effects in the host. Typed facts and an explicit time in; an outcome and reason out. The host reads, commits and sends | Rules are tested alone. The host must still prove that facts are fresh at commit | Blood calling host storage through imports, deferred because it couples every experiment to storage |
| 003 | Accepted | The first slice is one due web reminder for a purpose bot, without creation, recurrence or real model calls | Small enough to test under failure. It may be too small to justify a language boundary | Interactive admission and Stop, the next candidate, which has more states |

The runtime and deployment decision stays open until stage 5, and keeping TypeScript is a valid result. Pre-admission cancellation is not part of ADR-003; it is a proposed enhancement that needs its own decision before it enters the implementation or the compatibility fixtures.

Supporting documents for the first slice: [Occurrence identity and admission](occurrence-admission.md) (NUT-4) describes identity, states, the durable acceptance point, the read set and commit guard; [Reminder decision contract and fixture format](reminder-contract.md) (NUT-5) defines the versioned JSONL input/output contract and the checked-in valid and invalid vectors.

## Reference evidence

Use MiPi main snapshot `87e8fe8` from the local remote-tracking ref for the first fixture set. Inspect it with `git show 87e8fe8:<path>` in MiPi, independent of the checked-out branch. Record the full commit in generated fixture metadata. Refresh expected results only after reviewing differences.

- `src/agent/gates.ts`, `spend.ts` and `limits.ts` define the holds and deadlines. `test/spend.test.ts` holds the reference cases for a held reminder: a Telegram one-shot sent without the model, a web one-shot waiting for midnight and a repeat skipped, at the spend cap and while paused. `test/limits.test.ts` takes the later of two deadlines and reads an expired record as inactive. `test/daily-caps.test.ts` covers the owner's cap changes and the replies they release.
- `src/extensions/builtin/reminders/`, `src/agent/archive.ts` (`routeSchedule`, `holdReminder`) and `src/lib/cap-day.ts` cover scheduled input, routing and the Chicago day. `src/agent/alarm.ts` and `src/agent/heartbeat.ts` show how the other readers report a hold. `test/reminders.test.ts` covers destinations and reminder times and has no held case. `test/run-control.test.ts` covers Stop around a reminder's run.
- `TaskRuntime.commit` in `@earendil-works/pi-durable` 1.12.0 is the contract behind the one-commit admission: a returned state replaces the task's state in the same commit.
- The capability assessment used `a7fe40d`. The three gate files, the reminder task and their tests match across those snapshots. Scheduling approval code and reminder test inputs changed. Keep creation outside the first comparison and review those changes before adding it.
- `test/pauses.test.ts` is not about the pause switch. It covers cutting a response short to read a new message.
