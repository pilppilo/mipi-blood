#!/usr/bin/env node
// Portable smoke command for a clean checkout. Proves that the pinned Blood toolchain
// builds and runs every entry point, and that the titles comparison still holds.
//
//   node scripts/smoke.mjs          run in this checkout
//   node scripts/smoke.mjs --pin    print the Blood version package.blood pins, nothing else
//
// Environment:
//   BLOOD     path to the blood executable (default: `blood` on PATH)
//   BLOOD_CC  passed through to Blood: the Clang it uses (default: `clang` on PATH)
//   MIPI_DIR  optional MiPi checkout; when set, the fixtures must regenerate byte-for-byte
//
// Why each guard exists (docs/pinned-build.md has the evidence):
//   - `blood check` and `blood test` pass with no C compiler installed, because tests run
//     on the built-in VM. So the version, Clang and native-engine steps run first.
//   - `blood --version` does not read the manifest pin, and BLOOD_TOOLCHAIN=local makes
//     every other verb ignore it. So the version is compared with the pin here.
//   - Every `pub fn main` is built and run, not only the package entry, so a new entry
//     point cannot be skipped by leaving it out of a list.

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const win = process.platform === "win32";
const exe = (name) => (win ? `${name}.exe` : name);

// What to feed each `pub fn main`, and what it must print. A main without a row fails.
const RUNS = {
  "mipi.main": { stdin: "", expect: "hello from mipi\n" },
  "mipi.titles.cli.main": {
    stdin: '{"text":"Title: Trip to Austin"}\n{"text":"   "}\n',
    expect: [
      '{"wants_title":false,"first_title":"Title: Trip to Austin","clean_is_some":true,"clean_title":"Trip to Austin"}',
      '{"wants_title":false,"first_title":"New conversation","clean_is_some":false,"clean_title":""}',
      "",
    ].join("\n"),
  },
  "mipi.reminders.cli.main": {
    stdin:
      '{"caseId":"smoke","version":1,"meta":{},"facts":{"paused":false,"spendBlocked":false,"spendResetAt":null,"providerUntil":null,"now":1000,"pauseCheckAt":null}}\n',
    expect:
      '{"caseId":"smoke","version":1,"outcome":"eligible","reason":null,"nextCheckAt":null,"submit":true}\n',
  },
};

// The only differences the comparison may report: D-1 in docs/titles-difftest.md.
const KNOWN_DIVERGENCES = [38, 40];
// A missing row must not look like parity: the corpus size is pinned too.
const TITLES_CASES = 852;
const MIN_CLANG = 16;
// Importing MiPi's titles.ts relies on Node stripping the types itself.
const MIN_NODE_FOR_TS = 24;

// ---- output -------------------------------------------------------------

function echo(text) {
  for (const line of text.replace(/\n$/, "").split("\n")) console.log(`    ${line}`);
}

function fail(step, why) {
  console.log(`FAIL ${step}: ${why}`);
  process.exit(1);
}

// Run a command in the checkout and print it like a shell transcript. `shown` replaces
// the command in that line (process.execPath prints as `node`).
function run(cmd, args, { input = "", shown = cmd } = {}) {
  console.log(`$ ${[shown, ...args].join(" ")}`);
  const r = spawnSync(cmd, args, { cwd: root, input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (out.trim()) echo(out);
  return { ...r, out };
}

// Forward-slash paths, so a transcript reads the same on every platform.
const fwd = (...parts) => parts.join("/");

// Run a blood verb and stop if it does not exit 0.
function bloodStep(args, step, why) {
  const r = run(blood, [...args, "--no-color"]);
  if (r.error) fail(step, `cannot run \`${blood}\`: ${r.error.message}`);
  if (r.status !== 0) fail(step, `exit ${r.status}${why ? `. ${why}` : ""}`);
  return r;
}

// ---- steps --------------------------------------------------------------

function findMains(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!e.name.startsWith(".") && e.name !== "node_modules") findMains(join(dir, e.name), out);
    } else if (e.name.endsWith(".blood")) {
      const src = readFileSync(join(dir, e.name), "utf8");
      if (!/^pub fn main\b/m.test(src)) continue;
      const file = relative(root, join(dir, e.name)).split("\\").join("/");
      const ns = src.match(/^namespace\s+([\w.]+)/m)?.[1];
      if (!ns) fail("entry points", `${file} has a main but no namespace line`);
      // main.blood -> .build/main, titles_cli.blood -> .build/titles_cli (the difftest reads that one)
      out.push({ file, entry: `${ns}.main`, out: file.replace(/\.blood$/, "") });
    }
  }
  return out.sort((a, b) => a.entry.localeCompare(b.entry));
}

