'use strict';

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Auth } = require('../lib/auth');
const { savedSignIns } = require('../lib/credentials');

const issuer = 'https://console.example';
const original = { issuer, client_id: 'desktop', access_token: 'initial', refresh_token: 'first', expires_at: 1 };
const next = { access_token: 'updated', refresh_token: 'second', expires_in: 3600 };

function fixture(reply) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-'));
  const open = () => savedSignIns({ platform: 'linux', dataDir }).credentials;
  const disk = open();
  disk.save(original);
  const notices = [];
  let requests = 0;
  const auth = new Auth({
    load: disk.load, save: disk.save, clear: disk.clear,
    getSettings: () => ({ auth: { issuer } }),
    log: () => {}, onExpired: (message) => notices.push(message),
    onTemporaryFailure: (message) => notices.push(message), onRevokeFailure: (message) => notices.push(message),
    fetch: async (url, init) => {
      if (url === issuer + '/.well-known/oauth-authorization-server') {
        return Response.json({ issuer, authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: issuer + '/oauth/token' });
      }
      requests++;
      return reply(url, init);
    },
  });
  return { auth, open, disk, notices, count: () => requests };
}

test('the encrypted session is replaced together with expiry measured from dispatch', async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { auth, open, count } = fixture(async (url, init) => {
    assert.equal(url, issuer + '/oauth/token');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(init.body)), {
      grant_type: 'refresh_token', refresh_token: original.refresh_token, client_id: original.client_id,
    });
    t.mock.timers.tick(5000);
    return Response.json(next);
  });
  const answers = await Promise.all(Array.from({ length: 12 }, () => auth.credential()));
  assert.ok(answers.every((v) => v === next.access_token));
  assert.equal(await auth.credential({ refresh: true, used: original.access_token }), next.access_token);
  assert.equal(count(), 1);
  assert.deepEqual(open().load(), { issuer, client_id: original.client_id, access_token: next.access_token, refresh_token: next.refresh_token, expires_at: start + 3600000 });
});

test('incomplete replies fail both exchanges and never reuse a refresh token', async () => {
  for (const patch of [{ access_token: '' }, { refresh_token: undefined }, { refresh_token: 'first' }, { expires_in: 0 }, { expires_in: -1 }, { expires_in: 'Infinity' }]) {
    const body = { ...next, ...patch };
    const { auth, open, count } = fixture(() => Response.json(body));
    if (patch.refresh_token !== 'first') {
      await assert.rejects(auth.store(auth.config(), 'desktop', body, new AbortController().signal, Date.now()), { code: 'incomplete' });
    }
    assert.equal(await auth.credential(), null);
    assert.equal(await auth.credential(), null);
    assert.equal(count(), 1);
    assert.equal(open().load(), null);
  }
});

test('lost reply, timeout and interrupted response body require sign-in without replay, including after restart', async () => {
  for (const reply of [
    () => { throw new Error('disconnected'); },
    () => { throw new DOMException('timeout', 'TimeoutError'); },
    () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('socket closed')); } })),
  ]) {
    const { auth, notices, open, count } = fixture(reply);
    assert.equal(await auth.credential(), null);
    assert.match(notices[0], /temporarily.*Sign in again/);
    assert.equal(auth.status().expired, true);
    const restart = new Auth({ ...auth.d, load: open().load });
    assert.equal(await restart.credential(), null);
    assert.equal(await auth.credential(), null);
    assert.equal(count(), 1);
  }
});

test('the old pair is gone before dispatch even if the app quits or saving the new pair fails', async () => {
  const waiting = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { auth, open, disk, count } = fixture(() => {
    started.resolve();
    return waiting.promise;
  });
  auth.d.save = (value) => {
    if (value.access_token) throw new Error('disk full');
    disk.save(value);
  };
  const call = auth.credential();
  await started.promise;
  const restart = new Auth({ ...auth.d, load: open().load });
  assert.equal(await restart.credential(), null);
  assert.equal(restart.status().expired, true);
  waiting.resolve(Response.json(next));
  assert.equal(await call, null);
  assert.equal(await auth.credential(), null);
  assert.equal(count(), 1);
  assert.equal(open().load(), null);
});

test('a late successful rotation cannot replace another account', async () => {
  const { auth, disk } = fixture(() => {
    disk.save({ ...original, refresh_token: 'different', user_id: 'replacement' });
    return Response.json(next);
  });
  assert.equal(await auth.credential(), null);
  assert.equal(disk.load().user_id, 'replacement');
});

test('an offline sign-out removes the encrypted session and reports unconfirmed revocation', async () => {
  const { auth, open, count, notices } = fixture(() => { throw new Error('offline'); });
  const outcome = auth.signOut();
  await new Promise(setImmediate);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.message, 'Signed out.');
  assert.deepEqual(notices, ['Signed out. Could not confirm with VideoDB.']);
  assert.equal(open().load(), null);
  assert.equal(count(), 1);
});

