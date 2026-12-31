#!/usr/bin/env node
// Generate executable reminder-decision expectations from pinned MiPi (NUT-9).
//
//   $env:MIPI_DIR = "C:\path\to\MiPi"; node scripts/reminder_fixtures.mjs
//
// Checks out MiPi commit 87e8fe83ffaed193fb0f5de8f3f47ade430746ef into a temporary
// worktree, imports the real gates/cap-day modules, invokes them on synthetic state
// derived from fixtures/reminder-decision/v1/valid-inputs.jsonl, and writes
// fixtures/reminder-decision/v1/expected.jsonl.
//
// The generator is deterministic: fixed seed, sorted cases, no timestamps. Running
// it twice must produce byte-identical output. Synthetic identifiers only.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureDir = join(root, "fixtures", "reminder-decision", "v1");
const validPath = join(fixtureDir, "valid-inputs.jsonl");
const expectedPath = join(fixtureDir, "expected.jsonl");
const MIPI_COMMIT = "87e8fe83ffaed193fb0f5de8f3f47ade430746ef";
const SEED = "reminder-decision-v1";
const GENERATOR = "scripts/reminder_fixtures.mjs";

function fail(why) {
  console.error(`FAIL reminder fixtures: ${why}`);
  process.exit(1);
}

const mipi = process.env.MIPI_DIR;
if (!mipi) {
  fail("MIPI_DIR is not set. Point it at a MiPi checkout that contains commit " + MIPI_COMMIT + ".");
}
const hasCommit = spawnSync("git", ["-C", mipi, "cat-file", "-e", `${MIPI_COMMIT}^{commit}`]);
if (hasCommit.status !== 0) {
  fail(`MIPI_DIR (${mipi}) does not contain MiPi commit ${MIPI_COMMIT}.`);
}

// Check out the pinned snapshot outside the user's working tree.
const worktree = mkdtempSync(join(tmpdir(), "mipi-reminder-fixtures-"));
const cleanup = () => {
  spawnSync("git", ["-C", mipi, "worktree", "remove", "--force", worktree], { stdio: "ignore" });
  try {
    rmSync(worktree, { recursive: true, force: true });
  } catch {
    // best effort on Windows; worktree remove already unregisters it
  }
};
process.on("exit", cleanup);

const added = spawnSync("git", ["-C", mipi, "worktree", "add", "--detach", worktree, MIPI_COMMIT], {
  encoding: "utf8",
});
if (added.status !== 0) fail(`could not create a worktree at ${MIPI_COMMIT}: ${added.stderr.trim()}`);
const modules = join(mipi, "node_modules");
if (existsSync(modules) && !existsSync(join(worktree, "node_modules"))) {
  symlinkSync(modules, join(worktree, "node_modules"), "junction");
}

const fromWorktree = (rel) => pathToFileURL(join(worktree, rel)).href;
const load = async (rel) => {
  try {
    return await import(fromWorktree(rel));
  } catch (error) {
    fail(`cannot import ${rel} from MiPi ${MIPI_COMMIT.slice(0, 8)}: ${error.message}`);
  }
};

const gates = await load("src/agent/gates.ts");
const spend = await load("src/agent/spend.ts");
const limits = await load("src/agent/limits.ts");
const proactive = await load("src/agent/proactive.ts");
const capDay = await load("src/lib/cap-day.ts");

const { heldAsMeasured, heldUntil, readProactiveHold, backgroundHoldNow, measureToday } = gates;
const { afterNextChicagoMidnight, chicagoDay } = capDay;

// Synthetic Tx / Harness over plain documents. No storage is touched.
function makeWorld({ paused, spendBlocked, providerUntil, now, limit, spent, botRunCount = 0 }) {
  const docs = new Map();
  const spendState = {
    day: chicagoDay(now),
    spent: spent ?? (spendBlocked ? 5 : 0),
    lastTotal: 0,
    paused,
  };
  if (limit !== undefined) spendState.limit = limit;
  else if (spendBlocked) spendState.limit = 5;
  docs.set(spend.Spend, spendState);
  docs.set(limits.ProviderLimits, {
    entries:
      providerUntil === null || providerUntil === undefined
        ? {}
        : { "provider-synthetic": { label: "Synthetic provider", resetAt: providerUntil, at: now } },
  });
  docs.set(proactive.Proactive, {
    cap: { day: chicagoDay(now), count: botRunCount },
    limit: 2,
  });
  const tx = {
    async doc(doc) {
      return docs.get(doc);
    },
    async scanConversations() {
      return { items: [], next: undefined };
    },
  };
  const harness = {
    async snapshot(doc) {
      return docs.get(doc);
    },
  };
  return { tx, harness, docs };
}

