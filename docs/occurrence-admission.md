# Occurrence identity and admission

What a due reminder occurrence is, where its identity lives, and when it becomes durable. This is the design for NUT-4. It separates what MiPi `87e8fe8` does today from what the host experiment proposes, and it depends on the accepted decisions in [Architecture and rewrite scope](architecture.md) and the reference behavior in [One due web reminder](reminder-admission.md).

Outside scope: choosing a storage engine, creation, recurrence, and the final runtime. Pre-admission cancellation is a proposed enhancement and is marked as such below; it is not part of the reference compatibility fixtures.

## Occurrence identity

One occurrence is identified by a tuple that is fixed before its first evaluation and never rewritten by a retry:

| Field | Source | Mutable and when | Effect on retry or duplicate wake |
| --- | --- | --- | --- |
| `ownerId` | Authoritative agent / Durable Object identity | No | Scopes every read and write; a different owner never resolves this occurrence |
| `botId` | The purpose bot that owns the conversation | No | Keeps one bot's occurrence out of another bot's keys and memory |
| `taskId` | Persisted task identity (MiPi `app.reminder` task record) | No | Retry resumes the same task, not a new one |
| `occurrenceIndex` | `sent` counter in the task checkpoint (0 for the first occurrence) | Only after an occurrence is accepted or skipped; the next occurrence gets the next index | A retry keeps the index it started with |
| `scheduledKey` | `sched:<reminderId>:<occurrenceIndex>` (MiPi `reminderRequest`) | No | The deduplication key at admission and at the receiver; a later occurrence has a distinct key |
| `scheduledAt` | The occurrence's due time stored in the checkpoint (`state.at`) | No for this occurrence | Lateness does not change identity |
| `conversationId` | Conversation the reminder was made in, stored in task input | No | Admission targets that conversation |
| `destination` | Delivery destination stored in task input when the reminder was made | No | Where the answer goes was decided at creation; rebinding a channel later does not redirect an admitted or pending occurrence |
| `instruction`, `zone` | Task input | No | Carried unchanged across retries |

The key `(ownerId, botId, scheduledKey)` is unique per occurrence. Two bots sharing an alarm still have distinct bot IDs and therefore distinct keys, destinations and memory scope. The request key sent downstream is the same `scheduledKey` on every attempt, including attempts after a crash; the receiver deduplicates on it. A new attempt never invents a fresh key to "get through".

Destination is immutable for the occurrence. This matches MiPi: a Telegram reminder answers in that private chat even after `/new` rebinds the chat, and a web reminder stays in its conversation (`routedDestination`). Preserving per-input destination across mixed-channel turns (NUT-27) belongs to a later workflow, not this slice.

## States

```
                     due wake
   Pending  ───────────────────────►  Evaluating
      ▲                                  │
      │ hold: store next check           │ eligible
      └──────────────────────────────────┤
                                         ▼
                                  ┌──────────────┐  (only if admission crosses
                                  │    Intent    │   a transaction boundary)
                                  └──────┬───────┘
                                         │ commit admission + queue input
                                         ▼
                                  ┌──────────────┐   ack lost   ┌──────────────┐
                                  │   Accepted   │◄─────────────│  Uncertain   │
                                  └──────┬───────┘  same key    └──────┬───────┘
                                         │ retry resolves             │ crash/timeout
                                         ▼                            └──► retry same key
                                  ┌──────────────┐
                                  │  Terminal    │ (one-shot completed; run control owns run)
                                  └──────────────┘

   Pending/Held ── cancel (proposed) ──► Canceled (terminal, no submission)
   Pending (archived bot, reference) ──► Held with core / parked one-shot
```