test('legacy access-only sign-in works through its last minute and ends at expiry', async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const { auth, disk, count } = fixture();
  disk.save({ ...original, refresh_token: null, expires_at: now + 30000 });
  assert.equal(await auth.credential(), original.access_token);
  t.mock.timers.tick(30000);
  assert.equal(auth.status().expired, true);
  assert.equal(await auth.credential(), null);
  assert.equal(count(), 0);
});

test('stored credentials cannot cross issuers or configured client IDs', async () => {
  const { auth, disk, count } = fixture();
  for (const settings of [{ issuer: 'https://other.example' }, { issuer, oauth_client_id: 'vdba_other' }]) {
    auth.d.getSettings = () => ({ auth: settings });
    for (const expires_at of [1, Date.now() + 3600000]) {
      disk.save({ ...original, expires_at });
      assert.equal(auth.status().signedIn, false);
      assert.equal(await auth.credential(), null);
    }
  }
  assert.equal(count(), 0);
});

test('an unlink failure cannot restore the sign-in on restart when replacement is possible', async (t) => {
  const { auth, open } = fixture(() => new Response(null, { status: 200 }));
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (path.basename(file) === 'auth.enc') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return unlink(file);
  });
  assert.equal((await auth.signOut()).ok, true);
  assert.equal(open().load(), null);
});

test('a complete response without tokens or a failure before send restores the encrypted pair and backs off', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const fail of [
    () => new Response(null, { status: 503 }),
    () => Response.json({ error: 'rate_limited' }, { status: 429 }),
    () => Response.json({ error: 'invalid_request' }, { status: 400 }),
    () => new Response('not JSON'),
    () => Response.json({}),
    () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); },
    () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); },
    () => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); },
  ]) {
    const { auth, open, count, notices } = fixture(() => count() <= 2 ? fail() : Response.json(next));
    assert.equal(await auth.credential(), null);
    assert.deepEqual(open().load(), original);
    assert.equal(auth.status().signedIn, true);
    assert.match(notices[0], /will try again/);
    t.mock.timers.tick(9999);
    assert.equal(await auth.credential({ refresh: true }), null);
    assert.equal(count(), 1);
    t.mock.timers.tick(1);
    assert.equal(await auth.credential(), null);
    t.mock.timers.tick(19999);
    assert.equal(await auth.credential(), null);
    assert.equal(count(), 2);
    t.mock.timers.tick(1);
    assert.equal(await auth.credential(), next.access_token);
    assert.equal(open().load().refresh_token, next.refresh_token);
    assert.equal(count(), 3);
    assert.equal(notices.length, 1);
  }
});

test('a failed early renewal keeps usable access but cannot return it after a 401', async () => {
  const { auth, disk, count } = fixture(() => new Response(null, { status: 503 }));
  disk.save({ ...original, expires_at: Date.now() + 30000 });
  assert.equal(await auth.credential(), original.access_token);
  assert.equal(await auth.credential({ refresh: true, used: original.access_token }), null);
  assert.equal(await auth.credential(), null);
  assert.equal(count(), 1);
});

test('an invalid grant ends the session and never schedules another refresh', async () => {
  const { auth, open, count, notices } = fixture(() => Response.json({ error: 'invalid_grant' }, { status: 400 }));
  assert.equal(await auth.credential(), null);
  assert.equal(open().load(), null);
  assert.equal(auth.status().expired, true);
  assert.match(notices[0], /Sign in again/);
  assert.equal(await auth.credential(), null);
  assert.equal(count(), 1);
});

test('quit cancels discovery without sending the token or starting a new rotation', async () => {
  const { auth, open, count } = fixture();
  auth.metadata = (_, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const pending = auth.credential();
  await auth.shutdown();
  assert.equal(await pending, null);
  assert.equal(await auth.credential(), null);
  assert.deepEqual(open().load(), original);
  assert.equal(count(), 0);
});

test('proactive renewal runs without a caller, and quit drains a dispatched rotation', async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  const reply = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { auth, open, disk, count } = fixture(() => {
    started.resolve();
    return reply.promise;
  });
  disk.save({ ...original, expires_at: now + 70000 });
  auth.startRenewal();
  assert.equal(count(), 0);
  t.mock.timers.tick(10000);
  await started.promise;
  let closed = false;
  const quit = auth.shutdown().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  reply.resolve(Response.json(next));
  await quit;
  assert.equal(open().load().refresh_token, next.refresh_token);
  t.mock.timers.tick(3600000);
  assert.equal(await auth.credential(), null);
  assert.equal(count(), 1);
});

