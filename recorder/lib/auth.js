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
 * The token response must carry a credential the VideoDB API accepts:
 * either `videodb_api_key`, or an `access_token` that api.videodb.io accepts
 * as x-access-token.
 *
 * Hardening: the server's metadata must name the issuer it was fetched
 * from (RFC 8414), its endpoints must be https (plain http only on this
 * computer, for local testing), and when it says it sends `iss` with the
 * answer (RFC 9207) the answer must carry the same issuer. A token refresh
 * the server refuses signs the user out; an expired token is never reused.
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
// scope videodb, an access token the VideoDB API takes as x-access-token, 30 days, no refresh token.
const DEFAULTS = Object.freeze({
  issuer: new URL(SERVERS.console).origin,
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
  noKeyCopied: `Copy your API key at ${new URL(SERVERS.console).host} first, then click Paste key.`,
  denied: 'Sign-in was cancelled in the browser.',
  unfinished: 'Sign-in did not finish. Click Sign in to try again.',
  wrongServer: 'The sign-in answer came from a different server, so it was ignored. Click Sign in to try again.',
  rejected: 'Signed in, but the VideoDB API did not accept the returned credential. Call.md sign-in is not ready on this server yet. Try again later.',
  outdated: 'This sign-in link is out of date. Start again from the Call.md button.',
  noCode: 'The sign-in server sent no code. Click Sign in to try again.',
  badKey: `That key didn't work. Copy it again from ${new URL(SERVERS.console).host}.`,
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

const SIGNED_IN_PAGE = 'Call.md is ready to record. You can close this tab and go back to your meeting.';
const AUTO_AFTER_SEC = 5; // the signed-in page waits this long before it goes on to VideoDB's page in the assistant

/**
 * The page the browser lands on when a sign-in ends, in the VideoDB theme
 * (lib/theme.js). No scripts, and nothing loaded from the network.
 *
 * next (only after a sign-in that worked; lib/assistants.js afterSignIn):
 *   links: VideoDB's page in Claude and in ChatGPT, as buttons
 *   auto:  the one this page goes on to by itself after a few seconds
 * Call.md cannot connect VideoDB inside Claude or ChatGPT: the person does
 * that there. This page makes it the same trip as signing in: the browser
 * has just signed in to VideoDB, and goes straight on.
 *
 * The address of this page holds the sign-in code, so the page tells the
 * browser to send no referrer to wherever it goes next.
 */
function callbackPage(ok, message, next = null) {
  const links = ok && next && Array.isArray(next.links) ? next.links.filter((l) => l && typeof l.url === 'string' && /^https:\/\//.test(l.url)) : [];
  const auto = links.find((l) => l.id === (next && next.auto)) || null;
  const names = links.map((l) => l.name);
  const who = auto ? auto.name : names.join(' or ');
  const step = links.length
    ? `<section>
<p class="kicker">One more step</p>
<h2>Connect VideoDB to ${escapeHtml(who)}</h2>
<p>Every call you record is saved in your VideoDB account. Connect VideoDB to ${escapeHtml(who)} with this same account, and your meeting recordings are there in any chat.</p>
<p class="row">${links.map((l, i) => `<a class="btn${(auto ? l === auto : i === 0) ? ' dark' : ''}" href="${escapeHtml(l.url)}" rel="noreferrer noopener">${escapeHtml(l.label)}</a>`).join('')}</p>
<p class="note">${auto ? `This page goes on to VideoDB in ${escapeHtml(auto.name)} in a few seconds. Close this tab to skip it.` : 'Or close this tab. The Call.md menu has both at any time.'}</p>
</section>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Call.md</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">${auto ? `\n<meta http-equiv="refresh" content="${AUTO_AFTER_SEC};url=${escapeHtml(auto.url)}">` : ''}
<style>
*{box-sizing:border-box}
html{color-scheme:light;background:${T.paper}}
body{margin:0;background:${T.paper};color:${T.ink};font:16px/1.55 ${T.sans};letter-spacing:.01em;-webkit-font-smoothing:antialiased}
main{max-width:640px;margin:0 auto;padding:clamp(48px,14vh,140px) 28px 64px}
.kicker{display:flex;align-items:center;gap:9px;margin:0 0 18px;font:500 12px/1.4 ${T.label};letter-spacing:.06em;text-transform:uppercase;color:${T.ink2}}
.dot{width:9px;height:9px;border-radius:50%;background:${ok ? T.signal : T.ash}}
h1{margin:0;font-size:40px;line-height:1.1;font-weight:500;letter-spacing:-.02em;text-wrap:balance}
h2{margin:0;font-size:24px;line-height:1.2;font-weight:500;letter-spacing:-.01em;text-wrap:balance}
p{margin:14px 0 0;color:${T.graphite};max-width:54ch}
section{margin-top:40px;padding-top:28px;border-top:1px solid ${T.rule2}}
section .kicker{color:${T.signalInk}}
.row{display:flex;flex-wrap:wrap;gap:10px;margin-top:22px;max-width:none}
.btn{display:inline-flex;align-items:center;justify-content:center;height:44px;padding:0 18px;border:1px dashed rgba(0,0,0,.34);border-radius:${T.radiusControl};background:rgba(0,0,0,.015);color:${T.ink};font:500 13px/1 ${T.label};letter-spacing:.06em;text-transform:uppercase;text-decoration:none;white-space:nowrap}
.btn:hover{border-color:${T.ink}}
.btn.dark{border:1px solid ${T.ink};background:${T.ink};color:#fff}
.btn.dark:hover{background:${T.ink2}}
.btn:focus-visible{outline:2px solid ${T.signal};outline-offset:3px}
.note{font-size:14px;color:${T.ash}}
@media (max-width:480px){h1{font-size:32px}.btn{width:100%}}
</style></head>
<body><main>
<p class="kicker"><span class="dot"></span>Call.md by VideoDB</p>
<h1>${ok ? 'You are signed in to Call.md' : 'Sign-in did not finish'}</h1>
<p>${escapeHtml(message)}</p>
${step}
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
    this.flow = null; // the browser sign-in under way: its page, and how to stop it
    this.refreshing = null;
  }

  config() {
    return authConfig(this.d.getSettings());
  }

  status() {
    const saved = this.d.load();
    if (!saved || !(saved.api_key || saved.access_token)) return { signedIn: false, pending: Boolean(this.pending) };
    // An access token that ran out with no way to refresh it is a signed-out account.
    if (!saved.api_key && saved.expires_at && Date.now() > saved.expires_at && !saved.refresh_token) return { signedIn: false, pending: Boolean(this.pending), expired: true };
    return { signedIn: true, method: saved.method === 'key' ? 'key' : 'oauth', email: saved.email || null, name: saved.name || null, billingUrl: this.billingUrl() };
  }

  /** Where to add credits for this account: an https page from the sign-in server, or null. */
  billingUrl() {
    const saved = this.d.load();
    const url = saved && saved.billing_url;
    return url && isWebUrl(url, { allowLoopbackHttp: false }) ? url : null;
  }

  async metadata(cfg, signal) {
    const urls = [`${cfg.issuer}/.well-known/oauth-authorization-server`, `${cfg.issuer}/.well-known/openid-configuration`];
    let mismatch = false;
    for (const url of urls) {
      try {
        const res = await this.d.fetch(url, { headers: { accept: 'application/json' }, signal: withDeadline(signal, cfg.requestTimeoutMs) });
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
          if (meta[field] !== undefined && !isWebUrl(meta[field])) {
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
    const meta = await this.metadata(cfg, signal);
    const clientId = await this.clientId(cfg, meta, signal);
    if (flow.cancelled) throw signInError('cancelled', MESSAGES.cancelled);
    const { verifier, challenge } = pkcePair();
    const state = b64url(crypto.randomBytes(16));
    const issuer = meta.issuer !== undefined ? trimSlash(meta.issuer) : cfg.issuer;

    const { server, port, waitForCode, stop } = await this.loopback(state, cfg.signInTimeoutMs, {
      issuer,
      requireIss: meta.authorization_response_iss_parameter_supported === true,
    });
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
        const tokens = await this.tokenRequest(meta.token_endpoint, {
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: verifier,
          resource: cfg.resource,
        }, signal);
        const identity = await this.store(cfg, clientId, tokens);
        // Signed in. The page can take the same browser on to VideoDB in Claude or ChatGPT (lib/assistants.js).
        const next = this.pageAfterSignIn();
        respond(true, SIGNED_IN_PAGE, next);
        if (next && next.links.length && typeof this.d.onSignInPage === 'function') {
          try {
            this.d.onSignInPage(next);
          } catch (error) {
            this.d.log('warn', 'could not note what the sign-in page offered', { error: String(error) });
          }
        }
        return identity;
      } catch (error) {
        respond(false, error.message);
        throw error;
      }
    } finally {
      server.close();
    }
  }

  /**
   * What the page at the end of sign-in offers: { links, auto } from the app
   * (deps.afterSignIn), or null. A mistake there never fails a sign-in.
   */
  pageAfterSignIn() {
    if (typeof this.d.afterSignIn !== 'function') return null;
    try {
      const next = this.d.afterSignIn();
      return next && Array.isArray(next.links) ? { links: next.links, auto: next.auto || null } : null;
    } catch (error) {
      this.d.log('warn', 'could not work out the next step after sign-in', { error: String(error) });
      return null;
    }
  }

  /** One-shot local server for the OAuth redirect. */
  loopback(expectedState, timeoutMs, { issuer = null, requireIss = false } = {}) {
    return loopbackServer({
      path: '/callback',
      timeoutMs,
      timeoutError: () => signInError('signin_timeout', MESSAGES.timeout),
      page: (ok, message, next = null) => callbackPage(ok, message, next),
      handle: ({ url, respond, settle }) => {
        if (!sameState(url.searchParams.get('state'), expectedState)) {
          respond(false, MESSAGES.outdated);
          return;
        }
        // RFC 9207: the answer names the server that sent it; a different one is a mix-up.
        const iss = url.searchParams.get('iss');
        if ((iss !== null || requireIss) && trimSlash(iss) !== issuer) {
          respond(false, MESSAGES.wrongServer);
          settle.rej(signInError('wrong_server', MESSAGES.wrongServer));
          return;
        }
        const error = url.searchParams.get('error');
        if (error) {
          const description = String(url.searchParams.get('error_description') || error).slice(0, 200);
          if (error === 'access_denied') {
            respond(false, MESSAGES.denied);
            settle.rej(signInError('denied', MESSAGES.denied));
          } else if (error === 'invalid_client' || error === 'unauthorized_client') {
            respond(false, MESSAGES.unfinished);
            settle.rej(signInError('invalid_client', MESSAGES.unfinished));
          } else {
            respond(false, description);
            settle.rej(signInError('server', `Sign-in did not finish: ${description}`));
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
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        // Fields with no value are left out (the console's flow names no resource).
        body: new URLSearchParams(Object.entries(form).filter(([, v]) => v !== null && v !== undefined && v !== '')).toString(),
        signal: withDeadline(signal, DEFAULTS.requestTimeoutMs),
      });
    } catch (error) {
      if (signal && signal.aborted) throw error;
      throw signInError('network', MESSAGES.network, { transient: true });
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const oauth = typeof body.error === 'string' ? body.error : null;
      this.d.log('warn', 'token request refused', { status: res.status, error: oauth });
      if (oauth === 'invalid_client') this.forgetClient('invalid_client');
      throw signInError(oauth === 'invalid_client' ? 'invalid_client' : 'refused', MESSAGES.unfinished, { status: res.status, oauthError: oauth, transient: res.status >= 500 });
    }
    return body;
  }

  /** Check the credential against the VideoDB API and keep it encrypted. */
  async store(cfg, clientId, tokens) {
    const credential = tokens.videodb_api_key || tokens.access_token;
    if (!credential) throw signInError('rejected', MESSAGES.rejected);
    const identity = await this.identity(cfg.apiBase, credential);
    if (!identity) throw signInError('rejected', MESSAGES.rejected);
    const now = Date.now();
    this.d.save({
      issuer: cfg.issuer,
      client_id: clientId,
      api_key: tokens.videodb_api_key || null,
      access_token: tokens.access_token || null,
      refresh_token: tokens.refresh_token || null,
      expires_at: tokens.expires_in ? now + Number(tokens.expires_in) * 1000 : null,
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
  async identity(apiBase, credential) {
    const res = await this.d.fetch(`${apiBase}/user`, {
      headers: { 'x-access-token': credential, accept: 'application/json', 'x-videodb-client': 'call-md' },
      signal: AbortSignal.timeout(DEFAULTS.requestTimeoutMs),
    });
    if (!res.ok) return null;
    const body = await res.json().catch(() => ({}));
    const data = body.data || body;
    return { email: data.email || null, name: data.name || data.user_name || null, user_id: data.user_id || null };
  }

  /**
   * A credential for the VideoDB SDK, refreshing an expired access token when
   * needed. Never returns a token past its expiry: when the refresh fails,
   * there is no credential (and a refresh the server refused signs out).
   * refresh: VideoDB just refused the current token (revoked, or the clocks
   * disagree), so get a new one even if it has not expired here.
   */
  async credential({ refresh = false } = {}) {
    const saved = this.d.load();
    if (!saved) return null;
    if (saved.api_key) return saved.api_key;
    if (!saved.access_token) return null;
    const expiresAt = Number(saved.expires_at) || 0;
    const due = refresh || (expiresAt && Date.now() > expiresAt - 60_000);
    if (!due) return saved.access_token;
    if (!saved.refresh_token) return !refresh && Date.now() < expiresAt ? saved.access_token : null;
    if (!this.refreshing) {
      this.refreshing = this.refresh(saved).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  async refresh(saved) {
    const expiresAt = Number(saved.expires_at) || 0;
    try {
      const cfg = this.config();
      const meta = await this.metadata(cfg);
      const tokens = await this.tokenRequest(meta.token_endpoint, {
        grant_type: 'refresh_token',
        refresh_token: saved.refresh_token,
        client_id: saved.client_id,
        resource: cfg.resource,
      });
      const next = {
        ...saved,
        access_token: tokens.access_token || saved.access_token,
        refresh_token: tokens.refresh_token || saved.refresh_token,
        api_key: tokens.videodb_api_key || saved.api_key,
        expires_at: tokens.expires_in ? Date.now() + Number(tokens.expires_in) * 1000 : null,
      };
      this.d.save(next);
      return next.api_key || next.access_token;
    } catch (error) {
      const refused = error && ((error.code === 'refused' && !error.transient) || error.code === 'invalid_client');
      if (refused) {
        // The server said no: the sign-in is over. Signed out, so every surface asks to sign in again.
        this.d.log('warn', 'token refresh refused, signed out', { status: error.status || null, error: error.oauthError || null });
        this.d.clear();
        return null;
      }
      this.d.log('warn', 'token refresh failed', { error: String(error) });
      return Date.now() < expiresAt ? saved.access_token : null;
    }
  }

  /**
   * A VideoDB API key handed over through the control server (for testing;
   * people sign in with VideoDB), checked against the API and stored
   * encrypted exactly like an OAuth credential. Never logged or echoed.
   */
  async useApiKey(apiKey) {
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
    if (!identity) throw signInError('bad_key', MESSAGES.badKey);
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

  // Clear locally before any network wait. VideoDB can revoke the connection
  // with the saved refresh token even if a concurrent rotation finishes first.
  async signOut() {
    const saved = this.d.load();
    this.d.clear();
    if (!saved?.refresh_token) return true; // API keys and older access-only sign-ins
    try {
      const issuer = this.config().issuer;
      if (!saved.client_id || saved.issuer !== issuer || !isWebUrl(issuer)) return false;
      const response = await this.d.fetch(issuer + '/oauth/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: saved.refresh_token, client_id: saved.client_id }).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(DEFAULTS.requestTimeoutMs),
      });
      return response.ok;
    } catch {
      // A network failure must never restore the saved sign-in or log the request.
      return false;
    }
  }
}

module.exports = { Auth, authConfig, pkcePair, isWebUrl, looksLikeApiKey, callbackPage, DEFAULTS, MESSAGES, SIGNED_IN_PAGE, AUTO_AFTER_SEC };
