# Releasing Call.md

Ship at most **one new capability per release**. A release can include one `feature` PR and any number of `fix` and `improvement` PRs. Fixes and improvements alone produce a PATCH release. Use the public [Call.md repository](https://github.com/video-db/call.md) for every branch, PR and tag. Only the release owner publishes.

## Choose a version

Apply exactly one type label per PR. Other labels are fine. Use stable [Semantic Versioning](https://semver.org/) and take the highest impact since the last release.

| Label | Impact | Example from 2.0.10 |
| --- | --- | --- |
| `breaking` | MAJOR | 3.0.0 removes a plugin command, changes a required CLI argument or MCP response incompatibly, or makes a previously supported saved call, settings file or update path unusable without manual migration. |
| `feature` | MINOR | 2.1.0 adds one optional plugin skill, CLI flag, MCP tool or app setting while preserving existing behavior and data. |
| `fix` | PATCH | 2.0.11 restores expected behavior such as saving a recording, reading an existing setting or upgrading from a supported version. |
| `improvement` | PATCH | 2.0.11 polishes an existing capability, such as cleaning up the in-app meeting page. An improvement does not count toward the one-feature limit. |
| `docs`, `chore` | No release alone | Documentation, tests and release tooling with no change to the product. |

One feature PR owns the capability. Split unrelated features across releases. If that feature itself breaks compatibility, label it `breaking` and count it as the one feature during review. Document migration and recovery before merging. A seamless data migration or a compatible updater bridge can preserve compatibility. Review the user-visible change when selecting its label.

## Plan and merge

Call.md stays on release branches. Never merge a release branch into `main`. The one exception for `main` is a documentation pull request after each published version. It brings the README and guide up to date, and these process pages when they changed. Leave [the 2.1.0 release pull request](https://github.com/video-db/call.md/pull/98) unmerged. The active branch is `release/2.3.0`.

1. Use Node 22.12+, Git and authenticated GitHub CLI with a complete clone. Fetch release branches and tags. Check that the latest stable tag matches the last published version.
2. For an existing release, use its branch. To start a new release, plan the first change from the last published tag with `--plan feature`, `--plan fix`, `--plan improvement` or `--plan breaking`. Create `release/X.Y.Z` at that tag using the computed version. For example, to work on the current release:

```sh
git fetch origin release/2.3.0 --tags
git switch -c my-change origin/release/2.3.0
```

3. Branch from that release branch for every change, including documentation, maintenance and tooling. Target the same release branch with the PR. For a user-visible change, add a fragment file under [changelog.d/](changelog.d/README.md) with one `- ` bullet in product language instead of editing [CHANGELOG.md](CHANGELOG.md) directly, and check it with `node scripts/assemble-changelog.mjs --check`. Lead with the outcome in 15 words or fewer on one line, excluding any optional bold platform label. Omit explanations. Add pull request links to the GitHub release body only.
4. Check recorder and root tests, affected interface walkthroughs and platform parity. Review public copy, outgoing commits and messages for sensitive data. Apply one type label before merging. Use merge commits or squash merges for individual changes. Put each pull request's entry in its own [changelog.d/](changelog.d/README.md) file so parallel changes do not conflict on [CHANGELOG.md](CHANGELOG.md).
   - Test any code that parses a VideoDB API response against a real payload recorded from the API. Keep the returned keys and types intact. Do not substitute a hand-written fixture.
   - Any script or test that uses a VideoDB key sets the API base URL explicitly and refuses to run if it is missing, so a key never reaches the wrong environment.
   - Never commit key-shaped literals, even fake ones. This includes PEM key blocks and realistic key or token strings. Build test values at runtime or use obvious placeholders. If a commit contains one, rewrite the PR branch to remove it from the entire history.
5. Run `node scripts/next-version.mjs` on the updated release branch **without** a plan. It reads merged PRs with `gh`, matches merge SHAs in the reachable tag-to-HEAD range and explains each label. It rejects missing or conflicting types, multiple feature PRs and unmatched first-parent commits. Use PRs for all changes. Do not rebase-merge or cherry-pick away their merge history. If the result changes, agree on the new scope and move the release work to the correctly named branch before freezing. Never discard an existing branch or its PRs.

Reviewers check the **Behaviour** note alongside **Journeys**. Block a missing note or one that disagrees with the diff. Update the affected rows and Platforms cells in [scenarios](docs/scenarios.md) in the same PR. Record each intentional platform difference and its reason. On merge, give the documentation owner the merge SHA. Update affected interface flows, state tables, differences and source links that day, then move the guide pin to the release head even for a merge that leaves flows unchanged.

## Golden paths

Every release candidate passes these on real machines before it is published, step by step against the previous release. Each PR names the paths it touches in its **Journeys** section and re-runs them on the platforms it changes. A change to native windows, input, display scaling or fonts stays on hold until its paths are re-run on a real machine.

| # | Path | Passes when |
| --- | --- | --- |
| G1 | Test a fresh install and an update from the live version with Call.md open. On Ubuntu, if 2.0.10 won’t start, follow the [two-step recovery](README.md#download) instead. Remove the package before installing the new .deb. | The new version opens. Settings and calls survive the update or recovery. |
| G2 | Sign out and sign in | Back to the signed-in window, on the right account |
| G3 | Record two minutes with both voices, then Stop | Processing turns to Ready; transcript, summary and playback work (audio only on Ubuntu) |
| G4 | The floating controls: first click after launch and after hide and show, drag, ⋮, right-click, automatic shrink and peek, Stop | Every first click works. The bar shrinks to ■ time by default and stays full with the switch off. Hovering the screen icon causes no shake. Stop stops once. Clicks around the controls reach the app behind |
| G5 | Open Settings from the window and from ⋮. Try every tab. On Windows, run the [2.1.0 Settings checks](#windows-settings-checks-for-210) | Every tab and its controls respond. The window accepts clicks after Settings closes |
| G6 | The screen button before and during a call. Mac: the chooser (Audio only, a window, a display). Windows: the chooser (Audio only or a display). Ubuntu: no screen button | What its label promises happens; the recording has the chosen video (Mac, Windows); on Ubuntu the recording is audio only and plays |
| G7 | During a call, drag the pop-out transcript beside the bar. Resize, dock and reopen it. Search and type in Ask. Bring Calls, Settings and another app forward in turn. On Windows, close Calls with × and check its taskbar icon and jump list when idle, recording and paused. | Dragging keeps the size. Dock returns the transcript to the bar. Reopening restores the size within the work area. Search finds matches and Ask accepts typing. The transcript stays above Calls, Settings and other apps while recording or paused, never takes focus until clicked, and closes at Stop. Calls stays on the Windows taskbar with no red dot. Right-click shows **New Recording** when idle or **Stop Recording** while recording or paused. **Settings** and **Quit Call.md** remain available. |
| G8 | Coming up and Join and record | The right meetings; Join opens the meeting and records |
| G9 | A calendar reminder before a meeting: Join and record | Join and record works on the first click before the reminder expires, five minutes after the start, even under the pointer |
| G10 | Where call detection is supported, the card for a detected call: point at it past 30 seconds, then move away | It offers Record, not Join; it stays while pointed at, then goes away after its remaining time |
| G11 | Quit idle and while recording, then relaunch | Idle quits; recording asks first; the controls and settings come back |
| G12 | The window, controls, Settings, reminder and pop-out in light and dark, at 100% and 150% on Windows | Crisp, even type; nothing clipped; colours as before |

Run them on a Mac, a Windows 11 PC at its everyday scaling and Ubuntu with X11 and Wayland. Screenshot each step beside the previous release's. A difference that the changelog doesn't explain blocks the release until it is fixed or accepted.

When the previous release can't run a step, record that step as unavailable and compare with the last release where it worked, if it is comparable. On Ubuntu, 2.0.10 could not start for normal users, so its steps are unavailable there and the comparison uses the last working Ubuntu release. A path the previous release didn't have, such as Coming up in 2.1.0, is marked **new** and checked against its expected result instead of a baseline.

### Windows Settings checks for 2.1.0

**Both checks must pass on the release candidate before publishing 2.1.0.** Run them for G5 and G12 on a disposable Windows 11 desktop at 150% scaling. If either fails, fix it forward on the release branch, build a new candidate and rerun both checks before publishing.

Use an isolated test profile in a local QA copy of the candidate. Keep real account data out of screenshots. Hold only the first Settings data reply each time Settings opens. Keep the app’s layout flags and exclude the held replies from timing results.

1. **Native Assistants layout on first open and return.** Open Assistants directly before the Settings pane is ready. Navigate away and open it again. Test both visits in light and dark themes, signed out and signed in. For the signed-in case, label the fixture and use matching synthetic data for the layout flags and reply without signing in or sending account requests. Capture the app content layer, the pane with the reply held and the filled pane after releasing it. Tabs and labels must appear immediately with no blank pane. The app choices, chat, summary and meeting card edges must stay in place across all three captures.
2. **Tab-click race.** Open Settings targeting the recording shortcut (`key-record`). Click About before releasing the reply. About must remain selected and focused after the reply arrives. Repeat from `meetings-setup`. About must remain selected and focused, and the setup sheet must stay closed. Repeat without clicking About and verify that the sheet opens. Leave Settings from the open sheet and immediately reopen About. The sheet must stay closed.

Quit the isolated app and verify that its processes exit. Record the build ID, scale, labelled screenshots and results for both checks with the release attempt. Share the evidence with design and the release owner.

## Freeze and build

- [ ] Before freeze, verify the scenarios against the app and review Platform differences against each system's golden paths. Check that the interface guide pins the exact release branch head. Repeat after the version bump and any later merge.

The repository root is the installed plugin. Keep its top level free of npm manifests and lockfiles. From the root of each clean checkout, run `npm ci --prefix tools/ui-states --ignore-scripts` before the full root suite or release preflight. Only the guide checker needs these development dependencies. Set `CALL_MD_UI_STATES` to the local path of the current `ui-states.md` guide. Give it one full commit link of the form `https://github.com/video-db/call.md/tree/<40-character SHA>`. Put literal interface text in double quotes on one line. Quote only fixed fragments around dynamic values. Use curly quotes for interface text inside Mermaid diagrams. The checker compares each fragment with a single JavaScript string or template segment, HTML text node or interface attribute in the committed app and plugin. It cannot prove the text appears in the correct state. Run `node scripts/check-ui-states.mjs` after the version is set. Release preflight runs the same check and fails on a missing guide, stale pin or missing text. Keep the release branch available through preflight. For offline guide diagnostics only, `node scripts/check-ui-states.mjs --no-fetch` uses the cached ref. Release preflight always fetches the release branch.

Prepare and check the release on a clean preparation branch created from the release branch.

```sh
node scripts/bump-version.mjs
node scripts/bump-version.mjs --notes
git status --short
git diff --check
git diff
npm --prefix recorder test
node --test test/*.test.mjs
```

The bump computes the version again and uses `gh` to find merged pull requests since the last stable tag. It matches each [fragment](changelog.d/README.md) to the change that added its file, even when a later change edited the wording. An unmatched or ambiguous addition, missing or conflicting release labels, or stale metadata stops assembly before files change.

The bump validates the manifests, lockfile, README and guide downloads, Ubuntu commands and changelog order. It updates the versions, promotes Unreleased to the numbered section and removes the consumed fragments. If a deletion fails after the changelog was written, remove the named leftovers by hand. Preflight rejects outstanding fragments.

Review and include the new `docs/release-notes/X.Y.Z.json` file in the bump's `chore` PR. It preserves the final bullet, filename, pull request number and type for each entry. If you assembled separately, the bump also removes the temporary `Unreleased.json`. If follow-up pull requests refine the same outcome without their own fragments, list their numbers in the original entry’s optional `related` array. The release body links them in order on that same line. Keep the JSON and the changelog in sync. Review the complete diff and the rendered notes before submitting.

After the bump PR merges, check the included PRs, computed version and changelog again. Build release files and test binaries only from a clean checkout of the matching release branch head. Set `VERSION` to the version without a leading v. In a clean worktree with the guide configured, run:

```sh
set -eu
git fetch origin "refs/heads/release/$VERSION:refs/remotes/origin/release/$VERSION" --tags
git switch --detach "origin/release/$VERSION"
git rev-parse HEAD
npm ci --prefix tools/ui-states --ignore-scripts
node scripts/next-version.mjs
node scripts/release-preflight.mjs
```

Preflight derives the branch from the plugin version and requires HEAD to match its remote tip. Each platform build command and `publish-update.mjs` repeat the clean checkout and remote head checks. Use a Git checkout with access to origin on every build machine. Stop if the version, scope, release label history or checkout differs. Record the full SHA and repeat preflight after any later merge.

If preflight cannot read the notary profile, it may still be present. Have the owner unlock the Mac and retry while their session is active.

## Verify one attempt

- Reserve a build record named `X.Y.Z-N.json` before building, starting at attempt 1 for each version. Record the release branch SHA, UTC start, PRs, affected stories, documentation review and evidence. A rebuild or repackaging needs a new attempt, even for the same commit. Retain failed attempts and repeat checks on changed bytes.
- Build both Mac architectures, Windows x64 and Ubuntu x64 from the same SHA. Follow the instructions in [Mac](scripts/build-standalone.mjs), [Windows](scripts/build-windows.mjs) and [Linux](scripts/build-linux.mjs). Verify signing policy, package contents, analytics configuration, delivery and opt-out. Test fresh installs, a real upgrade from the live version and recording on every platform.
- On a Windows 11 desktop, run `npm --prefix recorder test` with the release Electron version. The Windows input check verifies the native targets of a painted control and its transparent margin before and after hiding the window. On a dedicated interactive desktop, set `CALL_MD_TEST_NATIVE_CLICKS=1` for this run to also send real mouse clicks to the control and test editor. Leave this unset when using the desktop for anything else. Also hide and show the installed controls from the tray, then try the first click and a drag with another app in front. Verify the other app keeps the keyboard.
- Every build carries Claude Desktop's extension at `plugin/extension/call-md.mcpb` inside the app ([build script](scripts/build-mcpb.mjs)). 2.2.0 ships it unsigned: leave `CALL_MD_MCPB_CERT` and `CALL_MD_MCPB_KEY` unset, and check that each build prints "Claude Desktop extension: unsigned." Claude Desktop shows it as an unsigned extension. Unpack one copy per attempt and run `npx @anthropic-ai/mcpb@2.1.2 validate manifest.json` in that folder. Signing it later needs a signing certificate and key of its own; never export the Apple Developer ID key for it.
- The disk addon (`native/disk`) is built before a release attempt, once per target, with [its build script](scripts/build-disk-native.mjs) and the pinned recipe. Windows and Linux come from the [Disk addon workflow](.github/workflows/disk-addon.yml), both Mac files from the release Mac. Never ship a file whose `provenance.json` lists `open_pins` or says `development`. Keep each `provenance.json` with the build record. Sign both Mac files with the Developer ID, hardened runtime and a timestamp first, then put the SHA-256 of the final bytes of all four in `recorder/lib/release.json` and the files in `native/disk/release/`. Every build stops when one is missing, changed, for another computer, in the product twice or not working. The Mac and Ubuntu builds use the addon on the spot. The Windows installer is packed on a Mac, so also run [the probe](scripts/lib/disk-probe.cjs) on the installed app's `runtime` folder on Windows 11.
- On Ubuntu, list the built DEB with `dpkg-deb --contents`. Check that everyone can read every path under `/opt/Call.md`, traverse directories and run the executables. Verify the update ZIP contains the same DEB with mode 0644 and launch both installs as a normal user.
- Keep the [Mac stepping stone](scripts/lib/stepping-stones.mjs) and both published 2.0.9 ZIPs available. Macs on 2.0.5–2.0.8 must install 2.0.9 before the Developer ID build. Test the staged and direct paths on arm64 and x64. Document Rosetta coverage separately from native Intel. Copies older than 2.0.5 need a manual reinstall.
- Run `node scripts/publish-update.mjs` on the built SHA. Verify all eight packages and SHA-256 sidecars, per-platform manifest digests and all three feeds with the shipped update key. Keep evidence and credentials outside the public repository.
- Run every [golden path](#golden-paths) on the built packages on real machines and record the results with the attempt.
- Run the release owner's pre-publication check against the clean public checkout and the build record for this version and attempt. Only live verification may still be pending. A failed or missing check blocks publication. Keep the release branch at the built SHA through live verification.

## Publish, tag and announce

1. The release owner publishes **once** to the `call.md` project. Include both DMGs, the EXE, the DEB, all four update ZIPs and all three signed feeds together. Never replace a published version.
2. Verify the live version pointer, feed bytes and signatures, all advertised downloads against recorded sizes and hashes, and an installed update from the published feed. Record the results in the same build record and run the live verification check. Stop before tagging or announcing if the check fails or evidence is missing. Any product correction ships in a new version.
3. Set `BUILT_SHA` from the attempt record and `VERSION` to the released number without a leading v. From the verified checkout, run the following with permission to publish the tag. Never move an existing tag.

```sh
set -eu
git fetch origin "refs/heads/release/$VERSION:refs/remotes/origin/release/$VERSION" --tags
test "$(git rev-parse HEAD)" = "$BUILT_SHA"
test "$(git rev-parse "refs/remotes/origin/release/$VERSION")" = "$BUILT_SHA"
test "$(node -p "require('./.claude-plugin/plugin.json').version")" = "$VERSION"
git tag -a "v$VERSION" "$BUILT_SHA" -m "Call.md $VERSION"
git push origin "refs/tags/v$VERSION"
notes=$(mktemp)
node scripts/bump-version.mjs --notes > "$notes"
gh release create "v$VERSION" --verify-tag --draft --title "Call.md $VERSION" --notes-file "$notes"
rm "$notes"
```

4. Review the version-specific notes, upgrade instructions and four installer links on `artifacts.videodb.io`. `node scripts/bump-version.mjs --notes` renders the manifest version offline, including after tagging. Pass `--notes X.Y.Z` to render an earlier version with saved metadata. Features appear under New, improvements under Improved and fixes under Fixed. Empty sections and other labels are omitted. Review breaking changes and add any required migration instructions to the draft. The Download table uses the same installer URLs as the README. The release owner publishes the GitHub Release and announces it. Keep binaries on the distribution service.

The first public baseline, [v2.0.10](https://github.com/video-db/call.md/tree/v2.0.10), points to the public source snapshot for the already shipped release. Later test changes are outside that tag.
