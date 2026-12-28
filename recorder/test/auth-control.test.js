'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const net = require('net');

const { Auth, authConfig, pkcePair, isWebUrl, looksLikeApiKey, callbackPage, MESSAGES, SIGNED_IN_PAGE } = require('../lib/auth');
const { VIDEODB } = require('../lib/theme');
const { SERVERS, serverSet } = require('../lib/release');
const { startControlServer, MAX_BODY } = require('../lib/control');

/**
 * A tiny OAuth 2.1 server and VideoDB /user endpoint, enough to drive the full sign-in.
 *   iss: 'send' | 'omit' | 'wrong'   whether the redirect carries the RFC 9207 iss parameter
 *   advertiseIss                      metadata says the server sends iss
 *   issuer                            the issuer the metadata names (default: its own base)
 *   authorizeEndpoint                 a different authorization_endpoint to advertise
 *   token(form, seen)                 replaces the token endpoint: returns [status, body]
 */
function fakeOAuth({ acceptKey = true, iss = 'send', advertiseIss = false, issuer, authorizeEndpoint, token } = {}) {
  const codes = new Map();
  const seen = { registrations: 0, tokenForms: [], metadata: 0 };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = await new Promise((resolve) => {
      let d = '';
      req.on('data', (c) => (d += c));
      req.on('end', () => resolve(d));
    });
    const json = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const base = `http://127.0.0.1:${server.address().port}`;
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      seen.metadata += 1;
      return json(200, {
        issuer: issuer === undefined ? base : issuer,
        authorization_endpoint: authorizeEndpoint || `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        ...(advertiseIss ? { authorization_response_iss_parameter_supported: true } : {}),
      });
    }
    if (url.pathname === '/.well-known/openid-configuration') return json(404, {});
    if (url.pathname === '/register') {
      seen.registrations += 1;
      seen.registration = JSON.parse(body);
      return json(201, { client_id: `vdbc_test_${seen.registrations}` });
    }
    if (url.pathname === '/authorize') {
      const code = crypto.randomBytes(8).toString('hex');
      codes.set(code, { challenge: url.searchParams.get('code_challenge'), redirect: url.searchParams.get('redirect_uri') });
      seen.authorize = Object.fromEntries(url.searchParams);
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state'));
      if (iss === 'send') back.searchParams.set('iss', base);
      if (iss === 'wrong') back.searchParams.set('iss', 'https://evil.example');
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/oauth/revoke') {
      seen.revoke = Object.fromEntries(new URLSearchParams(body));
      return res.end();
    }
    if (url.pathname === '/token') {
      const form = Object.fromEntries(new URLSearchParams(body));
      seen.tokenForms.push(form);
      if (token) {
        const [status, reply] = token(form, seen);
        return json(status, reply);
      }
      if (form.grant_type === 'refresh_token') return json(200, { access_token: 'fresh-token', refresh_token: 'r2', expires_in: 3600 });
      const entry = codes.get(form.code);
      const challenge = crypto.createHash('sha256').update(form.code_verifier || '').digest('base64url');
      if (!entry || entry.challenge !== challenge || entry.redirect !== form.redirect_uri) return json(400, { error: 'invalid_grant' });
      return json(200, { access_token: 'sealed-token', refresh_token: 'r1', expires_in: 3600, billing_url: 'https://pay.example' });
    }
    if (url.pathname === '/user') {
      const key = req.headers['x-access-token'];
      if (acceptKey && (key === 'sealed-token' || key === 'sk-videodb-test-key-1234' || key === 'fresh-token')) return json(200, { success: true, data: { email: 'alex@example.com', name: 'Alex', user_id: 'u-1' } });
      return json(401, { message: 'unauthorized' });
    }
    return json(404, {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}`, seen })));
}

/** The browser: follows the authorize redirect back to the loopback server (or does nothing, like a closed tab). */
const browser = (opened) => async (authorizeUrl) => {
  opened.push(authorizeUrl);
  const r = await fetch(authorizeUrl, { redirect: 'manual' });
  const location = r.headers.get('location');
  if (location) setTimeout(() => fetch(location, { redirect: 'manual' }).catch(() => {}), 10);
};

