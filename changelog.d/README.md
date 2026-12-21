# Changelog fragments

Add one `.md` file here for each pull request that makes a user-visible change, instead of editing `CHANGELOG.md` directly. This avoids merge conflicts across parallel pull requests targeting the same release branch.

## Format

Use a short descriptive filename such as `calendar-reminders.md`. Write one bullet on one line, 15 words or fewer. Lead with the outcome for the user. Omit explanations. For a platform-specific change, start with a bold platform label.

```md
- **Ubuntu:** Call.md starts after an update or reinstall
```

- Start every non-empty line with `- ` (no `* ` bullets, wrapped continuations, or bare prose).
- Write in product language (use `Call.md`, never internal file names, pull request numbers, or commit SHAs).
- Leave headings out; `scripts/assemble-changelog.mjs` inserts entries under `## Unreleased`.
- Keep only `.md` fragment files (and this `README.md`) in `changelog.d/`; non-`.md` files, dotfiles, and subfolders fail validation.

## Release assembly

Run `node scripts/assemble-changelog.mjs` during release freeze (or let `node scripts/bump-version.mjs` consume pending fragments automatically) to append every fragment here into `CHANGELOG.md` without deduplicating text, write atomically, and remove the consumed fragment files. If deleting a fragment fails after `CHANGELOG.md` is updated, the command names the leftover files so you can delete them by hand instead of re-running assembly. Run `node scripts/assemble-changelog.mjs --check` to validate fragment formatting without modifying files.