| State | Durable record | May submit? | Notes |
| --- | --- | --- | --- |
| Pending | Task `phase: "wait"`, `at`, `sent`, or `phase: "send"` before a decision | Only after evaluation | A wake moves wait to send; the task stays pending until accepted |
| Held | Still pending with the stored next check as the task wake | No | A hold is not a terminal state; the occurrence looks again at its stored wake |
| Canceled | Terminal marker for the occurrence (proposed) | Never | No MiPi equivalent before admission; see below |
| Intent | Durable submission intent keyed by `scheduledKey` (only when admission cannot commit atomically with dispatch) | Retry dispatch with the same key only | Requires receiver deduplication across restarts before it is enabled |
| Accepted | Admission record (input queued / submission row) under `scheduledKey`; in MiPi also expected answer and task progress in the same commit | No new submission | The durable acceptance point |
| Uncertain | Intent committed, dispatch attempted, acknowledgement unknown | Retry exactly the same key | Never treated as failure from a missing acknowledgement |
| Terminal | Task completed/aborted; for one-shot `phase` ends | No | A duplicate wake returns the prior admission and commits nothing new |

## The durable acceptance point

The acceptance point is the commit that makes the admission visible: in the reference, the admission of the input, the recorded expected answer (`expectProactive`) and the task's terminal/checkpoint change commit together under `scheduledKey`. `TaskRuntime.commit` replaces the task state in that same transaction.

- Crash before that commit: no submission exists; the task is still in its send phase; the next wake re-evaluates under the same key and can admit once.
- Crash after that commit: the task is terminal or advanced; a duplicate wake finds the existing submission by request key and admits neither a second input nor a second expected answer.
- When the experiment splits admission from dispatch (Intent), the local admission record is the acceptance point for intake. Dispatch is an effect that retries with the same key; an uncertain external outcome remains uncertain until the receiver or reconciliation answers.
- Nothing infers that an external action failed from a missing acknowledgement. The safe recovery is always retry with the same key.

### When Stop takes over

Before acceptance, the occurrence is still pending or held and can only be stopped by the host's own guard (pause, or the proposed cancellation). Once a submission is accepted, existing run control owns Stop:

- A web Stop leaves the already queued reminder input in place (reference `onAbort: "keep"`) and stops the active run; the run stays counted as a reminder's run while it starts after the Stop (`test/run-control.test.ts`).
- Stop never deletes the accepted admission or reuses its key for a new attempt. Rechecking pause or cancellation before dispatching a pending Intent is allowed; once submitted, dispatch belongs to run control.

## Read set and commit guard

Every decision reads the same minimum set. The rule receives only the derived facts; the host owns the reads.

| ID | Read | Used for | Reference timing | Proposed guard |
| --- | --- | --- | --- | --- |
| R1 | Task record: identity, phase, `at`, `sent`, terminal status | Occurrence identity, duplicate check, next occurrence | Inside admitting commit | Read-set version checked at commit |
| R2 | Existing submission for `(conversationId, scheduledKey)` | Duplicate wake returns prior admission | Inside admitting commit | Same |
| R3 | Pause switch (`Spend.paused`) | `paused` fact, outranks other holds | Inside admitting commit | Same |
| R4 | Spend doc measured for today's Chicago day | `spendBlocked`, `spendResetAt` | Measured in a commit of its own directly before the admitting commit | Either measure inside the admitting commit, or carry the measure revision into the commit guard and discard on change |
| R5 | Active provider limits | `providerUntil` | Inside admitting commit | Same |
| R6 | Bot route, archived state, conversation existence, immutable destination | Whether this occurrence runs, parks or targets its conversation | Route read in the measure commit and again inside the admitting commit | Route checked inside the admitting commit |
| R7 | Host clock and Chicago calendar | `now`, `spendResetAt`, `pauseCheckAt` | One observation time serves measure, decision, wake and message | One host-supplied snapshot; time-zone math stays in the host |

The guard is: the proposal is computed from an observed read set; the committing transaction verifies that every guarded read (R1–R6, plus the spend measure for R4) is unchanged, and if any changed it discards the proposal and repeats the decision with fresh facts. A revision counter is a harness device; in the real host the equivalent is reading the gate documents inside the admitting commit. A stale eligibility must never commit.