function makeAuth(base, { saved = { value: null }, openExternal, auth: authSettings = {}, signInMode = 'browser' } = {}) {
  let settings = { auth: { issuer: base, api_base: base, ...authSettings } };
  const opened = [];
  const logs = [];
  const auth = new Auth({
    signInMode, // 'browser' unless a test asks for the console
    fetch: (u, i) => fetch(u, i),
    openExternal: openExternal || browser(opened),
    load: () => saved.value,
    save: (v) => {
      saved.value = v;
    },
    clear: () => {
      saved.value = null;
    },
    getSettings: () => settings,
    patchSettings: (p) => {
      settings = { ...settings, ...p, auth: { ...settings.auth, ...(p.auth || {}) } };
    },
    log: (level, msg, extra) => logs.push({ level, msg, extra }),
  });
  return { auth, saved, settings: () => settings, opened, logs };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Stop at the callback so the test sees the response without contacting the console.
function signInBrowser(base) {
  const callback = Promise.withResolvers();
  const made = makeAuth(base, {
    openExternal: async (authorizeUrl) => {
      const r = await fetch(authorizeUrl, { redirect: 'manual' });
      callback.resolve(fetch(r.headers.get('location'), { redirect: 'manual' }));
    },
  });
  return { ...made, callback: callback.promise };
}

test('after storing the credential, sign-in redirects to Call.md in the console without a referrer [CONN-12]', async (t) => {
  const { server, base } = await fakeOAuth();
  t.after(() => server.close());
  const { auth, saved, callback } = signInBrowser(base);
  const pending = auth.signIn();
  const page = await callback;
  assert.equal(saved.value.access_token, 'sealed-token');
  assert.equal(page.status, 303);
  const target = 'https://console.videodb.io/?page=apps&app=call-md&welcome=1';
  assert.equal(page.headers.get('location'), target);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.ok((await page.text()).includes(`<a href="${target.replaceAll('&', '&amp;')}" rel="noreferrer">Continue to VideoDB</a>`));
  assert.equal((await pending).email, 'alex@example.com');
});

test('sign-in uses the development console when configured', async (t) => {
  const { server, base } = await fakeOAuth();
  t.after(() => server.close());
  const { auth, settings, callback } = signInBrowser(base);
  auth.config = () => ({ ...authConfig(settings()), consoleUrl: 'https://console.dev.example' });
  await auth.signIn();
  const page = await callback;
  assert.equal(page.status, 303);
  assert.equal(page.headers.get('location'), 'https://console.dev.example/?page=apps&app=call-md&welcome=1');
});

test('failure to save the credential keeps the local error page', async (t) => {
  const { server, base } = await fakeOAuth();
  t.after(() => server.close());
  const { auth, callback } = signInBrowser(base);
  auth.d.save = () => { throw new Error('Could not save the credential.'); };
  await assert.rejects(auth.signIn(), /Could not save the credential/);
  const page = await callback;
  assert.equal(page.status, 400);
  assert.equal(page.headers.get('location'), null);
  assert.equal(await page.text(), callbackPage(false, 'Could not save the credential.'));
});

test('a development server set without a console keeps the local success page [CONN-12]', async (t) => {
  const { server, base } = await fakeOAuth();
  t.after(() => server.close());
  const dev = serverSet({ name: 'dev', api: 'https://api.example', connector: 'https://mcp.example', player: 'https://player.example' });
  const { auth, settings, callback } = signInBrowser(base);
  auth.config = () => ({ ...authConfig(settings()), consoleUrl: dev.console });
  await auth.signIn();
  const response = await callback;
  const page = { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
  assert.equal(page.headers.location, undefined);
  assert.equal(page.status, 200);
  assert.match(page.body, /<h1>Call\.md is ready to record<\/h1>\n<p>You&#39;re signed in\. You can close this tab\.<\/p>\n<\/main>/);
  // Nothing goes on by itself, and nothing offers an assistant here: that waits for a call to ask about.
  assert.equal(/http-equiv="refresh"|<a |<h2>|Claude|ChatGPT/.test(page.body), false);
  // The address of this page holds the sign-in code: no referrer, and no scripts.
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.match(page.body, /<meta name="referrer" content="no-referrer">/);
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.equal(/<script/i.test(page.body), false);
  assert.equal(page.headers['cache-control'], 'no-store');
  // The VideoDB theme: paper, ink and the one orange, with no font or picture from the network.
  for (const value of [VIDEODB.paper, VIDEODB.ink, VIDEODB.signal]) assert.ok(page.body.includes(value), value);
  assert.equal(/url\(|<img|<link|@import/i.test(page.body), false);
});

test('cancelling while the credential is checked leaves the browser on the local error page', async (t) => {
  const { server, base } = await fakeOAuth();
  t.after(() => server.close());
  const { auth, saved, callback } = signInBrowser(base);
  auth.identity = async () => {
    auth.cancel();
    return { email: 'alex@example.com' };
  };
  await assert.rejects(auth.signIn(), { code: 'cancelled' });
  const page = await callback;
  assert.equal(page.status, 400);
  assert.equal(page.headers.get('location'), null);
  assert.equal(await page.text(), callbackPage(false, MESSAGES.cancelled));
  assert.equal(saved.value, null);
});

test('a sign-in that did not finish says so, and what is shown is escaped [CONN-12]', () => {
  assert.match(callbackPage(false, 'The sign-in page was closed.'), /<h1>Sign-in did not finish<\/h1>\n<p>The sign-in page was closed\.<\/p>/);
  assert.equal(/<b>x<\/b>/.test(callbackPage(true, '<b>x</b>')), false);
  assert.match(callbackPage(true, SIGNED_IN_PAGE), /You&#39;re signed in\. You can close this tab\./);
});

test('sign-in through the VideoDB console: the console opens, and the API key copied there signs Call.md in to that account [CONN-16]', async () => {
  const { server, base, seen } = await fakeOAuth();
  const opened = [];
  const made = makeAuth(base, { signInMode: 'console', openExternal: async (url) => opened.push(url) });
  assert.equal(made.auth.mode(), 'console');
  const pending = made.auth.signIn();
  await wait(20);
  // Only the console is opened: its own page, on the servers of this build. Nothing is registered or fetched.
  assert.deepEqual(opened, [SERVERS.console]);
  assert.equal(seen.registrations, 0);
  assert.equal(seen.metadata, 0);
  assert.equal(made.auth.status().signedIn, false);
  assert.equal(made.auth.status().pending, true);
  // Open again (the tab was closed) opens the same page; it is still one sign-in.
  assert.equal(made.auth.signIn({ reopen: true }), pending);
  await wait(10);
  assert.deepEqual(opened, [SERVERS.console, SERVERS.console]);
  // A key that VideoDB refuses leaves the sign-in waiting.
  const bad = await made.auth.keySignIn('sk-wrong-key-0000000000');
  assert.equal(bad.ok, false);
  assert.equal(made.auth.status().pending, true);
  // The key from the console ends the wait: signed in to that VideoDB account, and the key is what uploads use.
  const good = await made.auth.keySignIn('sk-videodb-test-key-1234');
  assert.equal(good.ok, true);
  const identity = await pending;
  assert.equal(identity.email, 'alex@example.com');
  assert.equal(made.auth.status().signedIn, true);
  assert.equal(made.auth.pending, null, 'the wait is over');
  assert.equal(made.saved.value.method, 'key');
  assert.equal(await made.auth.credential(), 'sk-videodb-test-key-1234');
  assert.equal(JSON.stringify(made.logs).includes('sk-videodb-test-key-1234'), false, 'the key is never logged');
  server.close();
});

test('sign-in through the console can be cancelled, and gives up after its time limit [CONN-16]', async () => {
  const { server, base } = await fakeOAuth();
  const made = makeAuth(base, { signInMode: 'console', openExternal: async () => {} });
  const first = made.auth.signIn();
  first.catch(() => {});
  await wait(10);
  assert.equal(made.auth.cancel(), true);
  await assert.rejects(first, (e) => e.code === 'cancelled');
  assert.equal(made.auth.status().pending, false);
  // The time limit: the wait ends by itself, and the next click starts afresh.
  const quick = makeAuth(base, { signInMode: 'console', openExternal: async () => {}, auth: {} });
  quick.auth.config = () => ({ ...authConfig(quick.settings()), signInTimeoutMs: 30 });
  const second = quick.auth.signIn();
  await assert.rejects(second, (e) => e.code === 'signin_timeout');
  assert.equal(quick.auth.status().pending, false);
  // A console that cannot be opened is a failed sign-in, never a silent wait.
  const broken = makeAuth(base, { signInMode: 'console', openExternal: async () => { throw new Error('no browser'); } });
  await assert.rejects(broken.auth.signIn());
  assert.equal(broken.auth.status().pending, false);
  server.close();
});

test('what "Paste key" accepts has the shape of a key: one word, long enough, nothing else', () => {
  for (const ok of ['sk-videodb-test-key-1234', '  sk-videodb-test-key-1234\n', 'A1b2C3d4E5f6G7h8', 'abc.def_ghi-jklmnop']) assert.equal(looksLikeApiKey(ok), true, JSON.stringify(ok));
  for (const no of ['', '   ', 'short', 'two words that are long enough', 'https://console.videodb.io/keys', 'line one\nline two is long', null, undefined, 'x'.repeat(300)]) assert.equal(looksLikeApiKey(no), false, JSON.stringify(no));
});

test('PKCE pairs are S256', () => {
  const { verifier, challenge } = pkcePair();
  assert.equal(challenge, crypto.createHash('sha256').update(verifier).digest('base64url'));
  assert.ok(verifier.length >= 43);
});

test('browser sign-in registers Call.md by VideoDB, exchanges the code and stores the key', async () => {
  const { server, base, seen } = await fakeOAuth();
  const { auth, saved, settings } = makeAuth(base);
  const identity = await auth.signIn();
  assert.equal(identity.email, 'alex@example.com');
  assert.equal(seen.registration.client_name, 'Call.md by VideoDB');
  assert.equal(seen.registration.token_endpoint_auth_method, 'none');
  assert.equal(seen.authorize.code_challenge_method, 'S256');
  assert.equal(seen.authorize.resource, undefined, "the console's flow names no resource");
  assert.equal(seen.authorize.scope, 'videodb');
  assert.match(seen.authorize.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  assert.equal(saved.value.refresh_token, 'r1');
  assert.equal(saved.value.billing_url, 'https://pay.example');
  assert.equal(await auth.credential(), 'sealed-token');
  assert.equal(auth.status().signedIn, true);
  assert.equal(auth.billingUrl(), 'https://pay.example');
  assert.equal(settings().auth.client_id, 'vdbc_test_1');
  assert.equal((await auth.signOut()).message, 'Signed out.');
  for (let i = 0; i < 50 && !seen.revoke; i++) await wait(10);
  assert.deepEqual(seen.revoke, { token: 'r1', client_id: 'vdbc_test_1' });
  assert.equal(auth.status().signedIn, false);
  server.close();
});

test('a 401 from the first account lookup rotates once before the 303', async (t) => {
  const { server, base, seen } = await fakeOAuth({
    token: (form) => form.grant_type === 'authorization_code'
      ? [200, { access_token: 'unaccepted', refresh_token: 'first', expires_in: 3600 }]
      : [200, { access_token: 'fresh-token', refresh_token: 'second', expires_in: 3600 }],
  });
  t.after(() => server.close());
  const { auth, saved, callback } = signInBrowser(base);
  await auth.signIn();
  assert.equal((await callback).status, 303);
  assert.deepEqual(seen.tokenForms.map((form) => form.grant_type), ['authorization_code', 'refresh_token']);
  assert.equal(saved.value.refresh_token, 'second');
});

test('a token the VideoDB API rejects is not stored, and the message offers no API key', async () => {
  const { server, base } = await fakeOAuth({ acceptKey: false });
  const { auth, saved, callback } = signInBrowser(base);
  await assert.rejects(auth.signIn(), (e) => /did not accept the returned credential/.test(e.message) && !/API key/.test(e.message) && e.code === 'rejected');
  assert.equal(saved.value, null);
  const page = await callback;
  assert.equal(page.status, 400);
  assert.equal(page.headers.get('location'), null);
  assert.equal(await page.text(), callbackPage(false, MESSAGES.rejected));
  server.close();
});

test('a handed-over API key is checked against VideoDB and stored like a sign-in', async () => {
  const { server, base } = await fakeOAuth();
  const { auth, saved, logs } = makeAuth(base);
  await assert.rejects(auth.useApiKey('short'), { message: MESSAGES.badKey });
  await assert.rejects(auth.useApiKey('rejected-key-0123456789'), { message: MESSAGES.badKey });
  assert.equal(saved.value, null);
  const identity = await auth.useApiKey('  sk-videodb-test-key-1234  ');
  assert.equal(identity.email, 'alex@example.com');
  assert.equal(saved.value.api_key, 'sk-videodb-test-key-1234');
  assert.equal(saved.value.method, 'key');
  assert.equal(await auth.credential(), 'sk-videodb-test-key-1234');
  assert.equal(auth.status().method, 'key');
  assert.ok(!JSON.stringify(logs).includes('sk-videodb-test-key-1234'), 'the key is never logged');
  server.close();
});

test('the API key sign-in answers in plain words for Settings and the CLI', async () => {
  const { server, base } = await fakeOAuth();
  const { auth } = makeAuth(base);
  assert.deepEqual(await auth.keySignIn('rejected-key-0123456789'), { ok: false, message: `That key didn't work. Copy it again from ${new URL(SERVERS.console).host}.` });
  const ok = await auth.keySignIn('sk-videodb-test-key-1234');
  assert.equal(ok.ok, true);
  assert.equal(ok.message, 'Signed in as alex@example.com.');
  server.close();
  // VideoDB unreachable: says so, instead of blaming the key.
  const { auth: offline } = makeAuth('http://127.0.0.1:9');
  const r = await offline.keySignIn('sk-videodb-test-key-1234');
  assert.equal(r.ok, false);
  assert.match(r.message, /Could not reach VideoDB/);
});

test('an API key entered while the browser sign-in waits finishes that sign-in (a waiting recording goes ahead)', async () => {
  const { server, base } = await fakeOAuth();
  const opened = [];
  const { auth, saved } = makeAuth(base, { openExternal: async (u) => opened.push(u) }); // the browser tab is never finished
  const waiting = auth.signIn();
  for (let i = 0; i < 50 && !opened.length; i += 1) await wait(10);
  await auth.useApiKey('sk-videodb-test-key-1234');
  const identity = await waiting;
  assert.equal(identity.email, 'alex@example.com');
  assert.equal(auth.pending, null);
  assert.equal(await auth.credential(), 'sk-videodb-test-key-1234');
  assert.equal(saved.value.method, 'key');
  const redirect = new URL(new URL(opened[0]).searchParams.get('redirect_uri'));
  await assert.rejects(fetch(`http://127.0.0.1:${redirect.port}/callback?code=x`), 'the browser sign-in stopped listening');
  assert.equal(auth.cancel(), false);
  server.close();
});

test('a sign-in can be told at every moment: pending until it ended, and counted from then on', async () => {
  for (const [how, end] of [['signed in', async () => ({ email: 'alex@example.com' })], ['cancelled', (auth) => { auth.cancel(); return new Promise(() => {}); }], ['ran out', async () => { throw new Error('signin_timeout'); }]]) {
    const { auth } = makeAuth('http://127.0.0.1:9');
    const before = auth.signIns;
    auth.runSignIn = async () => { await null; return end(auth); };
    let done = false;
    auth.signIn().then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 50 && !done; i += 1) {
      assert.notEqual(Boolean(auth.pending), auth.signIns !== before, `${how}: one of the two`);
      await null;
    }
    assert.deepEqual([done, auth.pending, auth.signIns], [true, null, before + 1], how);
  }
  const { server, base } = await fakeOAuth();
  const { auth } = makeAuth(base);
  await auth.useApiKey('sk-videodb-test-key-1234');
  assert.equal(auth.signIns, 1, 'and an API key counts too');
  server.close();
});

test('a second click on Sign in opens the same sign-in page again, without a second sign-in', async () => {
  const { server, base, seen } = await fakeOAuth();
  const opened = [];
  const { auth } = makeAuth(base, { openExternal: async (u) => opened.push(u) }); // the user closes the tab
  const first = auth.signIn();
  for (let i = 0; i < 50 && !opened.length; i += 1) await wait(10);
  assert.equal(opened.length, 1);
  const second = auth.signIn({ reopen: true });
  assert.equal(second, first, 'the same sign-in');
  await wait(20);
  assert.equal(opened.length, 2, 'the page opened again');
  assert.equal(opened[1], opened[0], 'the same page');
  assert.equal(auth.signIn(), first, 'a sign-in started by a recording does not open another tab');
  await wait(20);
  assert.equal(opened.length, 2);
  assert.equal(seen.registrations, 1);
  auth.cancel();
  await assert.rejects(first, { code: 'cancelled' });
  server.close();
});

test('Cancel stops the sign-in at once; the next one registers again and works', async () => {
  const { server, base, seen } = await fakeOAuth();
  const opened = [];
  let follow = false;
  const { auth, saved } = makeAuth(base, {
    openExternal: async (u) => {
      opened.push(u);
      if (follow) await browser([])(u);
    },
  });
  const first = auth.signIn();
  for (let i = 0; i < 50 && !opened.length; i += 1) await wait(10);
  assert.equal(auth.cancel(), true);
  await assert.rejects(first, { code: 'cancelled', message: MESSAGES.cancelled });
  assert.equal(auth.pending, null);
  assert.equal(auth.cancel(), false, 'nothing left to cancel');
  // The callback port is closed: a late answer from the browser goes nowhere.
  const redirect = new URL(new URL(opened[0]).searchParams.get('redirect_uri'));
  await assert.rejects(fetch(`http://127.0.0.1:${redirect.port}/callback?code=x`));
  follow = true;
  const identity = await auth.signIn();
  assert.equal(identity.email, 'alex@example.com');
  assert.equal(seen.registrations, 2, 'a sign-in that never came back registers afresh, in case the server forgot the app');
  assert.ok(saved.value);
  server.close();
});

test('Cancel works while the sign-in server is still answering', async () => {
  // A server that accepts the connection and never answers.
  const sockets = [];
  const hang = net.createServer((s) => sockets.push(s));
  await new Promise((r) => hang.listen(0, '127.0.0.1', r));
  const { auth } = makeAuth(`http://127.0.0.1:${hang.address().port}`);
  const pending = auth.signIn();
  await wait(50);
  auth.cancel();
  await assert.rejects(pending, { code: 'cancelled' });
  sockets.forEach((s) => s.destroy());
  hang.close();
});

test('a server that no longer knows the app is registered again', async () => {
  let refuse = true;
  const { server, base, seen } = await fakeOAuth({
    token: (form) => {
      if (refuse) return [401, { error: 'invalid_client' }];
      return [200, { access_token: 'sealed-token', refresh_token: 'r1', expires_in: 3600 }];
    },
  });
  const { auth, settings } = makeAuth(base, { auth: { client_id: 'vdbc_forgotten', client_issuer: base } });
  await assert.rejects(auth.signIn(), { code: 'invalid_client', message: MESSAGES.unfinished });
  assert.equal(seen.registrations, 0, 'the cached registration was tried first');
  assert.equal(settings().auth.client_id, null, 'and dropped when the server refused it');
  refuse = false;
  await auth.signIn();
  assert.equal(seen.registrations, 1);
  assert.equal(seen.tokenForms[1].client_id, 'vdbc_test_1');
  server.close();
});

test('signing out during refresh stays signed out when the response arrives', async () => {
  const saved = { value: { issuer: 'https://console.example', access_token: 'old', refresh_token: 'r1', client_id: 'c1', expires_at: 1 } };
  const { auth } = makeAuth('https://console.example', { saved });
  const reply = Promise.withResolvers();
  const started = Promise.withResolvers();
  auth.metadata = async () => ({ token_endpoint: 'https://console.example/token' });
  auth.tokenRequest = () => {
    started.resolve();
    return reply.promise;
  };
  const pending = auth.credential();
  await started.promise;
  const revoked = [];
  auth.d.fetch = async (url, init) => {
    revoked.push([url, init.method, Object.fromEntries(new URLSearchParams(init.body))]);
    return new Response(null, { status: 200 });
  };
  const logout = auth.signOut();
  assert.equal(logout.message, 'Signed out.');
  assert.equal(await auth.credential(), null);
  assert.equal(revoked.length, 0);
  reply.resolve({ access_token: 'fresh', refresh_token: 'r2', expires_in: 3600 });
  assert.equal(await pending, null);
  await Promise.resolve();
  assert.deepEqual(revoked, [['https://console.example/oauth/revoke', 'POST', { token: 'r2', client_id: 'c1' }]]);
  assert.equal(saved.value, null);
  assert.equal(auth.status().signedIn, false);
});

test('a late rejection cannot clear a new account or detach its pending refresh', async () => {
  const saved = { value: { issuer: 'https://console.example', access_token: 'old', refresh_token: 'r1', client_id: 'c1', expires_at: 1 } };
  const { auth } = makeAuth('https://console.example', { saved });
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  let requests = 0;
  auth.metadata = async () => ({ token_endpoint: 'https://console.example/token' });
  auth.tokenRequest = (_, form) => {
    requests++;
    return form.refresh_token === 'r1' ? first.promise : second.promise;
  };
  const old = auth.credential();
  while (requests < 1) await Promise.resolve(); // the first exchange is sent (bounded steps add microtasks)
  saved.value = { issuer: 'https://console.example', client_id: 'c1', expires_at: 1, access_token: 'other', refresh_token: 'r3' };
  const fresh = auth.credential();
  first.reject(Object.assign(new Error('refused'), { code: 'refused' }));
  assert.equal(await old, null);
  assert.ok(auth.status().signedIn);
  const shared = auth.credential();
  second.resolve({ access_token: 'new', refresh_token: 'r4', expires_in: 3600 });
  assert.deepEqual(await Promise.all([fresh, shared]), ['new', 'new']);
  assert.equal(requests, 2);
  assert.equal(saved.value.refresh_token, 'r4');
});

test('invalid_client on refresh ends the session and the next sign-in registers again', async (t) => {
  const { server, base, seen } = await fakeOAuth({
    token: (form) => form.grant_type === 'refresh_token'
      ? [401, { error: 'invalid_client' }]
      : [200, { access_token: 'sealed-token', refresh_token: 'r1', expires_in: 3600 }],
  });
  t.after(() => server.close());
  const { auth, saved, settings } = makeAuth(base);
  await auth.signIn();
  assert.equal(settings().auth.client_id, 'vdbc_test_1');
  assert.equal(await auth.credential({ refresh: true }), null);
  assert.equal(auth.status().signedIn, false);
  assert.equal(auth.status().expired, true);
  assert.equal(saved.value, null);
  assert.equal(settings().auth.client_id, null);
  assert.equal(settings().auth.client_issuer, null);
  assert.equal(await auth.credential(), null);
  assert.equal(seen.tokenForms.length, 2);
  await auth.signIn();
  assert.equal(seen.registrations, 2);
  assert.equal(saved.value.client_id, 'vdbc_test_2');
});

test('a refresh the server refuses signs out; an expired token is never reused', async () => {
  const { server, base } = await fakeOAuth({ token: () => [400, { error: 'invalid_grant' }] });
  const saved = { value: { issuer: base, access_token: 'old-token', refresh_token: 'r1', client_id: 'c1', expires_at: Date.now() - 1000, email: 'a@b.c' } };
  const { auth, logs } = makeAuth(base, { saved });
  assert.equal(auth.status().signedIn, true, 'a refresh token can still bring it back');
  assert.equal(await auth.credential(), null);
  assert.equal(saved.value, null, 'signed out');
  assert.equal(auth.status().signedIn, false);
  assert.equal(auth.status().expired, true);
  assert.ok(logs.some((l) => l.msg === 'token refresh refused, signed out'));
  server.close();
});

test('a refresh that cannot reach the server keeps the sign-in but gives no expired token', async () => {
  const base = 'http://127.0.0.1:9';
  const saved = { value: { issuer: base, access_token: 'old-token', refresh_token: 'r1', client_id: 'c1', expires_at: Date.now() - 1000 } };
  const { auth } = makeAuth(base, { saved });
  assert.equal(await auth.credential(), null);
  assert.ok(saved.value, 'still signed in for the next try');
  // Inside the last minute before expiry the current token is still good.
  saved.value = { ...saved.value, expires_at: Date.now() + 30_000 };
  assert.equal(await auth.credential(), 'old-token');
  // Expired with no refresh token: signed out.
  saved.value = { issuer: base, access_token: 'old-token', expires_at: Date.now() - 1 };
  assert.equal(auth.status().signedIn, false);
  assert.equal(await auth.credential(), null);
});

test('a refresh that works stores the new token; two callers share one refresh', async () => {
  let refreshes = 0;
  const { server, base } = await fakeOAuth({
    token: (form) => {
      refreshes += 1;
      assert.equal(form.grant_type, 'refresh_token');
      return [200, { access_token: 'fresh-token', refresh_token: 'r2', expires_in: 3600 }];
    },
  });
  const saved = { value: { issuer: base, access_token: 'old-token', refresh_token: 'r1', client_id: 'c1', expires_at: Date.now() - 1000 } };
  const { auth } = makeAuth(base, { saved });
  const [a, b] = await Promise.all([auth.credential(), auth.credential()]);
  assert.equal(a, 'fresh-token');
  assert.equal(b, 'fresh-token');
  assert.equal(refreshes, 1);
  assert.ok(saved.value.expires_at > Date.now());
  server.close();
});

test('when VideoDB refuses a token that has not expired here, a refresh can be asked for', async () => {
  let refreshes = 0;
  const { server, base } = await fakeOAuth({
    token: () => {
      refreshes += 1;
      return [200, { access_token: 'fresh-token', refresh_token: 'r2', expires_in: 3600 }];
    },
  });
  const saved = { value: { issuer: base, access_token: 'revoked-token', refresh_token: 'r1', client_id: 'c1', expires_at: Date.now() + 30 * 60_000 } };
  const { auth } = makeAuth(base, { saved });
  assert.equal(await auth.credential(), 'revoked-token', 'not expired here: no refresh by itself');
  assert.equal(await auth.credential({ refresh: true }), 'fresh-token');
  assert.equal(refreshes, 1);
  saved.value = { issuer: base, access_token: 'revoked-token', expires_at: Date.now() + 30 * 60_000 };
  assert.equal(await auth.credential({ refresh: true }), null, 'no refresh token: no credential, rather than the refused one');
  server.close();
});

test('the callback must carry the exact issuer even without an advertisement', async () => {
  for (const [iss, ok] of [
    ['send', true],
    ['omit', false],
    ['wrong', false],
  ]) {
    const { server, base } = await fakeOAuth({ advertiseIss: false, iss });
    const { auth, saved } = makeAuth(base);
    if (ok) assert.equal((await auth.signIn()).email, 'alex@example.com', iss);
    else await assert.rejects(auth.signIn(), { code: 'wrong_server', message: MESSAGES.wrongServer }, iss);
    assert.equal(Boolean(saved.value), ok, iss);
    server.close();
  }
  // A server that does not advertise it, but sends a wrong one anyway, is refused too.
  const { server, base } = await fakeOAuth({ iss: 'wrong' });
  await assert.rejects(makeAuth(base).auth.signIn(), { code: 'wrong_server' });
  server.close();
});

test('metadata that names another issuer is not used', async () => {
  const { server, base } = await fakeOAuth({ issuer: 'https://evil.example' });
  const { auth, opened } = makeAuth(base);
  await assert.rejects(auth.signIn(), { code: 'mismatch', message: MESSAGES.mismatch });
  assert.equal(opened.length, 0, 'the browser never opened');
  server.close();
});

test('the browser only ever gets a secure web page from the sign-in server', async () => {
  const { server, base } = await fakeOAuth({ authorizeEndpoint: 'file:///Applications/Calculator.app' });
  const { auth, opened } = makeAuth(base);
  await assert.rejects(auth.signIn(), { code: 'unsafe', message: MESSAGES.unsafe });
  assert.equal(opened.length, 0);
  server.close();
  assert.equal(isWebUrl('https://mcp.videodb.io/oauth/authorize'), true);
  assert.equal(isWebUrl('http://127.0.0.1:5000/authorize'), true, 'plain http on this computer, for local testing');
  assert.equal(isWebUrl('http://localhost:5000/authorize'), true);
  for (const bad of ['http://mcp.videodb.io/authorize', 'file:///etc/passwd', 'smb://host/share', 'javascript:alert(1)', 'x-apple.systempreferences:x', 'https://user:pass@mcp.videodb.io', 'not a url', '']) {
    assert.equal(isWebUrl(bad), false, bad);
  }
  assert.equal(isWebUrl('http://127.0.0.1/x', { allowLoopbackHttp: false }), false);
});

test('a billing link that is not https is dropped', async () => {
  const saved = { value: { api_key: 'k'.repeat(20), billing_url: 'file:///Applications/Calculator.app' } };
  const { auth } = makeAuth('http://127.0.0.1:9', { saved });
  assert.equal(auth.billingUrl(), null);
  saved.value.billing_url = 'https://pay.example/topup';
  assert.equal(auth.billingUrl(), 'https://pay.example/topup');
});

test('sign-in errors read plainly: offline, cancelled in the browser, timed out', async () => {
  const { auth: offline } = makeAuth('http://127.0.0.1:9');
  await assert.rejects(offline.signIn(), { code: 'network', message: MESSAGES.network });

  const { server, base } = await fakeOAuth();
  const denied = makeAuth(base, {
    openExternal: async (u) => {
      const back = new URL(new URL(u).searchParams.get('redirect_uri'));
      back.searchParams.set('error', 'access_denied');
      back.searchParams.set('iss', base);
      back.searchParams.set('state', new URL(u).searchParams.get('state'));
      setTimeout(() => fetch(back).catch(() => {}), 10);
    },
  });
  await assert.rejects(denied.auth.signIn(), { code: 'denied', message: 'Sign-in was cancelled in the browser.' });

  const slow = makeAuth(base, { openExternal: async () => {} });
  slow.auth.config = () => ({ ...require('../lib/auth').authConfig(slow.settings()), signInTimeoutMs: 50 });
  await assert.rejects(slow.auth.signIn(), { code: 'signin_timeout', message: MESSAGES.timeout });
  for (const m of Object.values(MESSAGES)) assert.ok(!/\u2014/.test(m), 'no em dashes');
  server.close();
});

/** Raw HTTP to the control server. */
function call(port, method, route, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, body: d ? JSON.parse(d) : null }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('the sign-in loopback answers 400 to an address it cannot read (GET //) and goes on waiting', async () => {
  const { auth } = makeAuth('http://127.0.0.1:1');
  const lb = await auth.loopback('the-state', 5000);
  try {
    const answer = await new Promise((resolve, reject) => {
      const s = net.connect(lb.port, '127.0.0.1', () => s.write('GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'));
      let data = '';
      s.on('data', (c) => (data += c));
      s.on('end', () => resolve(data));
      s.on('error', reject);
      s.setTimeout(2000, () => (s.destroy(), resolve(data || 'no answer')));
    });
    assert.match(answer, /^HTTP\/1\.1 400 /);
    const mismatch = await fetch(`http://127.0.0.1:${lb.port}/callback?code=ignored&state=wrong`, { redirect: 'manual' });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.headers.get('location'), null);
    assert.equal(await mismatch.text(), callbackPage(false, MESSAGES.outdated));
    const page = fetch(`http://127.0.0.1:${lb.port}/callback?code=the-code&state=the-state&iss=http://127.0.0.1:1`).then((r) => r.text());
    const { code, respond } = await lb.waitForCode();
    assert.equal(code, 'the-code');
    respond(true, 'done');
    await page;
  } finally {
    lb.server.close();
  }
});

test('the control endpoint needs the token and a loopback host', async () => {
  const { server, port, token } = await startControlServer({ 'GET /status': () => ({ status: 'idle' }), 'POST /echo': (b) => b });
  assert.equal((await call(port, 'GET', '/status')).status, 401);
  assert.equal((await call(port, 'GET', '/status', { authorization: 'Bearer wrong-token-of-the-same-length-xxxxxxxxxx' })).status, 401);
  assert.equal((await call(port, 'GET', '/status', { authorization: `Bearer ${token}`, host: 'evil.example' })).status, 403);
  assert.equal((await call(port, 'GET', '/status', { authorization: `Bearer ${token}`, origin: 'https://evil.example' })).status, 403);
  const ok = await call(port, 'GET', '/status', { authorization: `Bearer ${token}` });
  assert.deepEqual(ok, { status: 200, body: { status: 'idle' } });
  const echo = await call(port, 'POST', '/echo', { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, JSON.stringify({ a: 1 }));
  assert.deepEqual(echo.body, { a: 1 });
  assert.equal((await call(port, 'POST', '/nope', { authorization: `Bearer ${token}` })).status, 404);
  assert.equal((await call(port, 'GET', '/constructor', { authorization: `Bearer ${token}` })).status, 404);
  server.close();
});

test('a bad body gets 400 and a body that is too large gets 413; neither reaches a route', async () => {
  const hits = [];
  const { server, port, token } = await startControlServer({ 'POST /start': (b) => hits.push(b) && { ok: true } });
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const bad = await call(port, 'POST', '/start', auth, '{nope');
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /not valid JSON/);
  for (const body of ['null', '[1,2]', '"text"', '42']) {
    const r = await call(port, 'POST', '/start', auth, body);
    assert.equal(r.status, 400, body);
    assert.match(r.body.error, /JSON object/);
  }
  const big = await call(port, 'POST', '/start', auth, JSON.stringify({ title: 'x'.repeat(MAX_BODY + 10) }));
  assert.equal(big.status, 413);
  assert.match(big.body.error, /too large/);
  assert.equal(hits.length, 0);
  const fine = await call(port, 'POST', '/start', auth, JSON.stringify({ title: 'Weekly sync' }));
  assert.equal(fine.status, 200);
  assert.deepEqual(hits, [{ title: 'Weekly sync' }]);
  server.close();
});


test('with a client ID VideoDB issued, sign-in registers nothing and uses that ID for the authorize and token steps', async () => {
  const { server, base, seen } = await fakeOAuth();
  const { auth, settings } = makeAuth(base, { auth: { oauth_client_id: 'vdba_issued_dev_1' } });
  const identity = await auth.signIn();
  assert.equal(identity.email, 'alex@example.com');
  assert.equal(seen.registration, undefined, 'no registration');
  assert.equal(seen.authorize.client_id, 'vdba_issued_dev_1');
  assert.equal(seen.authorize.code_challenge_method, 'S256');
  assert.equal(settings().auth.client_id || null, null, 'nothing registered is kept');
  await auth.signOut();
  server.close();
});