const blood = process.env.BLOOD ?? "blood";
const cc = process.env.BLOOD_CC ?? "clang";

const manifest = readFileSync(join(root, "package.blood"), "utf8");
const pin = manifest.match(/toolchain:\s*"([^"]+)"/)?.[1];
if (!pin) fail("toolchain", 'package.blood has no `toolchain: "X.Y.Z"` pin; write one with `blood toolchain use <version>`');
if (process.argv[2] === "--pin") {
  console.log(pin);
  process.exit(0);
}

// Header for transcripts: which commit, and whether the tree matched it.
const head = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" });
const dirty = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
const commit = head.status === 0 ? `${head.stdout.trim()}${dirty.status === 0 && dirty.stdout.trim() ? "-dirty" : ""}` : "no-git";
console.log(`# smoke: commit ${commit}, ${process.platform} ${process.arch}, node ${process.version}`);

// 1. The compiler is the one the manifest pins.

const v = run(blood, ["--version"]);
if (v.error) {
  fail("toolchain", `cannot run \`${blood}\` (${v.error.message}). Install Blood ${pin} (docs/pinned-build.md) or point BLOOD at its executable.`);
}
const found = v.out.match(/^blood (\d+\.\d+\.\d+)\b/m)?.[1];
if (v.status !== 0 || !found) fail("toolchain", `\`${blood} --version\` did not print a version`);
if (found !== pin) {
  const override = process.env.BLOOD_TOOLCHAIN ? ` BLOOD_TOOLCHAIN=${process.env.BLOOD_TOOLCHAIN} overrides the manifest pin; unset it.` : "";
  fail("toolchain", `package.blood pins Blood ${pin} but \`${blood}\` is ${found}. Install ${pin} (docs/pinned-build.md) or point BLOOD at it.${override}`);
}

// 2. The C toolchain Blood needs is present, before a VM pass can hide its absence.

const ccv = spawnSync(cc, ["--version"], { cwd: root, encoding: "utf8" });
if (ccv.error) {
  fail("clang", `Blood builds with Clang ${MIN_CLANG}+ and \`${cc}\` cannot run (${ccv.error.message}). \`blood test\` would still pass on its built-in VM, so this is checked first.`);
}
const ccLine = (ccv.stdout ?? "").split("\n")[0];
const ccVersion = ccLine.match(/clang version (\S+)/)?.[1];
console.log(`$ ${cc} --version`);
echo(ccLine);
if (!(Number(ccVersion?.split(".")[0]) >= MIN_CLANG)) {
  fail("clang", `Blood needs Clang ${MIN_CLANG}+, and \`${cc}\` is "${ccLine}". Set BLOOD_CC to a newer one.`);
}
let ldVersion = "";
if (win) {
  const ld = spawnSync("lld-link", ["--version"], { cwd: root, encoding: "utf8" });
  const ldLine = `${ld.stdout ?? ""}${ld.stderr ?? ""}`.trim();
  console.log("$ lld-link --version");
  if (ldLine) echo(ldLine);
  if (ld.error || ld.status !== 0) {
    fail("lld-link", `Blood links on Windows with lld-link, MSVC C++ Build Tools and the Windows SDK; \`${ld.error?.message ?? "lld-link"}\` is not usable.`);
  }
  ldVersion = ldLine.replace(/^LLD\s+/, "lld-link ");
}

// 3. The checks the README names, plus the native engine: `blood test` alone proves nothing was compiled.

bloodStep(["check"], "blood check");
bloodStep(["test"], "blood test");
bloodStep(["test", "--engine", "native"], "blood test --engine native", "The native engine compiles the tests; a VM-only pass does not.");
bloodStep(["lint"], "blood lint");

// 4. Every entry point builds, and prints what is recorded for it.

