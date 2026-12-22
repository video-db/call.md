'use strict';

/**
 * The local control endpoint the call-md CLI talks to. It listens on
 * 127.0.0.1 only, on a random port, and every request must carry the
 * random token written to recorder.json (readable by this user only).
 *
 * A body that is not a JSON object gets 400, a body over 256 KB gets 413;
 * neither reaches a route.
 */

const crypto = require('crypto');
const http = require('http');

const MAX_BODY = 256 * 1024;
const DISCARD_LIMIT = 16 * MAX_BODY; // past this, a sender that keeps going is cut off

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function startControlServer(routes, { log = () => {} } = {}) {
  const token = crypto.randomBytes(24).toString('hex');

  const server = http.createServer(async (req, res) => {
    const send = (status, body, headers = {}) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
      res.end(JSON.stringify(body));
    };
    try {
      const host = String(req.headers.host || '');
      if (!/^127\.0\.0\.1(:\d+)?$/.test(host)) return send(403, { error: 'forbidden' });
      if (req.headers.origin) return send(403, { error: 'forbidden' });
      const auth = String(req.headers.authorization || '');
      const presented = Buffer.from(auth.replace(/^Bearer\s+/i, ''));
      const expected = Buffer.from(token);
      if (presented.length !== expected.length || !crypto.timingSafeEqual(presented, expected)) {
        return send(401, { error: 'unauthorized' });
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      const key = `${req.method} ${url.pathname}`;
      const route = Object.prototype.hasOwnProperty.call(routes, key) ? routes[key] : null;
      if (typeof route !== 'function') return send(404, { error: unknownEndpoint(`${req.method} ${url.pathname}`).message });
      const body = req.method === 'POST' ? await readBody(req) : Object.fromEntries(url.searchParams);
      if (key === 'POST /quit' && url.searchParams.has('when_idle')) return send(400, { error: 'when_idle belongs in the JSON body.' });
      const result = await route(body || {});
      return send(200, result === undefined ? { ok: true } : result);
    } catch (error) {
      if (error instanceof RequestError) return send(error.status, { error: error.message }, error.status === 413 ? { connection: 'close' } : {});
      log('error', 'control request failed', { error: String(error && error.stack ? error.stack : error) });
      return send(500, { error: error && error.message ? error.message : String(error) });
    }
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, token }));
  });
}

/**
 * Reads a JSON object body. An oversized body is read to the end and thrown
 * away (so the client gets the 413 instead of a reset connection), up to a
 * hard limit after which the connection is closed.
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    let size = 0;
    let tooLarge = Number.isFinite(declared) && declared > MAX_BODY;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) tooLarge = true;
      if (tooLarge) {
        chunks.length = 0;
        if (size > DISCARD_LIMIT) {
          reject(new RequestError(413, 'The request is too large.'));
          req.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new RequestError(413, 'The request is too large.'));
      if (!chunks.length) return resolve({});
      let value;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return reject(new RequestError(400, 'The request body is not valid JSON.'));
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return reject(new RequestError(400, 'The request body must be a JSON object.'));
      return resolve(value);
    });
    req.on('error', reject);
  });
}

/** What the server answers for an endpoint it doesn't have; a route throws it to look the same. */
function unknownEndpoint(key) {
  return new RequestError(404, `unknown endpoint ${key}`);
}

module.exports = { startControlServer, unknownEndpoint, MAX_BODY };
