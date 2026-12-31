#!/usr/bin/env node
// Differential test + benchmark: MiPi's TypeScript src/lib/titles.ts vs Blood mipi.titles.
//
//   node scripts/titles_difftest.mjs            compare .build/titles_cli against fixtures
//   node scripts/titles_difftest.mjs --json     the same comparison as one JSON summary line
//   node scripts/titles_difftest.mjs --regen    rebuild fixtures from MiPi's TS (needs MIPI_DIR)
//   node scripts/titles_difftest.mjs --bench    time both implementations on the corpus
//
// --regen and --bench import MiPi's TypeScript and need MIPI_DIR set to a MiPi checkout
// (Node 24+ strips the types itself). The comparison does not: it reads the checked-in
// fixtures. The Blood binary is built with
//   blood build mipi.titles.cli.main -o .build/titles_cli

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const corpusDir = join(root, "scripts", "corpus");
const inputsPath = join(corpusDir, "titles.jsonl");
const expectedPath = join(corpusDir, "titles.ts_expected.jsonl");
const binary = join(root, ".build", process.platform === "win32" ? "titles_cli.exe" : "titles_cli");

function mipiDir() {
  const dir = process.env.MIPI_DIR;
  if (!dir) {
    console.error("MIPI_DIR is not set. Point it at a MiPi checkout to --regen or --bench; the comparison does not need it.");
    process.exit(2);
  }
  return dir;
}

// ---- corpus -------------------------------------------------------------

const ZWJ = "\u200d";
const FIXED = [
  "Plan the week",
  "one two three four five six seven eight nine",
  "Two\nlines",
  "  Plan the week\nwith details ",
  "x".repeat(80),
  '"Weekly Grocery Plan."',
  "Title: Trip to Austin",
  "The user wants…\nBudget Review",
  "I think the user is asking about a lot of things here and I should consider each of them",
  "   ",
  "",
  "\n\n",
  "CONVERSATION TITLE: Weekly Plan",
  "session title:   Weekly Plan",
  "Title of the matter",
  "long reasoning\nstill going",
  "thinking here\nBudget Review",
  "hmm\nWeekly Plan",
  "</think> no newline Budget Review",
  "“Weekly Plan”",
  "**Weekly Plan**",
  "a b c d e f g h i j k l m n o p",
  "a b c d e f g h i j k l m n",
  // unicode & boundary cases
  "Café résumé",
  "Cafe\u0301 re\u0301sume\u0301",
  "😀 Weekly plan for the team",
  `👨${ZWJ}👩${ZWJ}👧${ZWJ}👦 family trip`,
  "你好世界",
  "こんにちは世界",
  "مرحبا بالعالم",
  "hello\u00a0world",
  "a\u200bb",
  "\ufeffTitle: BOM plan",
  "one\u3000two three",
  "one\ttwo\tthree",
  "a".repeat(59),
  "a".repeat(60),
  "a".repeat(61),
  `${"a".repeat(58)}😀b`,
  `${"a".repeat(59)}😀b`,
  `${"😀".repeat(40)}`,
  "Title:   ",
  "  title : spaced",
  "<think></think>",
  "<THINK>x</THINK>\nPlan",
  "<thinking>x</thinking>Plan",
  `<think>a</think><think>b</think>c`,
  "Title: \"Quoted: title\"",
  "Conversation title:",
  "Session Title: A very long title that keeps going well past the sixty character limit for sure",
  "😀".repeat(20) + " with trailing words that push it past sixty characters total length",
  "\n".repeat(3) + "Leading newlines title",
];

/// Deterministic mulberry32 PRNG so the corpus is stable across runs.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FRAGMENTS = [
  "plan", "the", "week", "trip", "a", "b", "x", "go", "school", "Title", "question",
  " ", " ", " ", "\t", "\n", "\n\n", "\r\n", "\u00a0", "\u200b", "\u3000", "\ufeff",
  "Title: ", "title: ", "conversation title: ", "session title: ", "TITLE : ",
  '"', "'", "“", "”", "‘", "’", "*", "**", "#", ".", "!", "?", ":", ";", ",", "…",
  "<think>", "</think>", "<THINK>", "</Think>", "<thinking>", "</thinking>",
  "<reasoning>", "</reasoning>", "<reason>", "</reason>",
  "😀", "👨‍👩‍👧‍👦", "é", "e\u0301", "你", "好", "こ", "ん", "ا", "ب",
];

function buildCorpus() {
  const rand = rng(20261229);
  const out = [...FIXED];
  for (let i = 0; i < 600; i++) {
    const parts = 1 + Math.floor(rand() * 9);
    let s = "";
    for (let j = 0; j < parts; j++) s += FRAGMENTS[Math.floor(rand() * FRAGMENTS.length)];
    out.push(s);
  }
  for (let i = 0; i < 200; i++) {
    const words = 5 + Math.floor(rand() * 14);
    let s = "";
    for (let j = 0; j < words; j++) {
      s += FRAGMENTS[Math.floor(rand() * 10)] + (rand() < 0.15 ? "  " : " ");
    }
    out.push(s.trimEnd());
  }
  return out;
}

function toJsonl(rows) {
  return rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

function readJsonl(text) {
  return text.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l));
}

// ---- TS side ------------------------------------------------------------

let ts;
async function loadTs(dir) {
  if (ts === undefined) {
    const href = pathToFileURL(join(dir, "src/lib/titles.ts")).href;
    ts = await import(href);
  }
  return ts;
}

