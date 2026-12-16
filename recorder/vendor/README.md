# Vendored packages

`videodb-0.4.3-f10a5eb.tgz` is the build of the VideoDB Node SDK (`videodb` 0.4.3) that this version of Call.md is tested with: `npm pack` of the SDK's `release-0.4.3` branch at commit `f10a5eb`, built with `VIDEODB_SKIP_CAPTURE_INSTALL=1` so no capture program is packed. It is vendored here until that version is on npm, and `recorder/package.json` installs it from this folder. Its licence, Apache-2.0, is inside the archive (`package/LICENSE`).

- SHA-256 of the tarball: `aa08d6d6e1b99672583387eeb5683e7472704e8ea81139993957749064d104c4`
- Call.md pins capture 0.3.9 for macOS arm64 and x64, Windows x64 and Linux x64 in [release.json](../lib/release.json). The installer uses the version and SHA-256 for each platform in place of the SDK’s 0.3.8 defaults. It downloads the archive from `artifacts.videodb.io/capture/v<version>/` and verifies it before installation.
- New since the 27 Nov build: received WebSocket messages no longer add a close listener each (a `MaxListenersExceededWarning` and a slow leak over a long call); sturdier capture downloads at install; raised dependency floors, and `uuid` is no longer a dependency; keyterms and direct alerts on RTStreams. Needs Node.js 22.12 or newer.
- New in 0.3.8 and f10a5eb: `requestPermission()` returns the capture program's real status (granted, denied, restricted or undetermined) instead of "granted" for a permission it only asked about, and capture checks a permission only when the start records what needs it, so the microphone alone records without Screen & System Audio Recording.
- From 0.3.6 (macOS, and Windows through Call.md's pin): an instant start. The start and `recording-started` with `live: "connecting"` mean the file on this computer records; `recording-live` says when the live streams are there, and the `LIVE_UNAVAILABLE` notice that they will not come (the recording is still delivered). `getCapabilities()` says `instantStart`. Also `startSession()` returns the `recordingId`, pause and resume by channel ID, and `live: false` on deferred `startRecording()`.
- From 0.3.5: typed `meeting-detected` and `meeting-ended` events; Linux x64; Windows fixes.

Replace it with the npm release once that version of the SDK is published.

The [Codex adapter](codex-acp/README.md) runs through [the ACP client](../lib/acp.js) for Answers in Call.md and Upcoming meetings.
