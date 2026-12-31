#!/usr/bin/env node
// Deterministic differential runner for reminder admission (NUT-10).
//
//   node scripts/reminder_difftest.mjs --outputs <file.jsonl>
//   node scripts/reminder_difftest.mjs --bin <executable>
//   node scripts/reminder_difftest.mjs --self-test
//
// Compares candidate decisions against fixtures/reminder-decision/v1/expected.jsonl.
// Joins by unique caseId, validates both sides, and reports reason and deadline
// deltas separately. The candidate binary receives fixtures/reminder-decision/v1/
// valid-inputs.jsonl on stdin and must print one decision JSON object per line.
//
// Artifacts stay synthetic. Refreshing expectations is out of scope: this runner
// never writes expected.jsonl.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ContractError, validateOutput } from "./reminder_contract.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureDir = join(root, "fixtures", "reminder-decision", "v1");
const validPath = join(fixtureDir, "valid-inputs.jsonl");
const expectedPath = join(fixtureDir, "expected.jsonl");
const defaultBin = join(root, ".build", process.platform === "win32" ? "reminder_cli.exe" : "reminder_cli");

function readText(path) {
  return readFileSync(path, "utf8");
}

function loadValidFacts() {
  const lines = readText(validPath).replace(/\r\n/g, "\n").trimEnd().split("\n");
  const map = new Map();
  for (const [index, line] of lines.entries()) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw new Error(`${validPath}:${index + 1} is not valid JSON`);
    }
    if (typeof row.caseId !== "string" || row.caseId.length === 0) {
      throw new Error(`${validPath}:${index + 1} has no caseId`);
    }
    if (map.has(row.caseId)) throw new Error(`${validPath}: duplicate caseId ${row.caseId}`);
    map.set(row.caseId, row.facts);
  }
  return map;
}

function loadExpected(path = expectedPath) {
  const lines = readText(path).replace(/\r\n/g, "\n").trimEnd().split("\n");
  const records = [];
  for (const [index, line] of lines.entries()) {
    try {
      records.push(JSON.parse(line));
    } catch {
      throw new Error(`${path}:${index + 1} is not valid JSON`);
    }
  }
  const meta = records[0];
  if (meta?.recordType !== "metadata") throw new Error(`${path}:1 has no metadata record`);
  if (!/^[0-9a-f]{40}$/.test(meta.miPiCommit ?? "")) throw new Error(`${path} metadata lacks a full MiPi commit`);
  const revision = `v${meta.version}@${meta.miPiCommit.slice(0, 12)}`;
  const expected = new Map();
  for (const record of records.slice(1)) {
    if (record.recordType !== "expected") continue;
    if (expected.has(record.caseId)) throw new Error(`${path}: duplicate expected caseId ${record.caseId}`);
    expected.set(record.caseId, record);
  }
  return { meta, revision, expected };
}

