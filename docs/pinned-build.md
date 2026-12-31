# Reproducing pinned builds

How a clean clone gets the same green run on Linux and Windows, with the compiler this code is validated against. Ref NUT-8.

## What a green run did not prove

Recorded on Windows at `3c01f32`, before the pin and the smoke command existed:

- `blood check` and `blood test` passed with no C compiler installed. Tests run on Blood's built-in VM, so nothing is compiled and neither `main` is built. A missing Clang or MSVC first shows at `blood build`.
- Nothing pinned the compiler. `package.blood` named no `toolchain:`, 0.0.28 had replaced 0.0.26 as the current release, and under 0.0.28 `check`, `test`, `lint` and `build` were all green on this code. Nothing reported that the compiler had changed. A titles binary built by 0.0.28 still matched the fixtures. The pin turns that into a decision instead of an accident.
- The titles comparison could not run on Windows. `titles_difftest.mjs` looked for `.build/titles_cli` without `.exe`.
- `--regen` and `--bench` imported `/home/farmer/MiPi`, one machine's path. Anywhere else they died in a stack trace.

## Setup

| Component | Required | How |
| --- | --- | --- |
| Blood | `0.0.26`, pinned in `package.blood`. Any other version refuses to run | `node scripts/smoke.mjs --pin` prints the version to install. `sh install.sh --version 0.0.26` or `install.ps1 -Version 0.0.26`, from the `v0.0.26` tag of [anomalyco/blood](https://github.com/anomalyco/blood/tree/v0.0.26/tools/install). Both check the archive against the release's `SHA256SUMS.txt` before extracting. |
| Clang | 16 or newer, `clang` on `PATH` or named by `BLOOD_CC` | Linux and macOS: the system Clang. |
| Windows linker | `lld-link`, MSVC C++ Build Tools, Windows SDK | VS 2022 Build Tools with its C++ Clang component provides Clang 19.1.5 and `lld-link` in `VC\Tools\Llvm\x64\bin`. Put that folder on `PATH`. Blood finds the MSVC libraries and the SDK itself, so no developer prompt is needed. |
| Node | 24, for the comparison | The comparison reads the checked-in fixtures. `--regen` and `--bench` import MiPi's `titles.ts` and need Node 24 to strip the types. |
| `MIPI_DIR` | Only for `--regen`, `--bench` and the smoke's fixture check | The absolute path of a MiPi checkout. Unset, those refuse in one line. The comparison does not need it. |

A clean run also starts with an empty store. Blood keeps it in the user cache (`~/.cache/blood`, `%LOCALAPPDATA%\blood\cache`) and `BLOOD_DB=<new directory>` moves it elsewhere.

## The smoke command

```sh
node scripts/smoke.mjs
```

One Node script, so it runs the same way on every platform. It stops at the first failing step and prints each command with its output. That output is the transcript. In order:

1. `blood --version` must equal the pin in `package.blood`.
2. Clang 16 or newer must run, and `lld-link` on Windows. This comes before any test, because `blood test` passes without them.
3. `blood check`, `blood test`, `blood test --engine native`, `blood lint`.
4. Every `pub fn main` in the package is built and run with a recorded input, and must print the recorded output. A `main` with no record fails the run. Invoke an entry point by its path: `blood run mipi.titles.cli.main`. `blood run titles_cli.blood` loads that file alone and rejects `mipi.titles.*` as unbound.
5. `node scripts/reminder_contract.mjs` checks the reminder decision contract vectors: valid inputs satisfy the envelope and facts rules, and invalid inputs are rejected with their stated error and no submission ([reminder-contract.md](reminder-contract.md)). `node scripts/reminder_difftest.mjs --self-test` checks that the differential runner rejects injected wrong deadline, wrong reason, missing row, duplicate ID, malformed output, wrong version and invalid expected-side faults with case and revision, while the identical control passes. `node scripts/reminder_difftest.mjs` runs the built `mipi.reminders.cli.main` over all 12 valid fixtures and requires zero reason or deadline deltas.
6. The titles comparison reports no unexpected difference, only the known ones are cases 38 and 40 (D-1 in [titles-difftest.md](titles-difftest.md)), and the corpus still has all 852 cases.
7. With `MIPI_DIR` set, both the titles fixtures and the reminder expected fixtures must regenerate byte for byte from that checkout. Without it the step prints `skip` and says why.

`BLOOD` names the `blood` executable when it is not on `PATH`.

## When the compiler differs

Blood refuses a manifest pin it cannot satisfy. Recorded on Windows with the official 0.0.26 and 0.0.28 releases:

| Situation | `blood check` prints | Exit |
| --- | --- | --- |
| Pin 0.0.26, compiler 0.0.26 | `ok: check` | 0 |
| Pin 0.0.28, compiler 0.0.26, or the reverse | `toolchain 0.0.28 is not installed; install it with … (or set BLOOD_TOOLCHAIN=local)` | 2 |
| `BLOOD_TOOLCHAIN=0.0.28`, not installed | The same message | 2 |
| Pin older than the compiler allows | `./package.blood pins Blood 0.0.20, which is older than the minimum allowed checkout pin 0.0.26` | 2 |
| Malformed pin | `'toolchain' wants a version pin like "0.0.16"` | 2 |
| `BLOOD_TOOLCHAIN=local`, any pin | `ok: check` | 0 |

The last row is the gap. `BLOOD_TOOLCHAIN=local` is Blood's way to try a checkout on another compiler, and it makes every verb ignore the pin. `blood --version` ignores the pin too. So the smoke command compares the version itself and stops:

```
FAIL toolchain: package.blood pins Blood 0.0.26 but `<path>\blood.exe` is 0.0.28. Install 0.0.26 (docs/pinned-build.md) or point BLOOD at it. BLOOD_TOOLCHAIN=local overrides the manifest pin; unset it.
```

Moving the pin is outside NUT-8. When it moves, change `toolchain:`, rerun the smoke and review the differences. A green VM run is not the evidence.

## CI

[.github/workflows/ci.yml](../.github/workflows/ci.yml) runs the smoke on `ubuntu-24.04` and `windows-2022` on every push and on every pull request. Each job installs Node 24, then the release its tag names with the pinned version, then runs `node scripts/smoke.mjs`. `BLOOD_TOOLCHAIN_AUTO=0` means a missing compiler fails the run instead of being downloaded. Neither job sets `MIPI_DIR`, so both compare against the checked-in fixtures.

## Transcripts

[CI run 53022988264](https://github.com/pilppilo/mipi-blood/actions/runs/53022988264) ran both jobs at `d4dace7`, the commit that added the pin and the smoke command. Each block is that job's `Smoke` step as logged. CI sets no `MIPI_DIR`, so the last step reports the skip. The Linux binary reports its own build id. The store vintage is the same on both systems.

### Linux: ubuntu-24.04

Clang 18.1.3 and Node 24.22.3. `install.sh` from the `v0.0.26` tag installed to `~/.blood/toolchains/v0.0.26`.

```text
# smoke: commit d4dace7, linux x64, node v24.22.3
$ blood --version
    blood 0.0.26 (#9278c48e, store vintage #33f2e756)
$ /usr/bin/clang-18 --version
    Ubuntu clang version 18.1.3 (1ubuntu1)
$ blood check --no-color
    ok: check
$ blood test --no-color
    ok listed=0 picked=9 executed=9 passed=9 failed=0 skipped=0 refused=0
$ blood test --engine native --no-color
    ok listed=0 picked=9 executed=9 passed=9 failed=0 skipped=0 refused=0
$ blood lint --no-color
    ok: 0 lint findings
$ blood build -o .build/main --no-color
    ok: built mipi.main -> .build/main
$ .build/main   (stdin: "")
    hello from mipi
$ blood build mipi.titles.cli.main -o .build/titles_cli --no-color
    ok: built mipi.titles.cli.main -> .build/titles_cli
$ .build/titles_cli   (stdin: "{\"text\":\"Title: Trip to Austin\"}\n{\"text\":\"   \"}\n")
    {"wants_title":false,"first_title":"Title: Trip to Austin","clean_is_some":true,"clean_title":"Trip to Austin"}
    {"wants_title":false,"first_title":"New conversation","clean_is_some":false,"clean_title":""}
$ node scripts/titles_difftest.mjs --json
    {"cases":852,"unexpected":0,"known":[38,40]}
    852 cases, 0 unexpected, 2 known (#38,40)
skip fixture regeneration: MIPI_DIR is not set; the comparison used the checked-in fixtures.
ok smoke: commit d4dace7, linux x64, blood 0.0.26, clang 18.1.3, node v24.22.3
```

### Windows: windows-2022

Clang and `lld-link` 20.1.8, Node 24.24.0. `install.ps1` from the tag verified the archive before extracting it, and found the SDK and MSVC on its own:

```text
Verified SHA-256 (blood-0.0.26-windows-x86_64.zip): 99ce754484151e748bb0a02d67c5e2889c25ba56f1b1a805a28bc4d96d3f3cbb
Staged smoke check passed: blood 0.0.26 (#2be6ca2d, store vintage #33f2e756)
  [ok]   clang.exe     -> C:Program FilesLLVMinclang.exe
  [ok]   lld-link.exe  -> C:Program FilesLLVMinlld-link.exe
  [ok]   LLVM-C.dll    -> C:Program FilesLLVMinLLVM-C.dll
  [ok]   Windows SDK   -> 10.0.26100.0 (x64)
  [ok]   MSVC Tools    -> 14.44.35207 (x64)
```

```text
# smoke: commit d4dace7, win32 x64, node v24.24.0
$ blood --version
    blood 0.0.26 (#2be6ca2d, store vintage #33f2e756)
$ clang --version
    clang version 20.1.8
$ lld-link --version
    LLD 20.1.8
$ blood check --no-color
    ok: check
$ blood test --no-color
    ok listed=0 picked=9 executed=9 passed=9 failed=0 skipped=0 refused=0
$ blood test --engine native --no-color
    ok listed=0 picked=9 executed=9 passed=9 failed=0 skipped=0 refused=0
$ blood lint --no-color
    ok: 0 lint findings
$ blood build -o .build/main --no-color
    ok: built mipi.main -> .build/main.exe
$ .build/main.exe   (stdin: "")
    hello from mipi
$ blood build mipi.titles.cli.main -o .build/titles_cli --no-color
    ok: built mipi.titles.cli.main -> .build/titles_cli.exe
$ .build/titles_cli.exe   (stdin: "{\"text\":\"Title: Trip to Austin\"}\n{\"text\":\"   \"}\n")
    {"wants_title":false,"first_title":"Title: Trip to Austin","clean_is_some":true,"clean_title":"Trip to Austin"}
    {"wants_title":false,"first_title":"New conversation","clean_is_some":false,"clean_title":""}
$ node scripts/titles_difftest.mjs --json
    {"cases":852,"unexpected":0,"known":[38,40]}
    852 cases, 0 unexpected, 2 known (#38,40)
skip fixture regeneration: MIPI_DIR is not set; the comparison used the checked-in fixtures.
ok smoke: commit d4dace7, win32 x64, blood 0.0.26, clang 20.1.8, lld-link 20.1.8, node v24.24.0
```

### Windows: a developer machine, with `MIPI_DIR` set

Windows 11, Clang and `lld-link` 19.1.5 from VS 2022 Build Tools, Node 24.18, installed by the same installer. This is the transcript that exercises the fixture step. It was recorded before the commit existed, from a clone whose code is what `d4dace7` holds, so the first line names that clone's throwaway commit.

```text
# smoke: commit 2bd736d, win32 x64, node v24.18.0
$ blood --version
    blood 0.0.26 (#2be6ca2d, store vintage #33f2e756)
$ clang --version
    clang version 19.1.5
$ lld-link --version
    LLD 19.1.5
$ blood check --no-color
    ok: check
$ blood test --no-color
    ok listed=0 picked=9 executed=0 passed=9 failed=0 skipped=0 refused=0 cached=9
$ blood test --engine native --no-color
    ok listed=0 picked=9 executed=9 passed=9 failed=0 skipped=0 refused=0
$ blood lint --no-color
    ok: 0 lint findings
$ blood build -o .build/main --no-color
    ok: built mipi.main -> .build/main.exe
$ .build/main.exe   (stdin: "")
    hello from mipi
$ blood build mipi.titles.cli.main -o .build/titles_cli --no-color
    ok: built mipi.titles.cli.main -> .build/titles_cli.exe
$ .build/titles_cli.exe   (stdin: "{\"text\":\"Title: Trip to Austin\"}\n{\"text\":\"   \"}\n")
    {"wants_title":false,"first_title":"Title: Trip to Austin","clean_is_some":true,"clean_title":"Trip to Austin"}
    {"wants_title":false,"first_title":"New conversation","clean_is_some":false,"clean_title":""}
$ node scripts/titles_difftest.mjs --json
    {"cases":852,"unexpected":0,"known":[38,40]}
    852 cases, 0 unexpected, 2 known (#38,40)
$ node scripts/titles_difftest.mjs --regen
    wrote 852 cases and TS expectations to scripts/corpus/
    fixtures regenerate byte-for-byte
ok smoke: commit 2bd736d, win32 x64, blood 0.0.26, clang 19.1.5, lld-link 19.1.5, node v24.18.0
```
