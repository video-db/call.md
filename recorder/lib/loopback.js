'use strict';

/**
 * The one-time local server a sign-in's answer comes back to (RFC 8252): 127.0.0.1 only, on a port the system
 * picks, one path. The VideoDB sign-in (auth.js) brings its own protocol (handle) and its own page; the server,
 * the answers to anything else, the page's headers and the time limit are here.
 */

const crypto = require('crypto');
const http = require('http');

/** What every page sent back carries. */
const PAGE_HEADERS = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  // This address holds the sign-in code: it is never sent on as a referrer, and the page runs no scripts.
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
});

/** Whether an answer's state is the one this sign-in sent, compared in constant time. Anything but two equal strings is not. */
function sameState(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Starts the server. Resolves to { server, port, waitForCode(), stop(error) }: waitForCode settles with what
 * handle settles, or rejects with timeoutError() after timeoutMs, or with what stop was given.
 *
 *   path             the one path answered; any other gets 404, and an address that cannot be read 400
 *   timeoutMs        how long the answer is waited for
 *   timeoutError()   the error for that
 *   closeConnection  every answer says "connection: close"
 *   page(ok, message, extra)        the HTML of an answer
 *   handle({ url, respond, settle }) the protocol: respond(ok, message, extra) sends a page (200 or 400);
 *                    settle.res(value) and settle.rej(error) end the wait. Returning without settling leaves it on.
 */
function loopbackServer({ path, timeoutMs, timeoutError, closeConnection = false, page, handle }) {
  return new Promise((resolve, reject) => {
    let settle;
    const codePromise = new Promise((res, rej) => {
      settle = { res, rej };
    });
    codePromise.catch(() => {}); // rejected before anyone waits (cancel, timeout): reported by waitForCode
    const refuse = (res, status) => (closeConnection ? res.writeHead(status, { connection: 'close' }) : res.writeHead(status)).end();
    const server = http.createServer((req, res) => {
      let url;
      try {
        url = new URL(req.url, 'http://127.0.0.1');
      } catch {
        refuse(res, 400); // an address that cannot be read ("//"): turned away, the wait goes on
        return;
      }
      if (url.pathname !== path) {
        refuse(res, 404);
        return;
      }
      const respond = (ok, message, extra) => {
        res.writeHead(ok ? 200 : 400, closeConnection ? { ...PAGE_HEADERS, connection: 'close' } : { ...PAGE_HEADERS });
        res.end(page(ok, message, extra));
      };
      handle({ url, respond, settle });
    });
    const timer = setTimeout(() => settle.rej(timeoutError()), timeoutMs);
    timer.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        waitForCode: () => codePromise.finally(() => clearTimeout(timer)),
        stop: (error) => settle.rej(error),
      });
    });
  });
}

module.exports = { loopbackServer, sameState };
