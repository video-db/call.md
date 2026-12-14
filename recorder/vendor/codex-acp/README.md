# codex-acp

`codex-acp.mjs` is `dist/index.js` of [`@agentclientprotocol/codex-acp`](https://github.com/agentclientprotocol/codex-acp) 2.13.0 from npm, unchanged: an Agent Client Protocol adapter for Codex, bundled into one file. Its licence, Apache-2.0, is in `LICENSE`.

Call.md runs it in Electron's utility process (`lib/acp-host.js`, so the RunAsNode fuse stays off) and points `CODEX_PATH` at the Codex the person installed, so the package's own `@openai/codex` dependency is not needed and not shipped (`lib/acp.js`).

- SHA-256 of `codex-acp.mjs`: `a1c465ed2667750c1edf30dd459889bb975f7e011a48ea5f64463687ffe4a23b`
- Answers in Call.md and Upcoming meetings use this adapter on macOS, Windows and Linux. See [host](../../lib/acp-host.js) for the utility process streams and [adapter selection](../../lib/acp.js) for Windows short paths and process cleanup.
- Tested with Codex 0.175.0 on macOS, 10 Dec 2026.

Replace it with a newer `dist/index.js` from npm, and update the version and the hash here; `CODEX_ADAPTER` in `lib/acp.js` names the file.