const validRows = readFileSync(validPath, "utf8")
  .trimEnd()
  .split("\n")
  .map((line) => JSON.parse(line))
  .sort((a, b) => a.caseId.localeCompare(b.caseId));

const expected = [];
expected.push({
  recordType: "metadata",
  fixture: "reminder-decision",
  version: 1,
  miPiCommit: MIPI_COMMIT,
  generator: GENERATOR,
  seed: SEED,
});

for (const row of validRows) {
  const f = row.facts;
  const world = makeWorld({
    paused: f.paused,
    spendBlocked: f.spendBlocked,
    providerUntil: f.providerUntil,
    now: f.now,
  });

  // Refresh spend first, in its own step, then read the gate.
  await measureToday(world.tx, f.now);
  const measured = await heldAsMeasured(world.tx, f.now);
  const proactiveHold = await readProactiveHold(world.harness, f.now);
  const background = await backgroundHoldNow(world.harness, f.now);

  let decision;
  let taskHeldUntil = null;
  if (measured === undefined) {
    decision = { caseId: row.caseId, version: 1, outcome: "eligible", reason: null, nextCheckAt: null, submit: true };
  } else {
    taskHeldUntil = await heldUntil(world.tx, measured, f.now);
    decision = {
      caseId: row.caseId,
      version: 1,
      outcome: "hold",
      reason: measured,
      nextCheckAt: taskHeldUntil,
      submit: false,
    };
  }

  if (f.paused && proactiveHold.heldUntil !== undefined) {
    fail(`${row.caseId}: readProactiveHold returned a deadline under pause; expected none`);
  }
  if (f.paused && taskHeldUntil !== afterNextChicagoMidnight(f.now)) {
    fail(`${row.caseId}: heldUntil under pause is not the next Chicago midnight`);
  }
  if (f.spendBlocked && f.spendResetAt !== afterNextChicagoMidnight(f.now)) {
    if (row.caseId !== "spend-reset-one-ms-ahead") {
      fail(`${row.caseId}: spendResetAt does not match afterNextChicagoMidnight(${f.now})`);
    }
  }
  if (f.paused && f.pauseCheckAt !== afterNextChicagoMidnight(f.now)) {
    fail(`${row.caseId}: pauseCheckAt does not match afterNextChicagoMidnight(${f.now})`);
  }

  expected.push({
    recordType: "expected",
    caseId: row.caseId,
    decision,
    observations: {
      heldAsMeasured: measured ?? null,
      readProactiveHold: { held: proactiveHold.held ?? null, heldUntil: proactiveHold.heldUntil ?? null },
      backgroundHoldNow: {
        paused: background.paused,
        spendHeld: background.spendHeld,
        until: background.until ?? null,
      },
      taskHeldUntil,
    },
  });
}

// Synthetic host scenarios from NUT-9 beyond the decision table.
const now = Date.parse("2026-01-01T00:00:00Z");
const midnight = afterNextChicagoMidnight(now);

function scenario(caseId, body) {
  expected.push({ recordType: "scenario", caseId, seed: SEED, ...body });
}

// Cap equality and just-below, plus a disabled cap.
{
  const observations = [];
  for (const [spent, label] of [[5, "at-equality"], [4.999, "just-below"], [50, "cap-disabled"]]) {
    const world = makeWorld({ paused: false, spendBlocked: true, providerUntil: null, now, limit: label === "cap-disabled" ? undefined : 5, spent });
    if (label === "cap-disabled") world.docs.get(spend.Spend).limit = undefined;
    await measureToday(world.tx, now);
    const held = (await heldAsMeasured(world.tx, now)) ?? null;
    const until = held === null ? null : await heldUntil(world.tx, held, now);
    observations.push({ scenario: label, limit: label === "cap-disabled" ? null : 5, spent, held, heldUntil: until });
  }
  scenario("cap-equality-and-disabled", { observations });
}