// Compare candidate JSONL text against loaded expected records.
// Both sides are validated; errors always carry the caseId and fixture revision.
export function compare(candidateText, { validFacts, expectedData }) {
  const { meta, revision, expected } = expectedData;
  const errors = [];
  const reasonDeltas = [];
  const deadlineDeltas = [];
  const addError = (caseId, code, message) => errors.push({ caseId, revision, code, message });

  // Validate the expected side against the contract facts.
  for (const [caseId, record] of expected) {
    const facts = validFacts.get(caseId);
    if (!facts) {
      addError(caseId, "missing_input", "expected case has no matching valid input");
      continue;
    }
    try {
      validateOutput(record.decision, facts, caseId);
    } catch (error) {
      addError(caseId, "invalid_expected", error instanceof ContractError ? error.code : String(error));
    }
  }

  const candidates = new Map();
  const lines = candidateText.replace(/\r\n/g, "\n").split("\n");
  for (const [index, raw] of lines.entries()) {
    const lineNo = index + 1;
    if (raw.trim() === "") continue;
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      addError(`line ${lineNo}`, "malformed_output", "line is not valid JSON");
      continue;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      addError(`line ${lineNo}`, "malformed_output", "line is not a decision object");
      continue;
    }
    if (typeof value.caseId !== "string" || value.caseId.length === 0) {
      addError(`line ${lineNo}`, "malformed_output", "decision has no caseId");
      continue;
    }
    if (candidates.has(value.caseId)) {
      addError(value.caseId, "duplicate_id", `duplicate candidate decision at line ${lineNo}`);
      continue;
    }
    candidates.set(value.caseId, value);
  }

  for (const [caseId, record] of expected) {
    const expectedDecision = record.decision;
    const actual = candidates.get(caseId);
    if (!actual) {
      addError(caseId, "missing_case", "no candidate decision for this caseId");
      continue;
    }
    const facts = validFacts.get(caseId);

    if (actual.version !== expectedDecision.version || !Number.isInteger(actual.version)) {
      addError(caseId, "wrong_version", `expected version ${expectedDecision.version}, got ${JSON.stringify(actual.version)}`);
      continue;
    }

    // Report reason and deadline deltas separately, each against the same case id.
    if (actual.reason !== expectedDecision.reason) {
      const delta = {
        caseId,
        revision,
        expected: expectedDecision.reason,
        actual: actual.reason,
      };
      reasonDeltas.push(delta);
      addError(
        caseId,
        "reason_delta",
        `expected reason ${JSON.stringify(expectedDecision.reason)}, got ${JSON.stringify(actual.reason)}`,
      );
    }
    if (actual.nextCheckAt !== expectedDecision.nextCheckAt) {
      const numeric =
        typeof actual.nextCheckAt === "number" &&
        Number.isFinite(actual.nextCheckAt) &&
        Number.isFinite(expectedDecision.nextCheckAt);
      const delta = {
        caseId,
        revision,
        expected: expectedDecision.nextCheckAt,
        actual: actual.nextCheckAt,
        deltaMs: numeric ? actual.nextCheckAt - expectedDecision.nextCheckAt : null,
      };
      deadlineDeltas.push(delta);
      addError(
        caseId,
        "deadline_delta",
        `expected nextCheckAt ${expectedDecision.nextCheckAt}, got ${JSON.stringify(actual.nextCheckAt)}` +
          (numeric ? ` (delta ${delta.deltaMs}ms)` : ""),
      );
    }
    if (actual.outcome !== expectedDecision.outcome) {
      addError(caseId, "outcome_delta", `expected outcome ${expectedDecision.outcome}, got ${JSON.stringify(actual.outcome)}`);
    }
    if (actual.submit !== expectedDecision.submit) {
      addError(caseId, "submit_delta", `expected submit ${expectedDecision.submit}, got ${JSON.stringify(actual.submit)}`);
    }

    // Check the candidate against the full contract shape. Reason and deadline
    // mismatches were reported above and are not duplicated here.
    if (facts) {
      try {
        validateOutput(actual, facts, caseId);
      } catch (error) {
        const code = error instanceof ContractError ? error.code : "invalid_output";
        if (!["reason_mismatch", "deadline_mismatch", "outcome_mismatch"].includes(code)) {
          addError(caseId, code === "unknown_version" ? "wrong_version" : "invalid_output", code);
        }
      }
    }
  }

  for (const caseId of candidates.keys()) {
    if (!expected.has(caseId)) addError(caseId, "unexpected_case", "candidate decision has no expected case");
  }

  return {
    ok: errors.length === 0,
    revision,
    caseCount: expected.size,
    compared: expected.size - errors.filter((e) => e.code === "missing_case").length,
    reasonDeltas,
    deadlineDeltas,
    errors,
  };
}

