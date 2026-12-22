# Contributing

We welcome contributions! Here's how to get started:

## Setup

You need Node.js 22.12 or later.

```bash
git clone --branch release/2.1.2 https://github.com/video-db/call.md.git
cd call.md/recorder
npm ci
npm start
```

`npm start` opens a development copy of the app, with its own data folder in `recorder/.dev-data`. Sign in with a VideoDB account to record; a new account comes with free credits.

## Development

- **App**, `recorder/`: the Electron app, with the floating controls, recording, the live transcript, the coach and the call's page
- **CLI and build scripts**, `scripts/`: the `callmd` commands, the local MCP server, the installer and the build and release scripts
- **Skills**, `skills/`: what Claude reads to record, recap, share and clip
- **Plugin**, `.claude-plugin/`, `hooks/` and `monitors/`: the Claude Code plugin around the app
- **Docs**, `docs/`: the [guide](docs/guide.md), how each case behaves ([scenarios](docs/scenarios.md)) and how quality is checked ([docs/qa](docs/qa/README.md))

## Tests

```bash
npm ci --prefix tools/ui-states --ignore-scripts  # release checks, from the repository root
npm --prefix recorder test       # the app
node --test test/*.test.mjs      # the plugin, the CLI and the builds, from the repository root
```

Run review fixtures with `node --test` and a temporary home. For stdin fixtures, use `node --test-name-pattern=… -` with the same temporary home and set `CALL_MD_DEV=1`. Use the shared test helpers and keep meetings and data under the fixture’s `os.tmpdir()`. The shared helpers refuse plain `node -` without a test context.

A few tests of the root suite depend on the computer they run on; compare with a run on the active release branch when one fails. More under [Development](docs/guide.md#development) in the guide.

## Submitting Changes

1. Fork the repo and branch from the active `release/X.Y.Z` branch for all changes, including release tooling and maintenance
2. Make your changes with clear commit messages
3. Run both test suites, and update the docs that describe what you changed in the same PR
4. Check that a change made on one system also works on the others: Call.md runs on macOS, Windows and Linux
5. Open a PR against the same base. Request one type label from the [release guide](RELEASING.md) and add a changelog fragment under [`changelog.d/`](changelog.d/README.md) with a product-language bullet for a user-visible change instead of editing [CHANGELOG.md](CHANGELOG.md). Check fragments with `node scripts/assemble-changelog.mjs --check`. If no release branch exists, agree on the scope with a maintainer first.

Never commit credentials, recordings or build output (`dist/`). Read [AGENTS.md](AGENTS.md) for the rules that hold in this repository, and the [Code of Conduct](CODE_OF_CONDUCT.md).

## Issues

Report bugs or request features at [GitHub Issues](https://github.com/video-db/call.md/issues). For a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## License

Contributions are licensed under [MIT](LICENSE).
