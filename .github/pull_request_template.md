## What changes for users?

Ask a maintainer to apply exactly one type label from `feature`, `fix`, `improvement`, `breaking`, `docs` or `chore`

Changelog fragment under `changelog.d/` (or explain why no user-facing line is needed; do not edit `CHANGELOG.md`)

## Journeys

Which golden paths in [RELEASING.md](../RELEASING.md#golden-paths) this touches, on which platforms, and which were re-run (on a real machine for native windows, input, scaling or fonts):

```
Journeys: G4, G7
Platforms: Windows changes; Mac and Linux unchanged by design
Re-run: G4 and G7 on a real Windows PC at 150%
```

## Behaviour

- Behaviour: Which flows change on macOS, Windows and Linux? Say if none change.
- Scenarios: Name the rows updated in docs/scenarios.md, including their Platforms cells, or explain why none change.
- Differences: Which platform differences were added or removed? Is each listed in Platform differences, with a reason and source? Say where, keeping private links out of the PR.

## Compatibility and verification

- What happens to existing calls, settings, integrations and updates? Include migration steps for breaking changes.
- Which checks passed? Include the systems tested and any gaps.