const mains = findMains(root);
const pkgEntry = manifest.match(/entry:\s*"([^"]+)"/)?.[1];
if (!pkgEntry) fail("entry points", "package.blood has no `entry`");
if (!mains.some((m) => m.entry === pkgEntry)) {
  fail("entry points", `package.blood entry ${pkgEntry} is not a \`pub fn main\` in this package`);
}
for (const m of mains) {
  const target = fwd(".build", m.out);
  if (m.entry === pkgEntry) bloodStep(["build", "-o", target], `build ${m.entry}`);
  else bloodStep(["build", m.entry, "-o", target], `build ${m.entry}`);

  const how = RUNS[m.entry];
  if (!how) fail(`run ${m.entry}`, `no recorded input and output for this main; add a row to RUNS in scripts/smoke.mjs`);
  console.log(`$ ${fwd(".build", exe(m.out))}   (stdin: ${JSON.stringify(how.stdin)})`);
  const r = spawnSync(join(root, ".build", exe(m.out)), [], { cwd: root, input: how.stdin, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.stdout) echo(r.stdout);
  if (r.stderr) echo(r.stderr);
  if (r.error) fail(`run ${m.entry}`, `cannot run it: ${r.error.message}`);
  if (r.status !== 0) fail(`run ${m.entry}`, `exit ${r.status}`);
  if (r.stdout !== how.expect) {
    fail(`run ${m.entry}`, `printed ${JSON.stringify(r.stdout)}, expected ${JSON.stringify(how.expect)}`);
  }
}

// 5. The reminder decision contract vectors (NUT-5) and the differential runner self-test (NUT-10).

const contract = run(process.execPath, [fwd("scripts", "reminder_contract.mjs")], { shown: "node" });
if (contract.status !== 0) fail("reminder contract", `exit ${contract.status}`);
const reminderDifftest = run(process.execPath, [fwd("scripts", "reminder_difftest.mjs"), "--self-test"], { shown: "node" });
if (reminderDifftest.status !== 0) fail("reminder difftest", `exit ${reminderDifftest.status}`);
const reminderBinary = run(process.execPath, [fwd("scripts", "reminder_difftest.mjs")], { shown: "node" });
if (reminderBinary.status !== 0) fail("reminder differential", `exit ${reminderBinary.status}`);

// 6. The titles comparison: no unexpected difference, and only the known ones.

const node = (args) => run(process.execPath, [fwd("scripts", "titles_difftest.mjs"), ...args], { shown: "node" });
const cmp = node(["--json"]);
let summary;
try {
  summary = JSON.parse(cmp.out.trim().split("\n").at(-1));
} catch {
  summary = undefined;
}
if (cmp.status !== 0 || !summary) fail("titles comparison", `exit ${cmp.status}`);
if (summary.unexpected !== 0) {
  fail("titles comparison", `${summary.unexpected} case(s) differ beyond the documented ones; run node scripts/titles_difftest.mjs`);
}
if (summary.cases !== TITLES_CASES) {
  fail("titles comparison", `${summary.cases} cases, expected all ${TITLES_CASES}; a missing row must not look like parity`);
}
const known = `${summary.known}`;
if (known !== `${KNOWN_DIVERGENCES}`) {
  fail("titles comparison", `known divergences are [${known}], expected [${KNOWN_DIVERGENCES}] (D-1 in docs/titles-difftest.md). A new known difference needs a doc update.`);
}
console.log(`    ${summary.cases} cases, ${summary.unexpected} unexpected, ${summary.known.length} known (#${known})`);

// 7. Optional: the fixtures regenerate byte-for-byte from the MiPi checkout in MIPI_DIR.

if (!process.env.MIPI_DIR) {
  console.log("skip fixture regeneration: MIPI_DIR is not set; the comparison used the checked-in fixtures.");
} else {
  if (Number(process.versions.node.split(".")[0]) < MIN_NODE_FOR_TS) {
    fail("fixtures", `MIPI_DIR is set, but importing MiPi's TypeScript needs Node ${MIN_NODE_FOR_TS}+ (this is ${process.versions.node}).`);
  }
  const regen = node(["--regen"]);
  if (regen.status !== 0) fail("fixtures", `exit ${regen.status}`);
  const diff = spawnSync("git", ["diff", "--quiet", "--", "scripts/corpus"], { cwd: root });
  if (diff.status === 1) {
    fail("fixtures", "scripts/corpus does not regenerate byte-for-byte from MIPI_DIR. The regenerated files are left in the tree; review with `git diff scripts/corpus`.");
  }
  if (diff.status !== 0) fail("fixtures", `git diff exited ${diff.status}: ${diff.stderr}`);
  const reminder = run(process.execPath, [fwd("scripts", "reminder_fixtures.mjs")], { shown: "node" });
  if (reminder.status !== 0) fail("fixtures", `reminder fixtures exited ${reminder.status}`);
  const rdiff = spawnSync("git", ["diff", "--quiet", "--", "fixtures/reminder-decision"], { cwd: root });
  if (rdiff.status === 1) {
    fail("fixtures", "fixtures/reminder-decision does not regenerate byte-for-byte from MIPI_DIR. The regenerated files are left in the tree; review with `git diff fixtures/reminder-decision`.");
  }
  if (rdiff.status !== 0) fail("fixtures", `git diff exited ${rdiff.status}: ${rdiff.stderr}`);
  console.log("    fixtures regenerate byte-for-byte");
}

// ---- summary ------------------------------------------------------------

console.log(
  `ok smoke: commit ${commit}, ${process.platform} ${process.arch}, blood ${found}, clang ${ccVersion}` +
    `${ldVersion ? `, ${ldVersion}` : ""}, node ${process.version}`,
);
