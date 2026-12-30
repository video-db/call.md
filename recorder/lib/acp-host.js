'use strict';

/**
 * Runs an ACP adapter inside Electron's utility process, which runs Node code in the app while the RunAsNode fuse
 * stays off. The adapter's path is this process's last argument (CALL_MD_ACP_ADAPTER as a fallback). A utility
 * process has no stdin, so the adapter's stdin is this stream, fed by the main process's messages (lib/acp.js
 * utilityFork); its stdout is the process's own, piped to the main process.
 *
 * Anything that stops it is written to stderr as one line starting "acp-host:" with the stage, and it exits with a
 * code per stage, so the main process can say why (lib/acp.js hostError). Never the prompt or the answer.
 */

const EXIT = { argument: 64, stdin: 65, port: 66, load: 67, crash: 70 };
let stage = 'argument';
function fail(error, code = EXIT[stage] || EXIT.crash) {
  try {
    const message = String((error && (error.stack || error.message)) || error).split('\n')[0];
    process.stderr.write(`acp-host: ${stage}: ${message}\n`);
  } catch {
    // no stderr: the exit code still says which stage
  }
  process.exit(code);
}
process.on('uncaughtException', (error) => fail(error, stage === 'running' ? EXIT.crash : EXIT[stage] || EXIT.crash));
process.on('unhandledRejection', (error) => fail(error, stage === 'running' ? EXIT.crash : EXIT[stage] || EXIT.crash));

/**
 * Makes `stream` the adapter's process.stdin. On a Mac or Linux the property is redefined. On Windows, Electron's
 * utility process fixes process.stdin (configurable: false, lib/common/init.ts) as a stream already at its end, so the
 * global `process` the adapter reads becomes a stand-in whose stdin is `stream` and whose everything else is the real
 * process (functions unbound, so their own properties, such as hrtime.bigint, stay).
 */
function useStdin(stream, proc = process, global = globalThis) {
  const desc = Object.getOwnPropertyDescriptor(proc, 'stdin');
  if (!desc || desc.configurable) {
    Object.defineProperty(proc, 'stdin', { configurable: true, enumerable: true, get: () => stream });
    return 'property';
  }
  const stand = new Proxy(proc, { get: (target, key) => (key === 'stdin' ? stream : Reflect.get(target, key, target)) });
  global.process = stand;
  if (global.process !== stand) throw new Error('process.stdin is fixed and the global process cannot be replaced');
  return 'stand-in';
}

/**
 * Adds start arguments to `codex app-server` (lib/acp.js folderOnlyArgs or startArgs, in CALL_MD_CODEX_ARGS): the adapter has no
 * setting for them. It starts Codex with child_process.spawn on every system, imported or required, so both see this.
 * For a folder profile, lib/acp.js checks the active mode before it sends anything.
 */
function startCodexWith(args, codex, childProcess = require('child_process')) {
  const spawn = childProcess.spawn;
  // The adapter and Codex use the host's working folder.
  const cwd = process.cwd();
  childProcess.spawn = (file, given, options) => {
    if (file !== codex) return spawn(file, given, options);
    if (!Array.isArray(given)) return spawn(file, { ...given, cwd });
    const argv = given[0] === 'app-server' ? [...args, ...given] : given;
    return spawn(file, argv, { ...options, cwd });
  };
  require('module').syncBuiltinESMExports();
}

try {
  const path = require('path');
  const { PassThrough } = require('stream');
  const { pathToFileURL } = require('url');

  // The last argument that is a script and not this file (how argv starts differs between Node and a utility process).
  const given = process.argv.slice(1).filter((a) => /\.(m?js|cjs)$/i.test(a) && path.resolve(a) !== __filename).pop();
  const adapter = given || process.env.CALL_MD_ACP_ADAPTER;
  if (!adapter || !path.isAbsolute(adapter)) throw new Error('no adapter path');

  stage = 'stdin';
  const input = new PassThrough();
  useStdin(input);

  stage = 'port';
  if (!process.parentPort) throw new Error('no parent port');
  process.parentPort.on('message', (e) => {
    if (e.data === null) input.end();
    else input.write(String(e.data));
  });

  stage = 'load';
  const startArgs = process.env.CALL_MD_CODEX_ARGS;
  delete process.env.CALL_MD_CODEX_ARGS;
  if (startArgs) startCodexWith(JSON.parse(startArgs), process.env.CODEX_PATH);
  import(pathToFileURL(adapter).href).then(
    () => {
      stage = 'running';
    },
    (error) => fail(error, EXIT.load),
  );
} catch (error) {
  fail(error);
}
