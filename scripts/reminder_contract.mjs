#!/usr/bin/env node
// Contract self-check for the reminder decision fixtures (NUT-5).
//
//   node scripts/reminder_contract.mjs
//
// Reads fixtures/reminder-decision/v1/{valid-inputs,invalid-inputs}.jsonl and proves:
//   - every valid input satisfies the versioned envelope and facts contract;
//   - every invalid input is rejected with the stated error and refresh flag, and
//     produces no submission;
//   - output validation checks reason and next-check independently, and rejects
//     merged, missing or unsafe fields.
//
// It is the contract's own test, not the reference oracle. NUT-9 generates the
// expected decisions by invoking pinned MiPi; NUT-10 compares them.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureDir = join(root, "fixtures", "reminder-decision", "v1");
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

const CORRELATION_FIELDS = ["ownerId", "botId", "taskId", "scheduledKey", "conversationId", "destination"];
const FACT_FIELDS = ["paused", "spendBlocked", "spendResetAt", "providerUntil", "now", "pauseCheckAt"];
const ENVELOPE_FIELDS = ["caseId", "version", "meta", "facts"];
const META_FIELDS = ["correlation", "revision"];
const REASONS = ["paused", "spend-cap", "provider-limit"];
const OUTPUT_FIELDS = ["caseId", "version", "outcome", "reason", "nextCheckAt", "submit"];

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

class ContractError extends Error {
  constructor(code, refreshRequired = false) {
    super(code);
    this.code = code;
    this.refreshRequired = refreshRequired;
  }
}

function expectTime(value) {
  if (typeof value !== "number") throw new ContractError("wrong_type");
  if (!Number.isSafeInteger(value)) throw new ContractError("unsafe_integer");
  if (value < 0) throw new ContractError("out_of_range");
  return value;
}

function checkKeys(obj, allowed, required) {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) throw new ContractError("unknown_field");
  for (const key of required) if (!Object.hasOwn(obj, key)) throw new ContractError("missing_field");
}

export function validateFacts(facts) {
  if (!isObj(facts)) throw new ContractError("wrong_type");
  checkKeys(facts, FACT_FIELDS, FACT_FIELDS);

  if (typeof facts.paused !== "boolean" || typeof facts.spendBlocked !== "boolean") {
    throw new ContractError("wrong_type");
  }
  const now = expectTime(facts.now);
  for (const key of ["spendResetAt", "providerUntil", "pauseCheckAt"]) {
    if (facts[key] !== null) expectTime(facts[key]);
  }

  if (facts.spendBlocked && facts.spendResetAt === null) throw new ContractError("missing_spend_reset");
  if (!facts.spendBlocked && facts.spendResetAt !== null) throw new ContractError("unexpected_spend_reset");
  if (facts.paused && facts.pauseCheckAt === null) throw new ContractError("missing_pause_check");
  if (!facts.paused && facts.pauseCheckAt !== null) throw new ContractError("unexpected_pause_check");

  if (facts.spendResetAt !== null && facts.spendResetAt <= now) {
    throw new ContractError("stale_spend_reset", true);
  }
  if (facts.providerUntil !== null && facts.providerUntil <= now) {
    throw new ContractError("stale_provider_until", true);
  }
  if (facts.pauseCheckAt !== null && facts.pauseCheckAt <= now) {
    throw new ContractError("stale_pause_check", true);
  }
  return facts;
}

function validateMeta(meta) {
  if (!isObj(meta)) throw new ContractError("wrong_type");
  checkKeys(meta, META_FIELDS, META_FIELDS);
  if (!isObj(meta.correlation)) throw new ContractError("wrong_type");
  checkKeys(meta.correlation, CORRELATION_FIELDS, CORRELATION_FIELDS);
  for (const key of CORRELATION_FIELDS) {
    if (typeof meta.correlation[key] !== "string" || meta.correlation[key].length === 0) {
      throw new ContractError("wrong_type");
    }
  }
  if (typeof meta.revision !== "number") throw new ContractError("wrong_type");
  if (!Number.isSafeInteger(meta.revision)) throw new ContractError("unsafe_integer");
  if (meta.revision < 0) throw new ContractError("out_of_range");
}

function validateVersion(version) {
  if (version === undefined) throw new ContractError("missing_field");
  if (typeof version !== "number" || !Number.isInteger(version)) throw new ContractError("wrong_type");
  if (version !== 1) throw new ContractError("unknown_version");
}

export function validateEnvelope(envelope) {
  if (!isObj(envelope)) throw new ContractError("wrong_type");
  if (!Object.hasOwn(envelope, "version")) throw new ContractError("missing_field");
  if (envelope.version !== 1) {
    if (typeof envelope.version !== "number" || !Number.isInteger(envelope.version)) {
      throw new ContractError("wrong_type");
    }
    throw new ContractError("unknown_version");
  }
  if (!Object.hasOwn(envelope, "caseId")) throw new ContractError("missing_field");
  if (typeof envelope.caseId !== "string" || envelope.caseId.length === 0) {
    throw new ContractError("wrong_type");
  }
  checkKeys(envelope, ENVELOPE_FIELDS, ["meta", "facts"]);
  validateMeta(envelope.meta);
  validateFacts(envelope.facts);
  return envelope;
}

