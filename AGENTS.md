This is a Blood package (`package.blood` + `.blood` files).
Run `blood guide` for syntax/laws, `blood guide std` for typed stdlib signatures, and `blood guide list` for all topics.
Run `blood check` and `blood test` after edits (both auto-sync disk).
Before pushing, run `node scripts/smoke.mjs`: `blood test` alone passes without a C compiler, and the smoke proves the pinned Blood, every entry point and the titles comparison (docs/pinned-build.md).