Facts between observation and commit are a known reference gap, not a design goal. MiPi's spend measurement commits before the admitting commit, so a spend change or pause change between the two is not guarded by the admission; pause and provider limits are read inside the admitting commit, which is stronger. The fixture set tests both the reference timing and the proposed guard, and labels the difference.

## Traces

### Simultaneous wakes

Two wakes for the same occurrence arrive together (two alarms, an alarm and a retry, or two workers). Both read pending and compute eligible. The single authoritative writer serializes the two commits. The first commits the admission and terminal state under `scheduledKey`. The second commit's guard sees R1/R2 changed (terminal or existing submission) and does not admit; it returns the prior admission. Result after recovery: one accepted input, one expected answer, no second policy or answer expectation. If the process dies before the first commit, nothing was accepted and the next wake admits once.

### Changed binding

The owner rebinds a channel, changes a bot's conversation, or archives the bot while an occurrence is pending. Identity and destination are immutable (R6): the occurrence does not silently retarget. In the reference, archiving parks a pending one-shot with core and completes it; restoring the bot sends it once under `held:<reminder>`. A binding change read between the measure commit and the admitting commit is re-read inside the admitting commit in the reference (`routeSchedule`); in the proposed design any guard change discards the proposal and re-runs the decision.

### Pause

The owner pauses MiPi between the observation and the commit. Under the reference, pause is read inside the admitting commit, so a paused occurrence is held rather than admitted, but a spend measurement from the earlier commit is still stale; the hold reason comes from `heldAsMeasured` and the wake from `heldUntil` (next Chicago midnight plus one second, `afterNextChicagoMidnight`). Under the proposed guard, any pause change in the read set discards the proposal; the re-run holds for pause and stores the new wake. The gate reader's `readProactiveHold` still reports no deadline under pause while the task's `heldUntil` returns the midnight wake; the two are recorded separately and never merged. A stored wake is a time to check again, never permission to run, so a pause cleared early does not wake before that stored time.

### Cancellation (proposed enhancement)

MiPi has no pre-admission cancellation: the schedule tool only creates and lists, nothing calls the reminder task's `abort` handler, and archiving the bot parks a one-shot rather than dropping it. The proposed enhancement adds a Canceled terminal marker for a pending occurrence. The guard rejects admission when the marker is present, a duplicate wake returns canceled with no submission, and cancelling an already accepted occurrence is not this feature: that is run control's Stop. It needs its own recorded decision and regression tests before it enters the implementation or the fixtures.

### Lost acknowledgement

A submission was sent, the receiver accepted it, but the reply was lost. The local state is Uncertain, not failed. Recovery retries with the same `scheduledKey`; the receiver's deduplication returns the earlier acceptance and creates no second turn. If the admission and dispatch share the reference commit, there is no local Uncertain window for intake; external delivery still needs its own retry or reconciliation and never promises exactly-once delivery. Once accepted, Stop belongs to run control.

### Early clearance and raised caps

A provider limit clears early, or the owner raises the spend cap, or the pause clears before midnight. Nothing re-evaluates the occurrence before the stored wake. At the stored wake the decision reads fresh facts: the occurrence may then be admitted, or held again with a new wake. The same rule applies to a one-shot already put off until midnight: raising the cap early does not wake it early.

## Acceptance scenarios

| Scenario | Expected evidence |
| --- | --- |
| Two wakes race | One admission, one accepted input; second returns prior admission |
| Process dies before commit | No admission; recovery admits once under the same key |
| Receiver accepts, acknowledgement is lost | Retry uses same key and produces no second turn |
| Owner pauses or cancels between read and commit | Stale eligibility cannot commit; decision repeats |
| Changed binding or archived bot | Occurs on immutable destination or parks per reference; no cross-binding leak |
| Two bots share an alarm | Distinct keys, destinations and memory |
| Unknown input version or invalid output | No new submission, observable error, occurrence recoverable and pending |
