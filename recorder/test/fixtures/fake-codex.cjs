'use strict';
// For acp.test.js, preloaded into the host: the program at CODEX_PATH is this file instead, a stand-in for `codex app-server`.
// It answers what the vendored adapter asks and, like Codex, works out each session's settings: the person's own,
// then the start arguments, then what the session and the question bring. FAKE_CODEX_LOG gets a line for each.
const fs = require('fs');
if (process.env.FAKE_CODEX !== 'server') {
  const childProcess = require('child_process');
  const { spawn } = childProcess;
  childProcess.spawn = (file, args, options) => (file === process.env.CODEX_PATH ? spawn(process.execPath, [__filename, ...args], { ...options, shell: false, env: { ...process.env, FAKE_CODEX: 'server' } }) : spawn(file, args, options));
} else {
  const PERSON = { sandbox: 'danger-full-access', approval: 'on-request', reviewer: 'auto_review' };
  const FEATURES = { shell_tool: true, view_image: true, hooks: true, memories: true, apps: true, plugins: true };
  const KEYS = { sandbox_mode: 'sandbox', approval_policy: 'approval', approvals_reviewer: 'reviewer', default_permissions: 'sandbox' };
  const MODES = { readOnly: 'read-only', workspaceWrite: 'workspace-write', dangerFullAccess: 'danger-full-access' };
  const kept = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v));
  const start = Object.fromEntries(process.argv.flatMap((a) => { const m = a.match(/^(\w+)="(.*)"$/); return m && KEYS[m[1]] ? [[KEYS[m[1]], m[2]]] : []; }));
  const startFeatures = Object.fromEntries(process.argv.flatMap((a) => { const m = a.match(/^features\.(\w+)=(true|false)$/); return m ? [[m[1], m[2] === 'true']] : []; }));
  const note = (o) => fs.appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify(o)}\n`);
  const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  const profileOf = (settings) => (/^callmd-/.test(settings.sandbox || '') ? settings.sandbox : null); // the folder limit's
  const threads = {};
  const answers = {
    initialize: () => ({ userAgent: 'codex/0.180.0', codexHome: '/u/.codex', platformFamily: 'unix', platformOs: 'macos' }),
    'account/read': () => ({ account: { type: 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: true }),
    'config/read': () => ({ config: { approval_policy: { ...PERSON, ...start }.approval, approvals_reviewer: { ...PERSON, ...start }.reviewer }, origins: {}, layers: [] }),
    'permissionProfile/list': () => ({ data: profileOf(start) ? [{ id: start.sandbox, description: null, allowed: true }] : [], nextCursor: null }),
    'model/list': () => ({ data: [{ id: 'm', model: 'm', displayName: 'M', description: '', hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }], defaultReasoningEffort: 'low', inputModalities: ['text'], supportsPersonality: false }], nextCursor: null }),
    'thread/start': (p) => {
      const id = `t${Object.keys(threads).length + 1}`;
      const c = p.config || {}; // above the start arguments, and its features table replaces theirs
      const features = { ...FEATURES, ...(c.features || startFeatures) };
      threads[id] = { ...PERSON, ...start, ...kept({ sandbox: c.default_permissions || c.sandbox_mode, approval: c.approval_policy, reviewer: c.approvals_reviewer }), ...kept({ sandbox: p.sandbox, approval: p.approvalPolicy, reviewer: p.approvalsReviewer }) };
      note({ session: id, ...threads[id], off: Object.keys(features).filter((f) => !features[f]).sort() });
      const profile = profileOf(threads[id]);
      return { thread: { id, preview: '', ephemeral: Boolean(p.ephemeral), turns: [], status: { type: 'idle' }, path: null, cwd: p.cwd, name: null }, model: 'm', modelProvider: 'openai', serviceTier: null, cwd: p.cwd, approvalPolicy: threads[id].approval, approvalsReviewer: threads[id].reviewer, sandbox: { type: 'readOnly' }, reasoningEffort: 'low', activePermissionProfile: profile && { id: profile } };
    },
    'thread/name/set': (p) => {
      if (process.env.FAKE_CODEX_NAMES === 'refused') throw new Error('no names here');
      note({ named: p.threadId, name: p.name });
      return {};
    },
    'turn/start': (p) => {
      const now = { ...threads[p.threadId], ...kept({ sandbox: p.permissions || MODES[(p.sandboxPolicy || {}).type], approval: p.approvalPolicy, reviewer: p.approvalsReviewer }) };
      note({ turn: p.threadId, ...now, text: p.input.map((i) => i.text).join('') });
      const turn = { id: `u${p.threadId}`, items: [], status: 'inProgress', error: null };
      const say = () => {
        const item = { type: 'agentMessage', id: `a${p.threadId}`, text: '{"title":"Done"}', phase: null };
        send({ method: 'turn/started', params: { threadId: p.threadId, turn } });
        for (const on of ['started', 'completed']) send({ method: `item/${on}`, params: { threadId: p.threadId, turnId: turn.id, item: { type: 'userMessage', id: `q${p.threadId}`, content: p.input } } });
        // The first session answers a little later.
        setTimeout(() => {
          send({ method: 'item/agentMessage/delta', params: { threadId: p.threadId, turnId: turn.id, itemId: item.id, delta: item.text } });
          send({ method: 'item/completed', params: { threadId: p.threadId, turnId: turn.id, item } });
          send({ method: 'turn/completed', params: { threadId: p.threadId, turn: { ...turn, items: [item], status: 'completed' } } });
        }, p.threadId === 't1' ? 400 : 0);
      };
      setTimeout(say, 10);
      return { turn };
    },
  };
  require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
    const m = JSON.parse(l);
    if (m.id === undefined) return;
    try {
      send({ id: m.id, result: answers[m.method] ? answers[m.method](m.params || {}) : { data: [], nextCursor: null } });
    } catch (error) {
      send({ id: m.id, error: { code: -32000, message: error.message } });
    }
  });
}