function printSummary(summary, json) {
  if (json) {
    console.log(JSON.stringify(summary));
    return;
  }
  for (const delta of summary.reasonDeltas) {
    console.log(
      `reason delta [${delta.caseId}] revision ${delta.revision}: expected ${JSON.stringify(delta.expected)}, got ${JSON.stringify(delta.actual)}`,
    );
  }
  for (const delta of summary.deadlineDeltas) {
    console.log(
      `deadline delta [${delta.caseId}] revision ${delta.revision}: expected ${delta.expected}, got ${JSON.stringify(delta.actual)}` +
        (delta.deltaMs === null ? "" : ` (delta ${delta.deltaMs}ms)`),
    );
  }
  for (const error of summary.errors) {
    if (error.code === "reason_delta" || error.code === "deadline_delta") continue;
    console.log(`FAIL [${error.caseId}] revision ${error.revision}: ${error.code}: ${error.message}`);
  }
  if (summary.ok) {
    console.log(
      `ok reminder difftest: ${summary.caseCount} cases match, 0 reason deltas, 0 deadline deltas, revision ${summary.revision}`,
    );
  } else {
    console.log(
      `FAIL reminder difftest: ${summary.errors.length} error(s), ${summary.reasonDeltas.length} reason delta(s), ${summary.deadlineDeltas.length} deadline delta(s), revision ${summary.revision}`,
    );
  }
}

function candidateLinesFor(outputsPath) {
  if (!existsSync(outputsPath)) throw new Error(`candidate outputs not found: ${outputsPath}`);
  return readText(outputsPath);
}

function runBinary(binPath) {
  if (!existsSync(binPath)) throw new Error(`candidate binary not found: ${binPath}`);
  const input = readText(validPath);
  const result = spawnSync(binPath, [], { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`cannot run ${binPath}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${binPath} exited ${result.status}: ${(result.stderr || "").trim()}`);
  }
  return result.stdout;
}

function fail(message) {
  console.error(`FAIL reminder difftest: ${message}`);
  process.exit(2);
}