async function tsRow(text, dir) {
  const t = await loadTs(dir);
  const cleaned = t.cleanTitle(text);
  return {
    wants_title: t.wantsTitle(text),
    first_title: t.firstTitle(text),
    clean_is_some: cleaned !== undefined,
    clean_title: cleaned ?? "",
  };
}

// ---- Blood side ---------------------------------------------------------

function bloodRows(binaryPath, cases) {
  const input = toJsonl(cases.map((text) => ({ text })));
  const output = execFileSync(binaryPath, [], { input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const rows = readJsonl(output);
  if (rows.length !== cases.length) {
    throw new Error(`blood returned ${rows.length} rows for ${cases.length} cases`);
  }
  return rows;
}

// ---- modes --------------------------------------------------------------

async function regen() {
  const dir = mipiDir(); // refuse before touching scripts/corpus
  const cases = buildCorpus();
  mkdirSync(corpusDir, { recursive: true });
  writeFileSync(inputsPath, toJsonl(cases.map((text) => ({ text }))));
  const expected = [];
  for (const text of cases) expected.push(await tsRow(text, dir));
  writeFileSync(expectedPath, toJsonl(expected));
  console.log(`wrote ${cases.length} cases and TS expectations to scripts/corpus/`);
}

function compare(json = false) {
  if (!existsSync(binary)) {
    console.error(`missing ${binary}; run: blood build mipi.titles.cli.main -o .build/titles_cli`);
    process.exit(2);
  }
  const cases = readJsonl(readFileSync(inputsPath, "utf8")).map((r) => r.text);
  const expected = readJsonl(readFileSync(expectedPath, "utf8"));
  const actual = bloodRows(binary, cases);
  // D-1 (docs/titles-difftest.md): where TS cuts mid-surrogate, its value holds a lone
  // surrogate (invalid text Blood never produces). Those are known, not failures.
  const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
  const diffs = [];
  const known = [];
  for (let i = 0; i < cases.length; i++) {
    const e = expected[i];
    const a = actual[i];
    for (const key of ["wants_title", "first_title", "clean_is_some", "clean_title"]) {
      if (e[key] !== a[key]) {
        const d = { i, key, text: cases[i], ts: e[key], blood: a[key] };
        if (typeof e[key] === "string" && loneSurrogate.test(e[key])) known.push(d);
        else diffs.push(d);
        break;
      }
    }
  }
  if (json) {
    // Machine-readable summary for scripts/smoke.mjs. `known` is bounded there.
    console.log(JSON.stringify({ cases: cases.length, unexpected: diffs.length, known: known.map((d) => d.i) }));
    return diffs.length;
  }
  console.log(`${cases.length} cases, ${diffs.length} unexpected, ${known.length} known divergence (D-1)`);
  const byKey = {};
  for (const d of diffs) byKey[d.key] = (byKey[d.key] ?? 0) + 1;
  console.log("by field:", JSON.stringify(byKey));
  for (const d of diffs.slice(0, 25)) {
    console.log(
      `#${d.i} ${d.key}: input=${JSON.stringify(d.text)} ts=${JSON.stringify(d.ts)} blood=${JSON.stringify(d.blood)}`,
    );
  }
  return diffs.length;
}

async function bench() {
  const rounds = Number(process.env.BENCH_ROUNDS ?? 300);
  const cases = readJsonl(readFileSync(inputsPath, "utf8")).map((r) => r.text);
  const t = await loadTs(mipiDir());
  // warm up
  let checksum = 0;
  for (const text of cases) {
    checksum += t.wantsTitle(text) ? 1 : 0;
    checksum += Buffer.byteLength(t.firstTitle(text), "utf8");
    const c = t.cleanTitle(text);
    if (c !== undefined) checksum += Buffer.byteLength(c, "utf8");
  }
  const tsStart = process.hrtime.bigint();
  checksum = 0;
  for (let r = 0; r < rounds; r++) {
    for (const text of cases) {
      checksum += t.wantsTitle(text) ? 1 : 0;
      checksum += Buffer.byteLength(t.firstTitle(text), "utf8");
      const c = t.cleanTitle(text);
      if (c !== undefined) checksum += Buffer.byteLength(c, "utf8");
    }
  }
  const tsNs = Number(process.hrtime.bigint() - tsStart);

  const input = toJsonl(cases.map((text) => ({ text })));
  const bloodOut = execFileSync(binary, ["--bench", String(rounds)], {
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
  const bloodChecksum = Number(bloodOut.split(/\s+/)[0]);
  // Re-time the Blood binary alone (the call above included stdin JSON decode).
  const bloodStart = process.hrtime.bigint();
  execFileSync(binary, ["--bench", String(rounds)], { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const bloodNs = Number(process.hrtime.bigint() - bloodStart);

  const total = cases.length * rounds;
  const fmt = (ns) => `${(ns / 1e6).toFixed(1)} ms total, ${(ns / total).toFixed(0)} ns per text (all 3 ops)`;
  console.log(`cases=${cases.length} rounds=${rounds} total=${total}`);
  console.log(`ts (node):     ${fmt(tsNs)}  [checksum ${checksum}]`);
  console.log(`blood (binary): ${fmt(bloodNs)}  [checksum ${bloodChecksum}, includes process start + corpus decode]`);
  if (checksum !== bloodChecksum) console.log("NOTE: checksums differ (see compare mode)");
}

const mode = process.argv[2];
if (mode === "--regen") await regen();
else if (mode === "--bench") await bench();
else process.exit((await compare(mode === "--json")) === 0 ? 0 : 1);