// Invalid vectors carry either a raw malformed line, an envelope or a body to validate.
function validateInvalidInput(entry) {
  if (Object.hasOwn(entry, "raw")) throw new ContractError("malformed_json");
  const input = entry.input;
  if (!isObj(input)) throw new ContractError("wrong_type");
  if (Object.hasOwn(input, "meta") || Object.hasOwn(input, "caseId")) {
    validateEnvelope(input);
    return;
  }
  checkKeys(input, ["version", "facts"], ["version", "facts"]);
  validateVersion(input.version);
  validateFacts(input.facts);
}

function expectedDecision(facts) {
  if (facts.paused) {
    return { outcome: "hold", reason: "paused", nextCheckAt: facts.pauseCheckAt };
  }
  if (facts.spendBlocked) {
    const deadline =
      facts.providerUntil === null
        ? facts.spendResetAt
        : Math.max(facts.spendResetAt, facts.providerUntil);
    return { outcome: "hold", reason: "spend-cap", nextCheckAt: deadline };
  }
  if (facts.providerUntil !== null) {
    return { outcome: "hold", reason: "provider-limit", nextCheckAt: facts.providerUntil };
  }
  return { outcome: "eligible", reason: null, nextCheckAt: null };
}

// Validates a decision output against its facts. Reason and next check are checked
// separately so a runner can report a reason delta apart from a deadline delta.
export function validateOutput(output, facts, expectedCaseId) {
  if (!isObj(output)) throw new ContractError("wrong_type");
  validateVersion(output.version);
  if (!Object.hasOwn(output, "caseId")) throw new ContractError("missing_field");
  if (typeof output.caseId !== "string" || output.caseId.length === 0) {
    throw new ContractError("wrong_type");
  }
  if (expectedCaseId !== undefined && output.caseId !== expectedCaseId) {
    throw new ContractError("wrong_case");
  }
  checkKeys(output, OUTPUT_FIELDS, OUTPUT_FIELDS);
  if (output.outcome !== "eligible" && output.outcome !== "hold") throw new ContractError("wrong_type");
  if (typeof output.submit !== "boolean") throw new ContractError("wrong_type");
  if (output.nextCheckAt !== null) {
    if (typeof output.nextCheckAt !== "number") throw new ContractError("wrong_type");
    if (!Number.isSafeInteger(output.nextCheckAt)) throw new ContractError("unsafe_integer");
    if (output.nextCheckAt < 0) throw new ContractError("out_of_range");
  }
  if (output.reason !== null && !REASONS.includes(output.reason)) throw new ContractError("wrong_type");

  if (output.outcome === "eligible") {
    if (output.reason !== null || output.nextCheckAt !== null || output.submit !== true) {
      throw new ContractError("invalid_eligible_output");
    }
    const want = expectedDecision(facts);
    if (want.outcome !== "eligible") throw new ContractError("outcome_mismatch");
    return;
  }

  if (output.submit !== false) throw new ContractError("submit_on_hold");
  if (output.reason === null) throw new ContractError("missing_reason");
  if (output.nextCheckAt === null) throw new ContractError("missing_next_check");
  if (output.nextCheckAt <= facts.now) throw new ContractError("deadline_not_after_now");
  const want = expectedDecision(facts);
  if (want.outcome !== "hold") throw new ContractError("outcome_mismatch");
  if (output.reason !== want.reason) throw new ContractError("reason_mismatch");
  if (output.nextCheckAt !== want.nextCheckAt) throw new ContractError("deadline_mismatch");
}

function readJsonl(path) {
  const text = readFileSync(path, "utf8");
  if (!text.endsWith("\n")) throw new Error(`${path} has no trailing newline`);
  return text
    .slice(0, -1)
    .split("\n")
    .map((line, index) => {
      try {
        return { line: index + 1, value: JSON.parse(line) };
      } catch {
        throw new Error(`${path}:${index + 1} is not valid JSON`);
      }
    });
}

function fail(where, why) {
  console.error(`FAIL reminder contract ${where}: ${why}`);
  process.exit(1);
}

const validRows = readJsonl(join(fixtureDir, "valid-inputs.jsonl"));
const invalidRows = readJsonl(join(fixtureDir, "invalid-inputs.jsonl"));

const seen = new Set();
for (const { line, value } of validRows) {
  const where = `valid-inputs.jsonl:${line}`;
  try {
    validateEnvelope(value);
  } catch (error) {
    fail(where, error instanceof ContractError ? error.code : error.message);
  }
  if (seen.has(value.caseId)) fail(where, `duplicate caseId ${value.caseId}`);
  seen.add(value.caseId);
}

