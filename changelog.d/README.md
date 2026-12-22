# Changelog fragments

Add one `.md` file here for each pull request that makes a user-visible change, instead of editing `CHANGELOG.md` directly. This avoids merge conflicts across parallel pull requests targeting the same release branch.

## Format

Use a short descriptive filename such as `calendar-reminders.md`. Lead with the outcome for the user. Omit explanations. For a platform-specific change, you may start with a bold platform label. `node scripts/assemble-changelog.mjs --check` enforces one single-line bullet of 15 words or fewer, excluding any leading bold label.

```md
- **Ubuntu:** Call.md starts after an update or reinstall
```

- Start the bullet with `- ` (no `* ` bullets, wrapped continuations, or bare prose).
- Write in product language (use `Call.md`, never internal file names, pull request numbers, or commit SHAs).
- Leave headings out; `scripts/assemble-changelog.mjs` inserts entries under `## Unreleased`.
- Keep only `.md` fragment files (and this `README.md`) in `changelog.d/`; non-`.md` files, dotfiles, and subfolders fail validation.

## Release assembly

Run `node scripts/assemble-changelog.mjs --check` offline to check for one bullet on a single line with at most 15 words. A leading bold label such as `**Ubuntu:**` is excluded from the count. The command leaves all files unchanged.

At freeze, follow the [release guide](../RELEASING.md#freeze-and-build). The bump consumes fragments automatically. If you run `node scripts/assemble-changelog.mjs` separately, commit `docs/release-notes/Unreleased.json` with the changelog and fragment deletions. Assembly uses Git history and GitHub labels to record which pull request added each fragment. It preserves duplicate outcomes and keeps pull request links out of `CHANGELOG.md`. If deletion fails after assembly, remove only the named leftover fragments by hand.
