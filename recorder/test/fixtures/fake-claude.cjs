'use strict';
// A stand-in `claude -p --output-format stream-json` for claude-direct.test.js, driven by FAKE_CLAUDE:
// ok (progress, a tool, then the answer), read (files, within its limits), auth, limit, offline, slow, reading (a tool, no text), silent, crash, old; `auth status` and `--version` too.
const mode = process.env.FAKE_CLAUDE || 'ok';
const args = process.argv.slice(2);
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
if (args[0] === 'auth') { process.stdout.write(JSON.stringify({ loggedIn: mode !== 'auth', authMethod: process.env.FAKE_METHOD || 'claude.ai' })); process.exit(0); }
if (args[0] === '--version') { process.stdout.write(mode === 'old' ? '1.0.3 (Claude Code)\n' : '2.1.346 (Claude Code)\n'); process.exit(0); }
// Before 2.1.248 there is no --restricted: the real one says so and runs nothing.
if (mode === 'old' && args.includes('--restricted')) { process.stderr.write("error: unknown option '--restricted'\n"); process.exit(1); }
if (process.env.FAKE_CLAUDE_ARGS) require('fs').writeFileSync(process.env.FAKE_CLAUDE_ARGS, JSON.stringify(args));
if (args[args.indexOf('--output-format') + 1] === 'json') {
  if (mode === 'early') process.exit(1);
  // complete(): the prompt on stdin, one JSON result.
  let input = '';
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    if (process.env.FAKE_CLAUDE_STDIN) require('fs').writeFileSync(process.env.FAKE_CLAUDE_STDIN, input);
    if (mode === 'crash') { process.stderr.write(input); process.exit(2); }
    if (mode === 'echo-error') return out({ type: 'result', is_error: true, result: input });
    if (mode === 'nonzero') process.exitCode = 1;
    if (mode === 'wrong') return out({ type: 'result', subtype: 'error_max_turns', is_error: false, result: 'partial' });
    if (mode === 'slow') return void setTimeout(() => {}, 60000);
    if (mode === 'auth') { out({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login' }); process.exit(1); }
    if (mode === 'limit') { out({ type: 'result', subtype: 'success', is_error: true, result: 'Claude AI usage limit reached|1765000000' }); process.exit(1); }
    out({ type: 'result', subtype: 'success', is_error: false, result: `{"overview":[{"text":"Read ${input.length} characters","source":0}]}` });
  });
  return;
}
// Reads each of FAKE_CLAUDE_READ (JSON paths) as the real one does with these arguments (tried with 2.1.358): Read has
// to be among its tools, and with --restricted a file has to be in its working folder or the one added for reading, links followed.
if (mode === 'read') {
  const fs = require('fs');
  const path = require('path');
  const after = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
  const tools = after('--tools') === null ? ['Read', 'Bash'] : after('--tools').split(',');
  const here = fs.realpathSync(process.cwd());
  const roots = [here];
  if (after('--add-dir')) roots.push(fs.realpathSync(after('--add-dir')));
  const words = JSON.parse(process.env.FAKE_CLAUDE_READ).map((file) => {
    const real = fs.realpathSync(path.resolve(here, file));
    const inside = roots.some((root) => {
      const rel = path.relative(root, real);
      return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    });
    return tools.includes('Bash') || (tools.includes('Read') && (inside || !args.includes('--restricted'))) ? fs.readFileSync(real, 'utf8').trim() : 'refused';
  });
  out({ type: 'stream_event', event: { type: 'message_start' } });
  out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: words.join('\n') } } });
  return out({ type: 'result', subtype: 'success', is_error: false, result: words.join('\n') });
}
if (mode === 'offline') { out({ type: 'result', subtype: 'success', is_error: true, result: 'fetch failed: ECONNREFUSED' }); process.exit(1); }
const ev = (event) => out({ type: 'stream_event', event });
const say = (text) => ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
out({ type: 'system', subtype: 'init' });
if (mode === 'silent') return void setTimeout(() => {}, 60000);
if (mode === 'reading') { ev({ type: 'message_start' }); ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Read' } }); return void setTimeout(() => {}, 60000); }
if (mode === 'crash') process.exit(2);
if (mode === 'auth') { out({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login' }); process.exit(1); }
if (mode === 'limit') { ev({ type: 'message_start' }); say('Checking'); out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Claude AI usage limit reached|1765000000' }); process.exit(1); }
if (mode === 'slow') { ev({ type: 'message_start' }); const t = setInterval(() => say('.\n'), 20); setTimeout(() => clearInterval(t), 60000); return; }
ev({ type: 'message_start' });
say("I'll read the transcript ");
say('to check the price.');
ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'Read' } });
ev({ type: 'message_start' });
say('We agreed on ');
say('$40 a seat (0:12).');
ev({ type: 'message_start' });
say('Next: send the contract.');
out({ type: 'result', subtype: 'success', is_error: false, result: 'We agreed on $40 a seat (0:12).' });
