# Changelog fragments

Add one `.md` file here for each pull request that makes a user-visible change, instead of editing `CHANGELOG.md` directly. This avoids merge conflicts across parallel pull requests targeting the same release branch.

## Format

Use a short descriptive filename such as `calendar-reminders.md` or `non-call-mic-detection.md`. Include one or more top-level bullet lines in product language (`- **Short title**: what changed for users.`).

- Start each entry with `- `.
- Write in product language (use `Call.md`, never internal file names, pull request numbers, or commit SHAs).
- Leave headings out; `scripts/assemble-changelog.mjs` inserts entries under `## Unreleased`.

## Release assembly

Run `node scripts/assemble-changelog.mjs` during release freeze (or let `node scripts/bump-version.mjs` consume pending fragments automatically) to merge every fragment here into `CHANGELOG.md` and remove the consumed fragment files. Run `node scripts/assemble-changelog.mjs --check` to validate fragment formatting without modifying files.
