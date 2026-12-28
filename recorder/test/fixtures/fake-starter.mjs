// A stand-in adapter for acp.test.js: starts Codex as the real one does on a Mac or Linux (imported spawn) and on
// Windows (required), then two starts that aren't Codex's server.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const codex = process.env.CODEX_PATH;
spawn(codex, ['app-server', '-c', 'x=1'], {});
createRequire(import.meta.url)('child_process').spawn(codex, ['app-server'], {});
spawn(codex, ['--version'], {});
spawn('/u/bin/other', ['app-server'], {});