function selfTest() {
  const validFacts = loadValidFacts();
  const expectedData = loadExpected();
  const expected = expectedData.expected;
  const decisionLines = () => [...expected.values()].map((record) => JSON.stringify(record.decision));
  const baseline = decisionLines().join("\n") + "\n";

  const control = compare(baseline, { validFacts, expectedData });
  if (!control.ok) fail(`self-test control did not pass: ${JSON.stringify(control.errors)}`);

  const faults = [];
  const expectFault = (name, text, predicate) => {
    const result = compare(text, { validFacts, expectedData });
    if (result.ok) fail(`self-test ${name} was accepted; expected failure`);
    const withContext = result.errors.filter(
      (e) => typeof e.caseId === "string" && e.revision === expectedData.revision,
    );
    if (withContext.length === 0) fail(`self-test ${name} failed without caseId and revision`);
    predicate(result);
    faults.push(name);
  };

  // Wrong deadline: reported as a deadline delta, not a reason delta.
  {
    const lines = decisionLines();
    const record = expected.get("paused-alone");
    const mutated = { ...record.decision, nextCheckAt: record.decision.nextCheckAt + 60_000 };
    const index = [...expected.keys()].indexOf("paused-alone");
    lines[index] = JSON.stringify(mutated);
    expectFault("wrong-deadline", lines.join("\n") + "\n", (r) => {
      if (r.deadlineDeltas.length !== 1 || r.deadlineDeltas[0].caseId !== "paused-alone") {
        fail("self-test wrong-deadline did not report one deadline delta with caseId");
      }
      if (r.deadlineDeltas[0].deltaMs !== 60_000) fail("self-test wrong-deadline deltaMs mismatch");
      if (r.reasonDeltas.length !== 0) fail("self-test wrong-deadline leaked into reason deltas");
    });
  }

  // Wrong reason: reported as a reason delta, not a deadline delta.
  {
    const lines = decisionLines();
    const caseId = "spend-and-provider-provider-outlasts-reset";
    const record = expected.get(caseId);
    const index = [...expected.keys()].indexOf(caseId);
    lines[index] = JSON.stringify({ ...record.decision, reason: "provider-limit" });
    expectFault("wrong-reason", lines.join("\n") + "\n", (r) => {
      if (r.reasonDeltas.length !== 1 || r.reasonDeltas[0].caseId !== caseId) {
        fail("self-test wrong-reason did not report one reason delta with caseId");
      }
      if (r.deadlineDeltas.length !== 0) fail("self-test wrong-reason leaked into deadline deltas");
    });
  }

  // Missing row.
  {
    const lines = decisionLines().slice(1);
    const missingId = [...expected.keys()][0];
    expectFault("missing-row", lines.join("\n") + "\n", (r) => {
      if (!r.errors.some((e) => e.code === "missing_case" && e.caseId === missingId)) {
        fail("self-test missing-row did not report missing_case with the missing caseId");
      }
    });
  }

  // Duplicate ID.
  {
    const lines = decisionLines();
    lines.push(lines[0]);
    const dupId = [...expected.keys()][0];
    expectFault("duplicate-id", lines.join("\n") + "\n", (r) => {
      if (!r.errors.some((e) => e.code === "duplicate_id" && e.caseId === dupId)) {
        fail("self-test duplicate-id did not report duplicate_id with the duplicated caseId");
      }
    });
  }

  // Malformed output.
  {
    const lines = decisionLines();
    lines[2] = "{not json";
    expectFault("malformed-output", lines.join("\n") + "\n", (r) => {
      if (!r.errors.some((e) => e.code === "malformed_output" && e.caseId === "line 3")) {
        fail("self-test malformed-output did not report malformed_output with line number");
      }
    });
  }

  // Wrong version.
  {
    const lines = decisionLines();
    const caseId = [...expected.keys()][0];
    const record = expected.get(caseId);
    const index = [...expected.keys()].indexOf(caseId);
    lines[index] = JSON.stringify({ ...record.decision, version: 2 });
    expectFault("wrong-version", lines.join("\n") + "\n", (r) => {
      if (!r.errors.some((e) => e.code === "wrong_version" && e.caseId === caseId)) {
        fail("self-test wrong-version did not report wrong_version with caseId");
      }
    });
  }

  // Invalid expected side (validating both sides).
  {
    const caseId = "paused-alone";
    const mutatedExpected = new Map(expected);
    const record = expected.get(caseId);
    mutatedExpected.set(caseId, {
      ...record,
      decision: { ...record.decision, nextCheckAt: record.decision.nextCheckAt + 1 },
    });
    const result = compare(baseline, {
      validFacts,
      expectedData: { ...expectedData, expected: mutatedExpected },
    });
    if (result.ok || !result.errors.some((e) => e.code === "invalid_expected" && e.caseId === caseId)) {
      fail("self-test invalid-expected did not report invalid_expected on the expected side");
    }
    faults.push("invalid-expected");
  }

  console.log(
    `ok reminder difftest self-test: control passed (${control.caseCount} cases), ${faults.length} injected faults rejected with case and revision (${faults.join(", ")})`,
  );
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const flagValue = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };

  if (args.includes("--self-test")) {
    selfTest();
    return;
  }

  let candidateText;
  const outputs = flagValue("--outputs");
  const bin = flagValue("--bin");
  try {
    if (outputs) candidateText = candidateLinesFor(outputs);
    else if (bin) candidateText = runBinary(bin);
    else if (existsSync(defaultBin)) candidateText = runBinary(defaultBin);
    else {
      fail(`no candidate: pass --outputs <file>, --bin <executable>, or --self-test (expected default binary at ${defaultBin})`);
    }
  } catch (error) {
    fail(error.message);
  }

  const expectedData = loadExpected(flagValue("--expected") ?? expectedPath);
  const validFacts = loadValidFacts();
  const summary = compare(candidateText, { validFacts, expectedData });
  printSummary(summary, json);
  process.exit(summary.ok ? 0 : 1);
}

const invoked = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invoked) main();