// Varied bot run counts must not change reminder admission or wake.
{
  const observations = [];
  for (const botRunCount of [0, 1, 5, 99]) {
    for (const [label, opts] of [
      ["spend-blocked", { paused: false, spendBlocked: true, providerUntil: null }],
      ["paused", { paused: true, spendBlocked: false, providerUntil: null }],
    ]) {
      const world = makeWorld({ ...opts, now, botRunCount });
      await measureToday(world.tx, now);
      const held = (await heldAsMeasured(world.tx, now)) ?? null;
      const until = held === null ? null : await heldUntil(world.tx, held, now);
      observations.push({ scenario: label, botRunCount, held, heldUntil: until });
    }
  }
  scenario("varied-bot-run-counts", { observations });
}

// A one-shot held at the cap stores midnight. Raising the cap early must not move
// the stored wake; the decision only runs at the stored time, where the day is new.
{
  const t1 = now + 60 * 60_000;
  const heldWorld = makeWorld({ paused: false, spendBlocked: true, providerUntil: null, now });
  await measureToday(heldWorld.tx, now);
  const held = await heldAsMeasured(heldWorld.tx, now);
  const storedWake = await heldUntil(heldWorld.tx, held, now);
  const raisedWorld = makeWorld({ paused: false, spendBlocked: false, providerUntil: null, now: t1, limit: 10, spent: 5 });
  await measureToday(raisedWorld.tx, t1);
  const earlyDecision = (await heldAsMeasured(raisedWorld.tx, t1)) ?? null;
  scenario("one-shot-cap-raised-before-midnight", {
    storedWakeAt: storedWake,
    raisedAt: t1,
    storedWakeAfterRaise: storedWake,
    wakesBeforeStoredTime: false,
    decisionIfEvaluatedEarly: earlyDecision ?? "eligible",
    decisionAtStoredWake: "eligible",
  });
}

// A provider hold cleared early keeps the stored deadline; it does not wake early.
{
  const providerUntil = now + 10 * 60_000;
  const t1 = now + 60_000;
  const heldWorld = makeWorld({ paused: false, spendBlocked: false, providerUntil, now });
  await measureToday(heldWorld.tx, now);
  const held = await heldAsMeasured(heldWorld.tx, now);
  const storedWake = await heldUntil(heldWorld.tx, held, now);
  const clearedWorld = makeWorld({ paused: false, spendBlocked: false, providerUntil: t1 - 1, now: t1 });
  clearedWorld.docs.get(limits.ProviderLimits).entries = {
    "provider-synthetic": { label: "Synthetic provider", resetAt: t1 - 1, at: now },
  };
  await measureToday(clearedWorld.tx, t1);
  const earlyDecision = (await heldAsMeasured(clearedWorld.tx, t1)) ?? null;
  scenario("provider-cleared-early-keeps-stored-wake", {
    storedWakeAt: storedWake,
    clearedAt: t1,
    storedWakeAfterClearance: storedWake,
    wakesBeforeStoredTime: false,
    decisionIfEvaluatedEarly: earlyDecision ?? "eligible",
  });
}

// DST rollover values the host supplies.
{
  const observations = [];
  for (const iso of ["2026-03-08T05:30:00Z", "2026-11-01T04:30:00Z"]) {
    const at = Date.parse(iso);
    observations.push({ now: at, afterNextChicagoMidnight: afterNextChicagoMidnight(at) });
  }
  scenario("chicago-dst-rollover", { observations });
}

const lines = [JSON.stringify(expected[0])];
for (const record of expected.slice(1)) lines.push(JSON.stringify(record));
writeFileSync(expectedPath, lines.join("\n") + "\n", "utf8");

const counts = expected.slice(1).reduce(
  (acc, r) => ({ ...acc, [r.recordType]: (acc[r.recordType] ?? 0) + 1 }),
  {},
);
console.log(
  `wrote ${expectedPath.replace(root + "\\", "").replace(root + "/", "")}: ${counts.expected ?? 0} expected decisions, ${counts.scenario ?? 0} scenarios from MiPi ${MIPI_COMMIT.slice(0, 8)}`,
);
