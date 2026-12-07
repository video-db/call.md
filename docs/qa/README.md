# How Call.md is checked

Three layers, from fastest to slowest. Run the unit tests on every change, the app check when the floating controls or Settings change, and the Mac checklist before every release.

## 1. Unit tests

```
cd recorder && npm test
node --test test/*.test.mjs
```

- `recorder/test/*.test.js` cover the recorder itself: starting, pausing, muting and stopping a recording with fake VideoDB and capture parts, the live transcript, the coach, the review page, sign-in, Settings, menus and the Ask launcher.
- `test/*.test.mjs` cover what Claude sees and runs: the skills, the CLI (`scripts/callmd.mjs`), the tools (the local MCP server, `scripts/mcp-server.mjs`), the standalone app (its starter and its build), the session hook, the live feed (`scripts/monitor.mjs`), the install and the Mac app (`scripts/lib/common.mjs`, `recorder/boot/boot.js`), the follow rules, the README's promises and the one name, Call.md, in everything people read. These run the real scripts as child processes against throwaway data folders, with throwaway Applications and meetings folders (`CALL_MD_APPS_DIR`, `CALL_MD_MEETINGS_DIR`), so they never touch `~/Applications` or `~/Call.md`. Where a case needs a Mac, they make the scripts believe they run on one (`test/sim`), and stand in for the recorder with a small local server.

Also run `claude plugin validate --strict --profile directory .` from the repo root. It checks the manifests, skills, hooks and monitors the way the plugin directory does.

## 2. The app check

`test/app-check.mjs` starts the real recorder app (Electron) on a throwaway data folder and drives the floating controls and Settings through their windows. It needs Electron, a display (`xvfb-run` on Linux) and Playwright, so it is not part of `node --test`. The comment at the top of the file says how to run it. Cases in `docs/scenarios.md` marked "app check" come from here.

## 3. The Mac checklist

`docs/qa/mac-checklist.md` lists what only a real Mac, real permissions, a real VideoDB account and a real call can show: the first install, the macOS permission prompts, recording both sides, the review page, Ask and updates. Tick every line before a release and note anything that differs from "Expect".

There is no Windows checklist yet; Windows has been tested on virtual machines, and a full pass on a physical PC is still to come.

## Case IDs

Many tests carry an ID in brackets in their name, such as `[REL-17]` or `[INST-31]`. Each is a case from the VideoDB team's case catalogue, which lists every case reviewers have tried, across install, recording, the live feed, the user interface, and security and privacy, with the test that covers it. The catalogue is kept with the team's own pages, so here an ID is a stable label: search the tests for it to find what covers a case. What each case should do is in `docs/scenarios.md`. When behaviour changes, update `docs/scenarios.md` and its test together.