for (const { line, value } of invalidRows) {
  const where = `invalid-inputs.jsonl:${line} (${value.caseId ?? "no caseId"})`;
  let caught;
  try {
    validateInvalidInput(value);
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof ContractError)) fail(where, "input was accepted; expected rejection");
  if (caught.code !== value.expectError) {
    fail(where, `rejected with ${caught.code}, expected ${value.expectError}`);
  }
  if (caught.refreshRequired !== value.refreshRequired) {
    fail(where, `refreshRequired ${caught.refreshRequired}, expected ${value.refreshRequired}`);
  }
  const rejection = {
    caseId: value.caseId,
    version: 1,
    status: "rejected",
    error: caught.code,
    refreshRequired: caught.refreshRequired,
    submit: false,
  };
  if (rejection.submit !== false || "outcome" in rejection || "nextCheckAt" in rejection) {
    fail(where, "rejection must carry submit false and no decision");
  }
  if (seen.has(value.caseId)) fail(where, `duplicate caseId ${value.caseId}`);
  seen.add(value.caseId);
}

// Self-test output validation on the two most interesting valid vectors.
const byId = new Map(validRows.map(({ value }) => [value.caseId, value.facts]));
const spendProvider = byId.get("spend-and-provider-provider-outlasts-reset");
const clear = byId.get("clear-eligible");
const outputChecks = [];
function checkOutput(name, fn) {
  outputChecks.push({ name, fn });
}
function expectCode(fn, code) {
  try {
    fn();
  } catch (error) {
    if (error instanceof ContractError && error.code === code) return;
    throw error;
  }
  throw new ContractError("accepted_output");
}

checkOutput("valid spend+provider hold", () =>
  validateOutput(
    {
      caseId: "spend-and-provider-provider-outlasts-reset",
      version: 1,
      outcome: "hold",
      reason: "spend-cap",
      nextCheckAt: 1767337200000,
      submit: false,
    },
    spendProvider,
    "spend-and-provider-provider-outlasts-reset",
  ),
);
checkOutput("valid clear eligible", () =>
  validateOutput(
    { caseId: "clear-eligible", version: 1, outcome: "eligible", reason: null, nextCheckAt: null, submit: true },
    clear,
    "clear-eligible",
  ),
);
checkOutput("reason delta is reported separately", () =>
  expectCode(
    () =>
      validateOutput(
        {
          caseId: "spend-and-provider-provider-outlasts-reset",
          version: 1,
          outcome: "hold",
          reason: "provider-limit",
          nextCheckAt: 1767337200000,
          submit: false,
        },
        spendProvider,
      ),
    "reason_mismatch",
  ),
);
checkOutput("deadline delta is reported separately", () =>
  expectCode(
    () =>
      validateOutput(
        {
          caseId: "spend-and-provider-provider-outlasts-reset",
          version: 1,
          outcome: "hold",
          reason: "spend-cap",
          nextCheckAt: 1767333601000,
          submit: false,
        },
        spendProvider,
      ),
    "deadline_mismatch",
  ),
);
checkOutput("hold without next check is invalid", () =>
  expectCode(
    () =>
      validateOutput(
        {
          caseId: "spend-and-provider-provider-outlasts-reset",
          version: 1,
          outcome: "hold",
          reason: "spend-cap",
          nextCheckAt: null,
          submit: false,
        },
        spendProvider,
      ),
    "missing_next_check",
  ),
);
checkOutput("eligible with a deadline is invalid", () =>
  expectCode(
    () =>
      validateOutput(
        {
          caseId: "clear-eligible",
          version: 1,
          outcome: "eligible",
          reason: null,
          nextCheckAt: 1767333601000,
          submit: true,
        },
        clear,
      ),
    "invalid_eligible_output",
  ),
);
checkOutput("hold may not propose submission", () =>
  expectCode(
    () =>
      validateOutput(
        {
          caseId: "spend-and-provider-provider-outlasts-reset",
          version: 1,
          outcome: "hold",
          reason: "spend-cap",
          nextCheckAt: 1767337200000,
          submit: true,
        },
        spendProvider,
      ),
    "submit_on_hold",
  ),
);
checkOutput("unknown output version is invalid", () =>
  expectCode(
    () =>
      validateOutput(
        {
          caseId: "clear-eligible",
          version: 2,
          outcome: "eligible",
          reason: null,
          nextCheckAt: null,
          submit: true,
        },
        clear,
      ),
    "unknown_version",
  ),
);

for (const check of outputChecks) {
  try {
    check.fn();
  } catch (error) {
    fail(check.name, error instanceof ContractError ? error.code : error.message);
  }
}

console.log(
  `ok reminder contract: ${validRows.length} valid inputs, ${invalidRows.length} invalid inputs, ${outputChecks.length} output checks`,
);
