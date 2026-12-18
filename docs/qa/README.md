# How Call.md is checked

Three layers, from fastest to slowest. Run the unit tests on every change, the app check when the floating controls or Settings change, and the Mac checklist before every release.

## 1. Unit tests

```
npm ci --prefix tools/ui-states --ignore-scripts  # release checks, from the repository root
npm --prefix recorder test
node --test test/*.test.mjs
```

- `recorder/test/*.test.js` cover the recorder itself: starting, pausing, muting and stopping a recording with fake VideoDB and capture parts, the live transcript, the coach, the review page, sign-in, Settings, menus and the Ask launcher.
- `test/*.test.mjs` cover what Claude sees and runs: the skills, the CLI (`scripts/callmd.mjs`), the tools (the local MCP server, `scripts/mcp-server.mjs`), the standalone app (its starter and its build), the session hook, the live feed (`scripts/monitor.mjs`), the install and the Mac app (`scripts/lib/common.mjs`, `recorder/boot/boot.js`), the follow rules, the README's promises and the one name, Call.md, in everything people read. These run the real scripts as child processes against throwaway data folders, with throwaway Applications and meetings folders (`CALL_MD_APPS_DIR`, `CALL_MD_MEETINGS_DIR`), so they never touch `~/Applications` or `~/Call.md`. Where a case needs a Mac, they make the scripts believe they run on one (`test/sim`), and stand in for the recorder with a small local server.

Also run `claude plugin validate --strict --profile directory .` from the repo root. It checks the manifests, skills, hooks and monitors the way the plugin directory does.

## 2. The app check

`test/app-check.mjs` starts the real recorder app (Electron) on a throwaway data folder and drives the floating controls and Settings through their windows. It needs Electron, a display (`xvfb-run` on Linux) and Playwright, so it is not part of `node --test`. The comment at the top of the file says how to run it. Cases in `docs/scenarios.md` marked "app check" come from here.

`test/app-window-check.mjs` does the same for the Call.md window (Calls, a call's page, Connect and Settings), and `test/review-page-check.mjs` checks a simulated VideoDB page offline. The page check uses headless Playwright. **The Electron checks use your system clipboard.** the Copy link, Copy summary and Copy transcript checks put text on it, so copy anything you need somewhere safe before you run them.

## 3. The Mac checklist

`docs/qa/mac-checklist.md` lists what only a real Mac, real permissions, a real VideoDB account and a real call can show: the first install, the macOS permission prompts, recording both sides, the review page, Ask and updates. Tick every line before a release and note anything that differs from "Expect".

There is no Windows checklist yet; a full pass on a physical PC is still to come.

## Case IDs

Bracketed labels in test names identify cases. Each is a case from the VideoDB team's case catalogue of automated and manual checks. Search the tests for a label to find its coverage. Check [docs/scenarios.md](../scenarios.md) and update the scenario and test together when behaviour changes.
