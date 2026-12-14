# Call.md contributor and agent guide

Call.md 2.0 is a meeting recorder: a Claude Code plugin (`.claude-plugin/`, `skills/`, `hooks/`, `monitors/`, `scripts/`) and an Electron app (`recorder/`) built for macOS, Windows and Linux. Never commit credentials, recordings, build output (`dist/`) or local agent context.

## Before you change anything

Contributions come as pull requests against `main`, as [CONTRIBUTING.md](CONTRIBUTING.md) says. The maintainers keep their release process and test-machine notes in their own pages. Say in the pull request what a person will see differently, and why.

## Rules that hold in this repository

- The maintainers set version numbers, merge, and build release files, which come only from a clean checkout of `main` that passes `node scripts/release-preflight.mjs`.
- Every Mac change must also work on Windows and Linux: check the macOS-only gates and Mac wording, and the build scripts' file lists.
- Shipped code and docs are written for the public: no people's names, colleagues' email addresses, private decision numbers or internal links.

## Checks

Use Node 22.12 or later. Recorder: `npm test` in `recorder/`. Plugin and build: `node --test test/*.test.mjs` from the root. Interface: `node test/app-check.mjs`. The apps are built with `scripts/build-standalone.mjs` (macOS), `scripts/build-windows.mjs` and `scripts/build-linux.mjs`; each says at its top how to run it. After a release, `node scripts/release-cleanup.mjs` lists build leftovers that can be removed; `--apply` removes them.
