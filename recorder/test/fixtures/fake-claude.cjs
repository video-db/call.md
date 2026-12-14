'use strict';
// A stand-in `claude -p --output-format stream-json` for claude-direct.test.js, driven by FAKE_CLAUDE:
// ok (progress, a tool, then the answer), auth, limit, slow, crash; `auth status` and `--version` too.
const mode = process.env.FAKE_CLAUDE || 'ok';
const args = process.argv.slice(2);
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
if (args[0] === 'auth') { process.stdout.write(JSON.stringify({ loggedIn: mode !== 'auth', authMethod: process.env.FAKE_METHOD || 'claude.ai' })); process.exit(0); }
if (args[0] === '--version') { process.stdout.write(mode === 'old' ? '1.0.3 (Claude Code)\n' : '2.1.346 (Claude Code)\n'); process.exit(0); }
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
const ev = (event) => out({ type: 'stream_event', event });
const say = (text) => ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
out({ type: 'system', subtype: 'init' });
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
