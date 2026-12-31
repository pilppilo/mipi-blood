# One due web reminder: reference behavior

Reference specification for the first milestone. It records what MiPi does today, so that a Blood rule can be compared against it. Nothing here is implemented. Every statement was read from MiPi at `87e8fe8` and, where a test exists, checked against that test. Rows without a test say so.

The design this feeds is the [architecture proposal](architecture.md).

## Scope

In: one one-shot reminder, made in a purpose bot's conversation, whose answer stays in that conversation on the web. From the wake at its due time to one durable admission or an explainable hold.

Out: creating reminders, repeats, model calls, Telegram sends and real alarms. Two further branches are out, and named below so they are not rediscovered: a destination that can push, and a bot that was archived.

## What is fixed before the decision

| Fact | Value at `87e8fe8` |
| --- | --- |
| Reminder identity | `reminder:<id of the task that scheduled it>` |
| Request id of the only occurrence | `sched:<key of the reminder id>:0` |
| Destination | Stored when made: `{ kind: "web", conversationId }`. The web cannot push |
| Lateness | A one-shot always goes out, however late. The 15-minute late window skips repeats only |
| How it joins | As a follow-up, behind whatever runs in that conversation |
| Under Stop | Left queued. The web's Stop does not withdraw it |
| What is admitted | The formatted instruction, stamped with the delivery time, not the due time |
| Answer | The expected answer and its destination are recorded with the admission, so core judges and delivers it |
| Commit | Admission, expected answer and the task's completion land in one commit. The admission is that commit's first table write |

## One run of the send phase

1. Take one observation time, `now`. It serves everything below.
2. In a commit of its own, measure today's spend and look up where the reminder runs: its own conversation, or nowhere while its bot is archived.
3. If the bot is archived, re-check that in a second commit. A one-shot reminder parks with core under `held:<key of the reminder id>` and the task completes. Restoring the bot sends it once, marked late. Outside this slice.
4. If the conversation is gone, report it and complete. Outside this slice.
5. In the admitting commit: re-check the route, look up the request id, read the gate, then either hold or admit. A route that became archived re-runs the phase instead.

Step 2 and step 5 are separate commits. The spend figure is as measured in step 2. Pause and provider limits are read in step 5.

## Inputs at the decision

| Input | Read from | Note |
| --- | --- | --- |
| `paused` | The spend document | Set when the agent opens, from `MIPI_PAUSED` |
| `spent` | The spend document | 0 when its stored day is not today's Chicago day |
| `limit` | The spend document | Absent: no cap, never blocked |
| `providerUntil` | The provider-limit document | Latest of each entry's `resetAt`, or `at` + 5 minutes when none is known. Absent when none is later than `now` |
| `alreadyAdmitted` | Submission lookup by request id, in this conversation | An earlier admission of this occurrence |
| `now` | The phase's observation time | UTC epoch milliseconds |

## Truth table

The run cap does not appear, because the gate never reads it. `Midnight` means the next Chicago midnight plus one second.

| # | Paused | Spend at cap | Provider held | Already admitted | Reason | Result | Wake stored | Test |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | yes | any | any | no | `paused` | Hold | Midnight | `spend.test.ts` "holds every reminder kind without the model and without a notice" |
| 2 | no | yes | yes | no | `spend-cap` | Hold | Later of midnight and the provider deadline | `limits.test.ts` "uses the latest cap or provider deadline" (gate only) |
| 3 | no | yes | no | no | `spend-cap` | Hold | Midnight | `spend.test.ts` "skips a held repeat and waits a held web reminder until midnight" |
| 4 | no | no | yes | no | `provider-limit` | Hold | The provider deadline | None for a web one-shot |
| 5 | no | no | no | no | none | Admit | None. The task completes | `reminders.test.ts` "keeps a web reminder in its web conversation" |
| 6 | any | any | any | yes | Not read | Complete with no second admission | None. The task completes | None |
| 7 | no | no | no, run cap used up | no | none | Admit, and no round is charged | None. The task completes | None directly |

Pause first, then spend, then provider. A limit of 0 blocks always.

Holding does one more thing, once per reason, and never into the transcript:

- Paused: nothing is sent.
- Spend cap: one notice per Chicago day. It goes wherever the owner can be reached, the chat that wrote last or a Web Push alert with a fixed phrase. With nobody reachable, nothing is sent and the day is not marked, so later held work can still tell.
- Provider limit: one notice per limit, the same way.

## Expired facts

- A provider limit is active only while its deadline is later than `now`. An expired entry reads as inactive (`limits.test.ts`, same case as row 2).
- A spend figure from another Chicago day reads as 0. The limit stays, so a limit of 0 still blocks.
- Pause does not expire. It clears only when the agent opens with `MIPI_PAUSED` off.
- The wake is a second past midnight, so a wake exactly on time is already in the new day.
- An alarm that fires early, before a stored provider deadline, finds the hold still active and stores the same deadline again.
- Raising the cap or clearing a provider limit early does not move a stored wake. Only held bot replies are released when a cap changes.

## Cancellation

The reference has no way to cancel a reminder before it is admitted.

- The schedule tool creates and lists reminders. It cancels nothing.
- The task has an `abort` handler, and nothing in MiPi calls it.
- Archiving the bot is the only way a pending one-shot leaves the queue, and that parks it rather than dropping it.

After admission, the web's Stop leaves the input queued, and run control owns the run (`run-control.test.ts`, "keeps a reminder's run counted as a reminder's when it starts after the Stop").

So the cancellation check in the architecture proposal's coordinator step is a new capability, not preserved behavior. It needs its own decision before it is specified.

## Duplicate wakes

- The same request id finds the earlier admission, and nothing is admitted or expected twice (row 6).
- A crash before the admitting commit re-runs the phase with the same request id, and admits once.
- A crash after it leaves the task terminal, and a terminal task takes no further commit.
- No test drives a retried admission. `reminders.test.ts` restarts between creating a reminder and its due time, not around the admission.

## A late one-shot, row by row

The owner asks a purpose bot on the web at 09:00 for a reminder at 12:00 Chicago. Maintenance stops the agent from 11:30 to 14:30, and the task runs at 14:30, two and a half hours late. Lateness changes nothing for a one-shot. Only the hold differs.

| Row | At 14:30 | What follows |
| --- | --- | --- |
| 1 | Nothing sent, no notice. Wake at the next midnight | It looks again at 00:00:01. Still paused: another midnight. Unpaused by a restart at 15:00: it still waits for 00:00:01 |
| 2 | One spend notice. Wake at the later of midnight and the provider's reset | At the wake the day is new, so spend reads 0. The provider limit holds until its own reset if that is still ahead |
| 3 | One spend notice. Wake at midnight | The new day reads 0 spent. Admitted, unless something else holds |
| 4 | One notice for that limit. Wake at its reset | At the reset the limit reads inactive. Admitted, unless something else holds |
| 5 | Admitted at 14:30, behind any running turn. The task completes | The answer lands in the conversation |
| 6 | Completes. Nothing is admitted again | Nothing new |
| 7 | As row 5, with the run cap used up. No round is charged | As row 5 |

## Where the tests do not reach

The fixture set has to supply these, since no MiPi test pins them:

- A web one-shot held at a provider limit (row 4). The provider tests use a repeat or a Telegram destination.
- A retried admission or duplicate wake (row 6).
- A reminder admitted while the run cap is used up (row 7). The code never reads the cap on this path, and `spend.test.ts` asserts that no round was charged, but nothing runs a reminder under an exhausted cap.
- Pause together with the spend cap or a provider limit (row 1 with other holds). The paused test sets no other hold.
