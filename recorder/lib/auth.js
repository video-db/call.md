'use strict';

/**
 * Sign-in with the user's own VideoDB account: OAuth 2.1 authorization code
 * flow with PKCE and a loopback redirect (RFC 8252), the same standard the
 * VideoDB MCP server already runs at mcp.videodb.io. No API key to paste.
 *
 * The user lands on a "Call.md by VideoDB" sign-in page (Google, GitHub or
 * email, sign-up included), the browser comes back to 127.0.0.1, and the
 * tokens are encrypted before they touch the disk (lib/credentials.js: with
 * Call.md's own key file on macOS and Linux, by Windows on Windows).
 *
 * The console issues a rotating pair. Only the access token goes to the API.
 * The callback must name the configured issuer, and endpoints must use
 * https (plain http only on loopback for tests).
 * A client registration the server no longer knows is registered again.
 *
 * Dependencies are injected so this file runs in Electron and in tests.
 */

const crypto = require('crypto');
const { SERVERS, SIGN_IN, OAUTH_CLIENT_ID } = require('./release');
const { loopbackServer, sameState } = require('./loopback');
const { VIDEODB: T } = require('./theme');

// The servers of this build (lib/release.js): the real ones, or VideoDB's test servers in a team test build.
// "Sign in with VideoDB" is the VideoDB console's own OAuth 2.1 with PKCE (not the MCP connector's):
// scope videodb, an access token the VideoDB API takes as x-access-token, and a rotating refresh token.
const consoleHost = SERVERS.console ? new URL(SERVERS.console).host : 'the VideoDB console';
const DEFAULTS = Object.freeze({
  issuer: SERVERS.console,
  resource: null, // the console's flow names no resource
  scope: 'videodb',
  clientId: OAUTH_CLIENT_ID, // issued by VideoDB per environment (release.json); without it the app registers itself
  clientName: 'Call.md by VideoDB',
  apiBase: SERVERS.api,
  consoleUrl: SERVERS.console, // where people sign in to their VideoDB account and copy their API key
  signInTimeoutMs: 10 * 60 * 1000,
  requestTimeoutMs: 20 * 1000,
});

/** What people read when sign-in does not work. Plain, with the next step. */
const MESSAGES = Object.freeze({
  network: 'Could not reach VideoDB to sign in. Check your internet connection, then click Sign in again.',
  unavailable: 'VideoDB sign-in is not available right now. Try again later.',
  mismatch: 'The sign-in server sent details that do not match it, so sign-in stopped. Try again later.',
  unsafe: 'The sign-in server sent a link that is not a secure web page, so sign-in stopped.',
  timeout: 'Sign-in took too long, so it stopped. Click Sign in to try again.',
  cancelled: 'Sign-in was cancelled.',
  noKeyCopied: `Copy your API key at ${consoleHost} first, then click Paste key.`,
  denied: 'Sign-in was cancelled in the browser.',
  unfinished: 'Sign-in did not finish. Click Sign in to try again.',
  wrongServer: 'The sign-in answer came from a different server, so it was ignored. Click Sign in to try again.',
  rejected: 'Signed in, but the VideoDB API did not accept the returned credential. Call.md sign-in is not ready on this server yet. Try again later.',
  outdated: 'This sign-in link is out of date. Start again from the Call.md button.',
  noCode: 'The sign-in server sent no code. Click Sign in to try again.',
  badKey: `That key didn't work. Copy it again from ${consoleHost}.`,
  keyNetwork: 'Could not reach VideoDB to check the key. Check your internet connection and try again.',
});

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const trimSlash = (s) => String(s || '').replace(/\/+$/, '');

function pkcePair() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function authConfig(settings = {}, env = process.env) {
  const s = settings.auth || {};
  const issuer = trimSlash(env.CALL_MD_AUTH_ISSUER || s.issuer || DEFAULTS.issuer);
  return {
    ...DEFAULTS,
    issuer,
    resource: env.CALL_MD_AUTH_RESOURCE || s.resource || DEFAULTS.resource,
    scope: s.scope || DEFAULTS.scope,
    // A client ID to test with before it is in release.json: the data folder's settings.json (auth.oauth_client_id).
    // The release's ID was issued for this build's console only: another issuer (a test server) registers instead.
    clientId: (typeof s.oauth_client_id === 'string' && /^vdba_[A-Za-z0-9_-]{4,200}$/.test(s.oauth_client_id) ? s.oauth_client_id : null) || (issuer === trimSlash(DEFAULTS.issuer) ? DEFAULTS.clientId : null),
    apiBase: trimSlash(env.VIDEO_DB_BASE_URL || s.api_base || DEFAULTS.apiBase),
  };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * A web page that may be handed to the browser: https, or plain http on this
 * computer only (local testing). Anything else (file:, smb:, an app link) is
 * refused, so a server can never make the browser open a file or an app.
 */
function isWebUrl(value, { allowLoopbackHttp = true } = {}) {
  let u;
  try {
    u = new URL(String(value));
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === 'https:') return Boolean(u.hostname);
  return allowLoopbackHttp && u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname);
}

