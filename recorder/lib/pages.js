'use strict';

/**
 * Shared call pages: a call's page published as a public VideoDB page that
 * anyone with the link opens at <console>/artifact/<id>. The page is HTML
 * only; it makes no calls to VideoDB, and the recording plays from its
 * stream link.
 *
 * Sharing a call again updates the same page, so its link stays the same.
 * A page deleted on VideoDB's side is published again under a new link.
 */

const MAX_TITLE = 200;

class PageError extends Error {
  constructor(message, { status = 0, code = 'failed' } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Publishes html, or updates the page id when there is one. Returns { id, url, updated }.
 *   fetch       HTTP client
 *   base        where pages are published (servers.pages)
 *   console     where they open (servers.console)
 *   credential  the signed-in VideoDB credential
 */
async function publishPage({ fetch, base, console: consoleBase, credential, title, html, id = null }) {
  const headers = { 'content-type': 'application/json', accept: 'application/json', 'x-access-token': credential, 'x-videodb-client': 'call-md' };
  const name = String(title || 'Call').slice(0, MAX_TITLE);
  if (id) {
    const res = await fetch(`${base}/artifact/${encodeURIComponent(id)}`, { method: 'PATCH', headers, body: JSON.stringify({ name, content: html }) });
    if (res.ok) return { id, url: `${consoleBase}/artifact/${id}`, updated: true };
    if (res.status !== 404) throw await refusal(res);
    // Gone on VideoDB's side: publish it again.
  }
  const res = await fetch(`${base}/artifact`, { method: 'POST', headers, body: JSON.stringify({ type: 'public', name, content: html }) });
  if (!res.ok) throw await refusal(res);
  const body = await res.json();
  if (!body || typeof body.id !== 'string') throw new PageError('VideoDB did not return the page.');
  return { id: body.id, url: `${consoleBase}/artifact/${body.id}`, updated: false };
}

/** Unpublishes a page. True when it was there. */
async function unpublishPage({ fetch, base, credential, id }) {
  const res = await fetch(`${base}/artifact/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { 'x-access-token': credential, 'x-videodb-client': 'call-md' } });
  if (res.status === 404) return false;
  if (!res.ok) throw await refusal(res);
  return true;
}

async function refusal(res) {
  if (res.status === 401) return new PageError('Sign in again to share pages.', { status: 401, code: 'signed_out' });
  if (res.status === 429) return new PageError('Too many pages shared in the last hour. Try again later.', { status: 429, code: 'rate_limited' });
  if (res.status === 400) {
    const body = await res.json().catch(() => null);
    const reasons = body && Array.isArray(body.reasons) ? body.reasons.join('; ') : '';
    return new PageError(`VideoDB did not take the page${reasons ? `: ${reasons}` : ''}.`, { status: 400, code: 'invalid' });
  }
  return new PageError(`VideoDB could not share the page (${res.status}).`, { status: res.status });
}

module.exports = { publishPage, unpublishPage, PageError };