test('Settings IPC returns local success before offline revocation finishes', async (t) => {
  const vm = require('node:vm');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const revoke = Promise.withResolvers();
  const { auth, open, notices } = fixture(() => revoke.promise);
  const noop = () => {};
  const context = vm.createContext({
    auth, askGeneration: 0, recorder: { status: 'idle', forgetCredits: noop, coolStart: noop, publish: noop },
    settingsSender: () => true, settingsData: () => ({ signedIn: auth.status().signedIn }),
    recordingNotReady: () => false, dropHeldCall: noop, setPill: noop, track: noop,
    analytics: { identify: noop }, refreshTray: noop, settingsChanged: noop, setup: {},
    showControls: noop, showSetup: noop, ipcMain: { handle: (_, handler) => { context.invoke = handler; } },
  });
  vm.runInContext(main.match(/(?:async )?function signOut\(\) \{[\s\S]*?\n\}/)[0], context);
  vm.runInContext(main.match(/ipcMain\.handle\('settings:invoke'[\s\S]*?\nasync function settingsInvoke[\s\S]*?\n\}/)[0], context);
  const response = await Promise.race([
    context.invoke({}, { type: 'signout' }),
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Settings waited for revocation')), 500);
      t.after(() => clearTimeout(timer));
    }),
  ]);
  assert.deepEqual({ ...response }, { ok: true, signedIn: false, message: 'Signed out.' });
  assert.equal(context.askGeneration, 1, 'pending assistant launches are cancelled before remote revocation');
  assert.equal(open().load(), null);
  assert.equal(notices.length, 0);
  revoke.reject(new Error('offline'));
  await new Promise(setImmediate);
  assert.deepEqual(notices, ['Signed out. Could not confirm with VideoDB.']);
});

// A console that never answers, and a fetch that ignores its abort signal (a body that stalls after the headers does
// this in Electron's net.fetch): a refresh must still settle, so a start and a quit always finish.
function stalled({ metadata = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-stall-'));
  const disk = savedSignIns({ platform: 'linux', dataDir }).credentials;
  disk.save({ ...original, expires_at: Date.now() - 60_000 }); // expired while the app was closed
  const auth = new Auth({
    load: disk.load, save: disk.save, clear: disk.clear,
    getSettings: () => ({ auth: { issuer } }),
    log: () => {}, onExpired: () => {}, onTemporaryFailure: () => {},
    refreshLimitMs: 300,
    fetch: (url) => {
      if (url === issuer + '/.well-known/oauth-authorization-server' && !metadata) {
        return Promise.resolve(Response.json({ issuer, authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: issuer + '/oauth/token' }));
      }
      return new Promise(() => {}); // never answers, never aborts
    },
  });
  return { auth, disk };
}

const within = (promise, ms) => Promise.race([promise.then((v) => ({ settled: true, v })), new Promise((r) => setTimeout(() => r({ settled: false }), ms))]);

test('a refresh the console never answers settles: callers get no credential, and shutdown finishes', async () => {
  const { auth, disk } = stalled();
  const first = auth.credential();
  const joined = auth.credential(); // the start joins the warm-up's refresh
  const a = await within(first, 3000);
  const b = await within(joined, 3000);
  assert.deepEqual([a.settled, b.settled], [true, true], 'the start does not wait forever');
  assert.equal(a.v, null);
  assert.equal(disk.load(), null, 'a sent refresh with no answer is a lost reply: never replayed, so sign in again');
  const quit = await within(auth.shutdown(), 1000);
  assert.equal(quit.settled, true, 'quit does not wait forever');
});

test('discovery the console never answers is safe to retry: the old sign-in stays', async () => {
  const { auth, disk } = stalled({ metadata: true });
  const r = await within(auth.credential(), 3000);
  assert.equal(r.settled, true);
  assert.equal(disk.load()?.refresh_token, original.refresh_token, 'nothing was sent, so the refresh token is kept');
});

test('shutdown never waits longer than its bound for a refresh in flight', async () => {
  const { auth } = stalled();
  auth.credential().catch(() => {});
  await new Promise((r) => setTimeout(r, 50)); // dispatched
  const quit = await within(auth.shutdown(), 1500);
  assert.equal(quit.settled, true);
});

test('a slow console that answers within the bound still renews, for every waiting caller', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-slow-'));
  const disk = savedSignIns({ platform: 'linux', dataDir }).credentials;
  disk.save({ ...original, expires_at: Date.now() - 60_000 });
  const auth = new Auth({
    load: disk.load, save: disk.save, clear: disk.clear, getSettings: () => ({ auth: { issuer } }),
    log: () => {}, onExpired: () => {}, onTemporaryFailure: () => {}, refreshLimitMs: 1500,
    fetch: async (url) => {
      if (url.endsWith('/.well-known/oauth-authorization-server')) return Response.json({ issuer, authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: issuer + '/oauth/token' });
      await new Promise((r) => setTimeout(r, 400));
      return Response.json(next);
    },
  });
  const [a, b] = await Promise.all([auth.credential(), auth.credential()]);
  assert.deepEqual([a, b], [next.access_token, next.access_token]);
  assert.equal(disk.load().refresh_token, next.refresh_token);
  assert.equal((await within(auth.shutdown(), 500)).settled, true);
});