const SIGNED_IN_PAGE = "You're signed in. You can close this tab.";

// Use only the configured console and fixed parameters. The callback query contains the code and state.
function welcomeUrl(consoleUrl) {
  if (!consoleUrl) return null;
  const url = new URL('/', consoleUrl);
  url.search = new URLSearchParams({ page: 'apps', app: 'call-md', welcome: '1' });
  return url.href;
}

// The callback address holds the sign-in code. Even the fallback link must send no referrer.
function callbackPage(ok, message, { location } = {}) {
  if (ok && location) {
    return `<!doctype html><title>Call.md</title><a href="${escapeHtml(location)}" rel="noreferrer">Continue to VideoDB</a>`;
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Call.md</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<style>
*{box-sizing:border-box}
html{color-scheme:light;background:${T.paper}}
body{margin:0;background:${T.paper};color:${T.ink};font:16px/1.55 ${T.sans};letter-spacing:.01em;-webkit-font-smoothing:antialiased}
main{max-width:640px;margin:0 auto;padding:clamp(48px,14vh,140px) 28px 64px}
.kicker{display:flex;align-items:center;gap:9px;margin:0 0 18px;font:500 12px/1.4 ${T.label};letter-spacing:.06em;text-transform:uppercase;color:${T.ink2}}
.dot{width:9px;height:9px;border-radius:50%;background:${ok ? T.signal : T.ash}}
h1{margin:0;font-size:40px;line-height:1.1;font-weight:500;letter-spacing:-.02em;text-wrap:balance}
p{margin:14px 0 0;color:${T.graphite};max-width:54ch}
@media (max-width:480px){h1{font-size:32px}}
</style></head>
<body><main>
<p class="kicker"><span class="dot"></span>Call.md by VideoDB</p>
<h1>${ok ? 'Call.md is ready to record' : 'Sign-in did not finish'}</h1>
<p>${escapeHtml(message)}</p>
</main></body></html>`;
}

/** Whether a piece of text has the shape of a VideoDB API key: one word, no spaces. Says nothing about whether it works. */
function looksLikeApiKey(text) {
  return /^[A-Za-z0-9_\-.]{16,256}$/.test(String(text || '').trim());
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** An error with a code the app can act on (stay quiet after a cancel). */
function signInError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

/** Aborts when either the caller's signal or the time limit fires. */
function withDeadline(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// Only failures known to precede an HTTP request make transport retries safe.
// A generic disconnect, reset or timeout may have lost a successful rotation.
function beforeSend(error) {
  const code = error?.cause?.code || error?.code;
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return true;
  return /\bERR_(?:INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|CONNECTION_REFUSED|CONNECTION_TIMED_OUT|ADDRESS_UNREACHABLE|PROXY_CONNECTION_FAILED)\b/.test(`${code} ${error?.message}`);
}

// The whole step, whatever the fetch does with its abort signal: a body that stalls after the headers, or a fetch that
// ignores the signal, must never hold a refresh (and every start and quit waiting on it) forever.
function bounded(promise, ms, error) {
  let timer;
  const limit = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(error), ms);
    timer.unref?.();
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

function tokenPair(tokens, started, previous) {
  const expiresAt = started + tokens?.expires_in * 1000;
  if (![tokens?.access_token, tokens?.refresh_token].every((t) => typeof t === 'string' && t.trim()) ||
      tokens.refresh_token === previous || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0 ||
      !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw signInError('incomplete', MESSAGES.unfinished);
  }
  return { access_token: tokens.access_token, refresh_token: tokens.refresh_token, expires_at: expiresAt };
}

class Auth {
  /**
   * @param {object} deps
   *   fetch(url, init)            HTTP client (Electron net.fetch or global fetch)
   *   openExternal(url)           opens the system browser
   *   load() / save(obj) / clear()  encrypted credential storage
   *   getSettings() / patchSettings(patch)
   *   log(level, msg, extra)
   */
  constructor(deps) {
    this.d = deps;
    this.pending = null;
    this.signIns = 0; // sign-ins that ended, whichever way: a start that waits compares it (main.js startWaited)
    this.flow = null; // the browser sign-in under way: its page, and how to stop it
    this.refreshing = null;
    this.retry = null;
    this.closing = false;
    this.generation = 0;
    this.expired = false;
    // A refresh as a whole: discovery (two tries) or the token exchange, each, never longer than this.
    this.limitMs = deps.refreshLimitMs || DEFAULTS.requestTimeoutMs + 5000;
  }

  config() {
    return authConfig(this.d.getSettings());
  }

  session() {
    const stored = this.d.load();
    if (stored?.rotation && this.refreshing?.id !== stored.rotation) return null;
    const saved = stored?.rotation ? this.refreshing.saved : stored;
    if (!saved || saved.api_key) return saved;
    const cfg = this.config();
    const client = cfg.clientId || this.cachedClient(cfg);
    if (!isWebUrl(saved.issuer) || saved.issuer !== cfg.issuer || (saved.refresh_token && !saved.client_id) || (client && client !== saved.client_id)) return null;
    return saved;
  }

  // Bind page writes to the verified /user identity, never an email, key or rotating token.
  // When supplied, the credential must still belong to this exact session after any await.
  pageOwner(credential) {
    const saved = this.session();
    const key = saved?.api_key || saved?.access_token;
    if (!key || (credential !== undefined && credential !== key)) return null;
    if (!saved.api_key && !saved.refresh_token && Date.now() >= saved.expires_at) return null;
    const id = saved.user_id;
    if (!(typeof id === 'string' && id.trim()) && !(Number.isSafeInteger(id) && id > 0)) return null;
    const cfg = this.config();
    if (cfg.apiBase !== SERVERS.api || cfg.issuer !== SERVERS.console || !SERVERS.pages) return null;
    const scope = [SERVERS.api, SERVERS.console, SERVERS.pages, id];
    return crypto.createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  }

  status() {
    const saved = this.session();
    if (!saved && (this.expired || this.d.load()?.rotation)) return { signedIn: false, pending: Boolean(this.pending), expired: true };
    if (!saved || !(saved.api_key || saved.access_token)) return { signedIn: false, pending: Boolean(this.pending) };
    // An access token that ran out with no way to refresh it is a signed-out account.
    if (!saved.api_key && saved.expires_at && Date.now() >= saved.expires_at && !saved.refresh_token) return { signedIn: false, pending: Boolean(this.pending), expired: true };
    return { signedIn: true, method: saved.method === 'key' ? 'key' : 'oauth', email: saved.email || null, name: saved.name || null, userId: saved.user_id || null, billingUrl: this.billingUrl() };
  }

  /** Where to add credits for this account: an https page from the sign-in server, or null. */
  billingUrl() {
    const saved = this.session();
    const url = saved && saved.billing_url;
    return url && isWebUrl(url, { allowLoopbackHttp: false }) ? url : null;
  }

  async metadata(cfg, signal) {
    const urls = [`${cfg.issuer}/.well-known/oauth-authorization-server`, `${cfg.issuer}/.well-known/openid-configuration`];
    let mismatch = false;
    for (const url of urls) {
      try {
        const res = await this.d.fetch(url, { redirect: 'error', headers: { accept: 'application/json' }, signal: withDeadline(signal, cfg.requestTimeoutMs) });
        if (!res.ok) continue;
        const meta = await res.json();
        if (!meta || !meta.authorization_endpoint || !meta.token_endpoint) continue;
        // RFC 8414: metadata that names another issuer must not be used (mix-up defence).
        if (meta.issuer !== undefined && trimSlash(meta.issuer) !== cfg.issuer) {
          mismatch = true;
          this.d.log('warn', 'oauth metadata names another issuer', { expected: cfg.issuer, got: String(meta.issuer).slice(0, 200) });
          continue;
        }
        for (const field of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) {
          if (meta[field] !== undefined && (!isWebUrl(meta[field]) || new URL(meta[field]).origin !== new URL(cfg.issuer).origin)) {
            this.d.log('warn', 'oauth metadata endpoint is not https', { field });
            throw signInError('unsafe', MESSAGES.unsafe);
          }
        }
        return meta;
      } catch (error) {
        if (signal && signal.aborted) throw error;
        if (error && error.code === 'unsafe') throw error;
        this.d.log('warn', 'oauth metadata fetch failed', { url, error: String(error) });
      }
    }
    throw mismatch ? signInError('mismatch', MESSAGES.mismatch) : signInError('network', MESSAGES.network);
  }

  /** The registration this computer uses, if it is still good. */
  cachedClient(cfg) {
    const a = this.d.getSettings().auth || {};
    if (!a.client_id || a.client_issuer !== cfg.issuer) return null;
    if (Number(a.client_expires_at) > 0 && Date.now() >= Number(a.client_expires_at)) return null;
    return a.client_id;
  }

  /** Drops the cached registration, so the next sign-in registers again. */
  forgetClient(why) {
    const a = this.d.getSettings().auth || {};
    if (!a.client_id) return;
    this.d.patchSettings({ auth: { ...a, client_id: null, client_issuer: null, client_expires_at: null } });
    this.d.log('info', 'oauth client registration dropped', { why });
  }

  /** Dynamic client registration (RFC 7591), cached per issuer until the server stops knowing it. */
  async clientId(cfg, meta, signal) {
    // A client ID VideoDB issued for Call.md: no registration.
    if (cfg.clientId) return cfg.clientId;
    const cached = this.cachedClient(cfg);
    if (cached) return cached;
    if (!meta.registration_endpoint) throw signInError('unavailable', MESSAGES.unavailable);
    let res;
    try {
      res = await this.d.fetch(meta.registration_endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          client_name: cfg.clientName,
          redirect_uris: ['http://127.0.0.1/callback'],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          application_type: 'native',
          scope: cfg.scope,
        }),
        signal: withDeadline(signal, cfg.requestTimeoutMs),
      });
    } catch (error) {
      if (signal && signal.aborted) throw error;
      this.d.log('warn', 'oauth registration failed', { error: String(error) });
      throw signInError('network', MESSAGES.network);
    }
    const body = res.ok ? await res.json().catch(() => ({})) : {};
    if (!res.ok || !body.client_id) {
      this.d.log('warn', 'oauth registration refused', { status: res.status });
      throw signInError('unavailable', MESSAGES.unavailable);
    }
    const expires = Number(body.client_secret_expires_at) > 0 ? Number(body.client_secret_expires_at) * 1000 : null;
    const settings = this.d.getSettings();
    this.d.patchSettings({ auth: { ...(settings.auth || {}), client_id: body.client_id, client_issuer: cfg.issuer, client_expires_at: expires } });
    return body.client_id;
  }

  /** How people sign in: 'console' or 'browser' (lib/release.js). */
  mode() {
    return this.d.signInMode === 'browser' || this.d.signInMode === 'console' ? this.d.signInMode : SIGN_IN;
  }

  /**
   * Sign-in in the browser. Resolves with the account identity once the
   * credential is stored. Two ways, by this release's switch:
   *   console  The VideoDB console opens. The person signs in or signs up
   *            there and copies their API key; handing it to Call.md
   *            (useApiKey) ends the wait. The recordings then go to that
   *            VideoDB account.
   *   browser  The OAuth sign-in below, which hands the key back by itself.
   * Either way: While one is under way, another call returns the same sign-in;
   * with reopen it also opens the same sign-in page again (the user closed
   * the tab). Once it times out or is cancelled, the next call starts afresh.
   */
  signIn({ reopen = false } = {}) {
    if (this.pending) {
      if (reopen && this.flow && this.flow.url) {
        Promise.resolve(this.showPage(this.flow)).catch((e) => this.d.log('warn', 'could not reopen the sign-in page', { error: String(e) }));
        this.d.log('info', 'sign-in page opened again');
      }
      return this.pending;
    }
    const flow = { url: null, abort: new AbortController(), stop: null, cancelled: false };
    this.flow = flow;
    let cancel;
    const cancelled = new Promise((_, reject) => {
      cancel = reject;
    });
    cancelled.catch(() => {}); // a cancel after the race settled is nobody's error
    let finish;
    const finished = new Promise((resolve) => {
      finish = resolve;
    });
    flow.cancel = () => {
      if (flow.cancelled || flow.finished) return;
      flow.cancelled = true;
      const error = signInError('cancelled', MESSAGES.cancelled);
      flow.abort.abort();
      if (flow.stop) flow.stop(error);
      cancel(error);
    };
    // Signed in another way meanwhile (an API key through the control server): this sign-in is done too.
    flow.finish = (identity) => {
      if (flow.cancelled || flow.finished) return;
      flow.finished = true;
      finish(identity);
      flow.abort.abort();
      if (flow.stop) flow.stop(signInError('superseded', 'Signed in with an API key instead.'));
    };
    const run = this.runSignIn(flow);
    run.catch(() => {}); // the race below reports it
    this.pending = Promise.race([run, cancelled, finished])
      .catch((error) => {
        // A sign-in that never came back may be a registration the server forgot: register afresh next time.
        if (error && (error.code === 'cancelled' || error.code === 'signin_timeout' || error.code === 'invalid_client')) this.forgetClient(error.code);
        throw error;
      })
      .finally(() => {
        if (this.flow === flow) this.flow = null;
        this.pending = null;
        this.signIns += 1; // with pending, so that at every moment one of the two tells of it
      });
    return this.pending;
  }

  /** Stops the browser sign-in under way. Returns whether there was one. */
  cancel() {
    if (!this.flow) return false;
    this.flow.cancel();
    this.d.log('info', 'sign-in cancelled');
    return true;
  }

  /**
   * Sign-in through the VideoDB console: opens it, and waits for the API key
   * the person copies there. useApiKey ends the wait (flow.finish); so do
   * Cancel and the time limit. Nothing is fetched and nothing is listened on.
   */
  /**
   * Where a console sign-in is shown: the app's setup window (showSignIn),
   * where the key is pasted and the console is one link away, or the console
   * itself in the browser when the app has no such window.
   */
  showPage(flow) {
    if (flow.console && typeof this.d.showSignIn === 'function') return this.d.showSignIn(flow.url);
    return this.d.openExternal(flow.url);
  }

  async runConsoleSignIn(flow) {
    const cfg = this.config();
    if (!isWebUrl(cfg.consoleUrl, { allowLoopbackHttp: false })) throw signInError('unsafe', MESSAGES.unsafe);
    flow.url = cfg.consoleUrl;
    if (flow.cancelled) throw signInError('cancelled', MESSAGES.cancelled);
    flow.console = true;
    await this.showPage(flow);
    this.d.log('info', typeof this.d.showSignIn === 'function' ? 'sign-in opened the setup window' : 'sign-in opened the VideoDB console', { console: new URL(flow.url).host });
    return new Promise((_, reject) => {
      const timer = setTimeout(() => reject(signInError('signin_timeout', MESSAGES.timeout)), cfg.signInTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      flow.stop = (error) => {
        clearTimeout(timer);
        reject(error);
      };
    });
  }

  async runSignIn(flow) {
    if (this.mode() === 'console') return this.runConsoleSignIn(flow);
    const cfg = this.config();
    const signal = flow.abort.signal;
    if (!cfg.issuer) throw signInError('unavailable', MESSAGES.unavailable);
    const meta = await this.metadata(cfg, signal);
    const clientId = await this.clientId(cfg, meta, signal);
    if (flow.cancelled) throw signInError('cancelled', MESSAGES.cancelled);
    const { verifier, challenge } = pkcePair();
    const state = b64url(crypto.randomBytes(16));
    const { server, port, waitForCode, stop } = await this.loopback(state, cfg.signInTimeoutMs, { issuer: cfg.issuer });
    flow.stop = stop;
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    try {
      const url = new URL(meta.authorization_endpoint);
      const params = {
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: cfg.scope,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: cfg.resource,
      };
      for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, v);
      flow.url = url.toString();
      if (flow.cancelled) throw signInError('cancelled', MESSAGES.cancelled);
      await this.d.openExternal(flow.url);
      this.d.log('info', 'sign-in opened in the browser', { issuer: cfg.issuer });

      const { code, respond } = await waitForCode();
      try {
        const started = Date.now();
        const tokens = await this.tokenRequest(meta.token_endpoint, {
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: verifier,
          resource: cfg.resource,
        }, signal);
        const identity = await this.store(cfg, clientId, tokens, signal, started, meta.token_endpoint);
        respond(true, SIGNED_IN_PAGE, { location: welcomeUrl(cfg.consoleUrl) });
        return identity;
      } catch (error) {
        respond(false, error.message);
        throw error;
      }
    } finally {
      server.close();
    }
  }

  /** One-shot local server for the OAuth redirect. */
  loopback(expectedState, timeoutMs, { issuer = this.config().issuer } = {}) {
    return loopbackServer({
      path: '/callback',
      timeoutMs,
      timeoutError: () => signInError('signin_timeout', MESSAGES.timeout),
      page: callbackPage,
      handle: ({ url, respond, settle }) => {
        if (url.searchParams.getAll('state').length !== 1 || !sameState(url.searchParams.get('state'), expectedState)) {
          respond(false, MESSAGES.outdated);
          return;
        }
        // RFC 9207: the answer names the server that sent it; a different one is a mix-up.
        const iss = url.searchParams.get('iss');
        if (iss !== issuer || url.searchParams.getAll('iss').length !== 1) {
          respond(false, MESSAGES.wrongServer);
          settle.rej(signInError('wrong_server', MESSAGES.wrongServer));
          return;
        }
        const error = url.searchParams.get('error');
        if (error) {
          if (error === 'access_denied') {
            respond(false, MESSAGES.denied);
            settle.rej(signInError('denied', MESSAGES.denied));
          } else if (error === 'invalid_client' || error === 'unauthorized_client') {
            respond(false, MESSAGES.unfinished);
            settle.rej(signInError('invalid_client', MESSAGES.unfinished));
          } else {
            respond(false, MESSAGES.unfinished);
            settle.rej(signInError('server', MESSAGES.unfinished));
          }
          return;
        }
        const code = url.searchParams.get('code');
        if (!code) {
          respond(false, MESSAGES.noCode);
          settle.rej(signInError('server', MESSAGES.noCode));
          return;
        }
        settle.res({ code, respond });
      },
    });
  }

  /** POST to the token endpoint. Errors carry the server's error code and HTTP status for the caller. */
  async tokenRequest(endpoint, form, signal) {
    let res;
    try {
      res = await this.d.fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        // Fields with no value are left out (the console's flow names no resource).
        body: new URLSearchParams(Object.entries(form).filter(([, v]) => v !== null && v !== undefined && v !== '')).toString(),
        signal: withDeadline(signal, DEFAULTS.requestTimeoutMs),
      });
    } catch (error) {
      if (signal && signal.aborted) throw error;
      throw signInError('network', MESSAGES.network, { safeToRetry: beforeSend(error) });
    }
    // Invalid JSON in a complete response differs from a body cut off in transit.
    const body = await res.json().catch((error) => {
      if (error instanceof SyntaxError) return null;
      throw signInError('network', MESSAGES.network);
    });
    const noTokens = !body?.access_token && !body?.refresh_token;
    const oauth = ['invalid_client', 'invalid_grant'].includes(body?.error) ? body.error : null;
    if (!res.ok || oauth || noTokens) {
      this.d.log('warn', 'token request refused', { status: res.status, error: oauth });
      throw signInError(oauth === 'invalid_client' ? 'invalid_client' : 'refused', MESSAGES.unfinished, {
        status: res.status, oauthError: oauth,
        safeToRetry: !oauth && noTokens,
      });
    }
    return body;
  }

  /** Check the credential against the VideoDB API and keep it encrypted. */
  async store(cfg, clientId, tokens, signal, started, endpoint) {
    let pair = tokenPair(tokens, started);
    let identity;
    try {
      identity = await this.identity(cfg.apiBase, pair.access_token, { refreshable: true });
    } catch (error) {
      if (this.closing || signal.aborted || error.code !== 'unauthorized') throw error;
      const before = Date.now();
      const next = await this.tokenRequest(endpoint, {
        grant_type: 'refresh_token', client_id: clientId, refresh_token: pair.refresh_token, resource: cfg.resource,
      }, signal);
      pair = tokenPair(next, before, pair.refresh_token);
      identity = await this.identity(cfg.apiBase, pair.access_token);
    }
    if (signal.aborted) throw signInError('cancelled', MESSAGES.cancelled);
    if (!identity || Date.now() >= pair.expires_at) throw signInError('rejected', MESSAGES.rejected);
    const now = Date.now();
    this.retry = null;
    this.d.save({
      issuer: cfg.issuer,
      client_id: clientId,
      ...pair,
      billing_url: typeof tokens.billing_url === 'string' && isWebUrl(tokens.billing_url, { allowLoopbackHttp: false }) ? tokens.billing_url : null,
      email: identity.email,
      name: identity.name,
      user_id: identity.user_id,
      signed_in_at: new Date(now).toISOString(),
    });
    this.d.log('info', 'signed in', { email: identity.email });
    return identity;
  }

  /** GET /user with the credential. Null when it is rejected; throws when VideoDB cannot be reached. */
  async identity(apiBase, credential, { refreshable = false } = {}) {
    const res = await this.d.fetch(`${apiBase}/user`, {
      redirect: 'error',
      headers: { 'x-access-token': credential, accept: 'application/json', 'x-videodb-client': 'call-md' },
      signal: AbortSignal.timeout(DEFAULTS.requestTimeoutMs),
    });
    if (refreshable && res.status === 401) throw signInError('unauthorized', MESSAGES.rejected);
    if (!res.ok) return null;
    const body = await res.json().catch(() => ({}));
    const data = body?.data;
    if (body?.success !== true || !data?.user_id) return null;
    return { email: data.email || null, name: data.name || data.user_name || null, user_id: data.user_id || null };
  }

  // Renew even when a live call has no API traffic. Never open a browser.
  startRenewal() {
    if (this.closing || this.renewalTimer) return;
    const check = () => {
      if (this.session()?.refresh_token) this.credential().catch(() => this.d.log('warn', 'could not renew sign-in'));
    };
    this.renewalTimer = setInterval(check, 10_000);
    this.renewalTimer.unref?.();
    check();
  }

  async shutdown() {
    this.closing = true;
    clearInterval(this.renewalTimer);
    // Discovery can be cancelled. After dispatch the answer must be saved.
    const pending = this.refreshing;
    pending?.discovery.abort();
    // An exchange already sent gets its answer saved, but quit never waits past the refresh's own bound.
    if (pending) await bounded(pending.promise, this.limitMs + 1000, null).catch(() => {});
  }

  /**
   * A credential for the VideoDB SDK, refreshing an expired access token when
   * needed. Never returns a token past its expiry: when the refresh fails,
   * there is no credential (and a refresh the server refused signs out).
   * refresh: VideoDB just refused the current token (revoked, or the clocks
   * disagree), so get a new one even if it has not expired here.
   */
  async credential({ refresh = false, used } = {}) {
    const saved = this.session();
    if (!saved) return null;
    if (saved.api_key) return saved.api_key;
    if (!saved.access_token) return null;
    const expiresAt = Number(saved.expires_at);
    const forced = refresh && (!used || used === saved.access_token);
    if (this.refreshing && this.refreshing.saved.refresh_token === saved.refresh_token) {
      if (forced) this.refreshing.forced = true;
      return this.refreshing.promise;
    }
    const retry = this.retry?.token === saved.refresh_token ? this.retry : null;
    if (forced && retry) retry.forced = true;
    const usable = !forced && !retry?.forced && Date.now() < expiresAt;
    if (this.closing || (retry && Date.now() < retry.at)) return usable ? saved.access_token : null;
    if (!retry && usable && (refresh || Date.now() < expiresAt - 60_000)) return saved.access_token;
    if (!saved.refresh_token) {
      if (!forced && Date.now() < expiresAt) return saved.access_token;
      this.endSession();
      return null;
    }
    // Only the same sign-in can join a rotation. A late completion must
    // neither overwrite a replacement nor detach its pending request.
    const pending = {
      saved, forced: forced || retry?.forced, discovery: new AbortController(),
      id: crypto.randomUUID(), revokeToken: saved.refresh_token,
    };
    pending.promise = this.refresh(pending).finally(() => {
      if (this.refreshing === pending) this.refreshing = null;
    });
    this.refreshing = pending;
    return pending.promise;
  }

  endSession(temporary = false) {
    this.d.clear();
    this.retry = null;
    this.expired = true;
    this.d.onExpired?.(temporary ? 'VideoDB is temporarily unavailable. Sign in again.' : 'Your VideoDB sign-in has ended. Sign in again.', { refused: !temporary });
  }

  async refresh(pending) {
    const { saved, id } = pending;
    const cfg = this.config();
    let dispatched = false;
    const current = () => this.session()?.refresh_token === saved.refresh_token;
    try {
      // Nothing is sent yet: a discovery that never answers is safe to try again later.
      const meta = await bounded(this.metadata(cfg, pending.discovery.signal), this.limitMs * 2, signInError('network', MESSAGES.network, { safeToRetry: true }));
      if (this.closing || !current()) return null;
      // Retire the single-use token on disk BEFORE dispatch. Only this
      // process can resolve the marker. A crash or failed save cannot replay it.
      this.d.save({ rotation: id });
      dispatched = true;
      pending.revokeToken = null;
      const started = Date.now();
      // Sent, then no answer in time: a lost reply, never replayed (the rotation's rule).
      const tokens = await bounded(this.tokenRequest(meta.token_endpoint, {
        grant_type: 'refresh_token',
        refresh_token: saved.refresh_token,
        client_id: saved.client_id,
        resource: cfg.resource,
      }), this.limitMs, signInError('network', MESSAGES.network));
      const pair = tokenPair(tokens, started, saved.refresh_token);
      pending.revokeToken = pair.refresh_token;
      if (!current()) return null;
      this.d.save({ ...saved, ...pair });
      this.retry = null;
      return pair.access_token;
    } catch (error) {
      const safe = !dispatched || error?.safeToRetry === true;
      if (safe) pending.revokeToken = saved.refresh_token;
      if (!current()) return null;
      if (safe) {
        if (dispatched) {
          try {
            this.d.save(saved);
          } catch {
            this.endSession(true);
            return null;
          }
        }
        if (!this.closing) {
          const previous = this.retry?.token === saved.refresh_token ? this.retry : null;
          const delay = Math.min(300_000, previous ? previous.delay * 2 : 10_000);
          this.retry = { token: saved.refresh_token, delay, at: Date.now() + delay, forced: pending.forced };
          if (!previous) this.d.onTemporaryFailure?.('Could not renew your VideoDB sign-in. Call.md will try again.');
        }
        return !pending.forced && Date.now() < saved.expires_at ? saved.access_token : null;
      }
      const invalidClient = error?.code === 'invalid_client';
      const refused = invalidClient || error?.oauthError === 'invalid_grant';
      this.d.log('warn', refused ? 'token refresh refused, signed out' : 'token refresh interrupted, signed out');
      this.endSession(!refused);
      if (invalidClient && this.cachedClient(cfg) === saved.client_id) this.forgetClient('invalid_client');
      return null;
    }
  }

  /**
   * A VideoDB API key handed over through the control server (for testing;
   * people sign in with VideoDB), checked against the API and stored
   * encrypted exactly like an OAuth credential. Never logged or echoed.
   */
  async useApiKey(apiKey) {
    const generation = this.generation;
    const key = String(apiKey || '').trim();
    if (!looksLikeApiKey(key)) throw signInError('bad_key', MESSAGES.badKey);
    const cfg = this.config();
    let identity;
    try {
      identity = await this.identity(cfg.apiBase, key);
    } catch (error) {
      this.d.log('warn', 'api key check failed', { error: String(error && error.name) });
      throw signInError('network', MESSAGES.keyNetwork);
    }
    if (generation !== this.generation) throw signInError('cancelled', MESSAGES.cancelled);
    if (!identity) throw signInError('bad_key', MESSAGES.badKey);
    this.retry = null;
    this.signIns += 1;
    this.d.save({
      issuer: null,
      client_id: null,
      api_key: key,
      access_token: null,
      refresh_token: null,
      expires_at: null,
      billing_url: null,
      email: identity.email,
      name: identity.name,
      user_id: identity.user_id,
      method: 'key',
      signed_in_at: new Date().toISOString(),
    });
    this.d.log('info', 'signed in with an API key', { email: identity.email });
    // A browser sign-in that was waiting (maybe for a recording to start) finishes with this account.
    if (this.flow) this.flow.finish(identity);
    return identity;
  }

  /** The API key sign-in as a result for the app and the CLI: { ok, status, email } or { ok: false, message }. */
  async keySignIn(apiKey) {
    try {
      const identity = await this.useApiKey(apiKey);
      return { ok: true, status: 'signed_in', email: identity.email, message: `Signed in${identity.email ? ` as ${identity.email}` : ''}.` };
    } catch (error) {
      return { ok: false, message: (error && error.message) || MESSAGES.badKey };
    }
  }

  signOut() {
    this.cancel();
    this.generation++;
    const saved = this.session();
    const pending = saved?.refresh_token && this.refreshing?.saved.refresh_token === saved.refresh_token ? this.refreshing : null;
    // Block new access immediately. Only the revocation request may use a late pair.
    const cleared = this.d.clear();
    this.expired = false;
    this.retry = null;
    if (saved?.refresh_token) {
      this.revoke(saved, pending).catch(() => {
        if (cleared !== false) this.d.onRevokeFailure?.('Signed out. Could not confirm with VideoDB.');
      });
    }
    return cleared === false
      ? { ok: false, message: 'Could not remove the saved sign-in from this computer.' }
      : { ok: true, message: 'Signed out.' };
  }

  async revoke(saved, pending) {
    if (pending) await pending.promise.catch(() => {});
    const token = pending ? pending.revokeToken : saved.refresh_token;
    if (!token) throw new Error('Refresh reply unavailable');
    const response = await this.d.fetch(`${saved.issuer}/oauth/revoke`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, client_id: saved.client_id }).toString(),
      signal: AbortSignal.timeout(DEFAULTS.requestTimeoutMs),
    });
    if (response.status !== 200) throw new Error('Revocation unconfirmed');
  }
}

module.exports = { Auth, authConfig, pkcePair, isWebUrl, looksLikeApiKey, callbackPage, DEFAULTS, MESSAGES, SIGNED_IN_PAGE };
