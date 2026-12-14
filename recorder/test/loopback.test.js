'use strict';

/** The one-time local server both sign-ins use for the browser's answer (lib/loopback.js). */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const { loopbackServer, sameState } = require('../lib/loopback');

/** A server with a small protocol of its own: ?code ends the wait, ?error fails it, anything else is turned away. */
function start(extra = {}) {
  return loopbackServer({
    path: '/callback',
    timeoutMs: 5000,
    timeoutError: () => Object.assign(new Error('took too long'), { code: 'late' }),
    page: (ok, message, extra) => `<p>${ok ? 'ok' : 'no'}: ${message}${extra ? ` (${extra})` : ''}</p>`,
    handle: ({ url, respond, settle }) => {
      if (url.searchParams.get('error')) {
        respond(false, 'refused');
        settle.rej(Object.assign(new Error('refused'), { code: 'refused' }));
      } else if (url.searchParams.get('code')) settle.res({ code: url.searchParams.get('code'), respond });
      else respond(false, 'not for this sign-in');
    },
    ...extra,
  });
}

/** GET over a connection that could be kept, so "connection: close" is the server's own word. */
function get(port, path) {
  const agent = new http.Agent({ keepAlive: true });
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path, agent }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => (agent.destroy(), resolve({ status: res.statusCode, headers: res.headers, body })));
      })
      .on('error', reject);
  });
}

/** One raw request line, for an address a client library would not send. */
function raw(port, line) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`${line}\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
    let data = '';
    s.on('data', (c) => (data += c));
    s.on('end', () => resolve(data));
    s.on('error', reject);
    s.setTimeout(2000, () => (s.destroy(), resolve(data || 'no answer')));
  });
}

const shut = (lb) => {
  lb.server.close();
  lb.server.closeAllConnections();
};

test('it listens on 127.0.0.1 only, on a port the system picks', async () => {
  const lb = await start();
  try {
    assert.equal(lb.server.address().address, '127.0.0.1');
    assert.equal(lb.server.address().family, 'IPv4');
    assert.ok(lb.port > 0);
    assert.equal(lb.port, lb.server.address().port);
  } finally {
    shut(lb);
  }
});

test('an address that cannot be read gets 400 and another path 404, without a page, and the wait goes on', async () => {
  const lb = await start();
  try {
    assert.match(await raw(lb.port, 'GET // HTTP/1.1'), /^HTTP\/1\.1 400 /);
    for (const path of ['/', '/favicon.ico', '/callback/', '/Callback', '/other?code=stolen']) {
      const other = await get(lb.port, path);
      assert.deepEqual([other.status, other.body], [404, ''], path);
      assert.equal(other.headers.connection, 'keep-alive', 'no "connection: close" unless asked');
    }
    // A request the protocol turns away without settling leaves the wait on too.
    const turnedAway = await get(lb.port, '/callback?state=other');
    assert.deepEqual([turnedAway.status, turnedAway.body], [400, '<p>no: not for this sign-in</p>']);
    // The right answer still ends it, and its page is sent when the caller is done.
    const page = get(lb.port, '/callback?code=the-code');
    const { code, respond } = await lb.waitForCode();
    assert.equal(code, 'the-code');
    respond(true, 'done', 'next');
    assert.deepEqual([(await page).status, (await page).body], [200, '<p>ok: done (next)</p>']);
  } finally {
    shut(lb);
  }
});

test('every page carries the same headers: not cached, no referrer, no scripts, no sniffing', async () => {
  const lb = await start();
  try {
    const refused = await get(lb.port, '/callback?error=access_denied');
    await assert.rejects(lb.waitForCode(), { code: 'refused' });
    assert.equal(refused.status, 400);
    const expected = {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      'x-content-type-options': 'nosniff',
    };
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map((name) => [name, refused.headers[name]])), expected);
    assert.equal(refused.headers.connection, 'keep-alive');
  } finally {
    shut(lb);
  }
});

test('closeConnection: every answer says "connection: close", the refusals too', async () => {
  const lb = await start({ path: '/', closeConnection: true });
  try {
    const missing = await get(lb.port, '/callback');
    assert.deepEqual([missing.status, missing.headers.connection], [404, 'close']);
    const unreadable = await raw(lb.port, 'GET // HTTP/1.1');
    assert.match(unreadable, /^HTTP\/1\.1 400 /);
    assert.match(unreadable, /\r\nConnection: close\r\n/i);
    const page = get(lb.port, '/?code=c');
    const { respond } = await lb.waitForCode();
    respond(true, 'done');
    const answer = await page;
    assert.deepEqual([answer.status, answer.headers.connection, answer.headers['cache-control']], [200, 'close', 'no-store']);
  } finally {
    shut(lb);
  }
});

test('the time limit rejects the wait with the caller\'s error; its timer holds nothing and is cleared once waited for', async (t) => {
  const late = await start({ timeoutMs: 30 });
  await assert.rejects(late.waitForCode(), (error) => error.code === 'late' && error.message === 'took too long');
  shut(late);

  const set = t.mock.method(globalThis, 'setTimeout');
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const lb = await start({ timeoutMs: 54_321 });
  try {
    const mine = set.mock.calls.filter((call) => call.arguments[1] === 54_321);
    assert.equal(mine.length, 1, 'one timer');
    const timer = mine[0].result;
    assert.equal(timer.hasRef(), false, 'the timer does not keep the app alive');
    const page = get(lb.port, '/callback?code=c');
    const { respond } = await lb.waitForCode();
    assert.ok(clear.mock.calls.some((call) => call.arguments[0] === timer), 'cleared when the answer came');
    respond(true, 'done');
    await page;
  } finally {
    shut(lb);
  }
});

test('stop ends the wait with the error it is given, also before anyone waits', async () => {
  const lb = await start();
  try {
    const cancelled = Object.assign(new Error('cancelled'), { code: 'cancelled' });
    lb.stop(cancelled);
    await assert.rejects(lb.waitForCode(), (error) => error === cancelled);
  } finally {
    shut(lb);
  }
});

test('sameState: only the very same string', () => {
  assert.equal(sameState('the-state-0123456789', 'the-state-0123456789'), true);
  assert.equal(sameState('the-state-0123456788', 'the-state-0123456789'), false);
  assert.equal(sameState('the-state', 'the-state-0123456789'), false, 'another length');
  assert.equal(sameState('', 'the-state'), false);
  assert.equal(sameState(null, 'the-state'), false, 'no state in the answer');
  assert.equal(sameState(undefined, 'the-state'), false);
  assert.equal(sameState(null, null), false);
  assert.equal(sameState(['the-state'], 'the-state'), false);
  assert.equal(sameState('é', 'e'), false);
});
