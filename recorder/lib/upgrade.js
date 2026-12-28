'use strict';

/**
 * The strip above a summary the Free plan's smaller model wrote (ui/call-summary.js): whether it may show, and its events.
 * It shows only while the account is known to be free. The plan read last is kept in settings with the sign-in it belongs to,
 * so the strip is there when the page opens; a read that says paid, or fails, takes it away.
 */
const crypto = require('crypto');

const HIDE_MS = 30 * 24 * 60 * 60_000; // ✕ hides it on every call for this long
const PLAN_MS = 60_000;
const COUNTED_MAX = 500;
const DEFAULT = Object.freeze({ hidden_until: 0, plan: null, counted: { basic: [], prompt: [] } });
/** Calls already counted, never by name: a call's ID has its title in it. */
const mark = (id) => crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 12);

/**
 * settings: () => { upgrade_prompt, share_usage }. save: (upgrade_prompt) keeps it. user: () => the signed-in user's ID, ''
 * when signed in without one, or null. readPlan: () => { limited } from VideoDB. track: (event, properties).
 */
function createUpgrade({ settings, save, user, readPlan, track, now = Date.now }) {
  let who = null; // whose plan `live` is
  let live = null; // 'free', 'paid' or 'unknown'; null until read in this run
  let tried = 0;
  let reading = false;
  let watching = false; // a free summary was opened: before that the plan is not asked for

  const saved = () => {
    const s = settings().upgrade_prompt;
    const list = (key) => (Array.isArray(s?.counted?.[key]) ? s.counted[key].filter((x) => typeof x === 'string') : []);
    return { hidden_until: Number(s?.hidden_until) || 0, plan: s?.plan && typeof s.plan === 'object' ? s.plan : null, counted: { basic: list('basic'), prompt: list('prompt') } };
  };
  const hidden = () => {
    const left = saved().hidden_until - now();
    return left > 0 && left <= HIDE_MS; // a date further away was saved by a wrong clock
  };
  const isUser = () => {
    const u = user();
    if (u !== who) { who = u; live = null; tried = 0; }
    return u !== null && u !== undefined;
  };

  function read(onRead) {
    if (reading || live === 'paid' || now() - tried < PLAN_MS) return;
    reading = true;
    tried = now();
    const asked = who;
    Promise.resolve()
      .then(readPlan)
      .catch(() => null)
      .then((plan) => {
        reading = false;
        if (user() !== asked) return;
        const before = live;
        live = typeof plan?.limited === 'boolean' ? (plan.limited ? 'free' : 'paid') : 'unknown';
        const s = saved();
        const free = live === 'free';
        if (asked && live !== 'unknown' && (s.plan?.user !== asked || s.plan.free !== free)) save({ ...s, plan: { user: asked, free } });
        if (live !== before && onRead) onRead();
      });
  }

  return {
    /** Whether the strip may show now. onRead: called when a plan read in the background changed the answer. */
    state(onRead) {
      if (!isUser() || hidden()) return false;
      if (watching) read(onRead);
      if (live) return live === 'free';
      const { plan } = saved();
      return Boolean(who) && plan?.user === who && plan.free === true;
    },
    /** A summary is on the page (its summary.json), with the strip or without. Each event once per call. True when the plan is now wanted. */
    shown(id, summary, prompt = false) {
      if (summary?.status !== 'ready' || summary.model !== 'basic') return false;
      const free = summary.plan === 'free';
      if (settings().share_usage !== false) {
        const s = saved(), key = mark(id);
        const first = (kind) => !s.counted[kind].includes(key) && Boolean((s.counted[kind] = [...s.counted[kind], key].slice(-COUNTED_MAX)));
        const basic = first('basic'), strip = prompt && free && first('prompt');
        if (basic) track('callmd_summary_basic_shown');
        if (strip) track('callmd_upgrade_prompt_shown', { place: 'summary' });
        if (basic || strip) save(s);
      }
      const wanted = free && !watching;
      if (free) watching = true;
      return wanted;
    },
    hide() { save({ ...saved(), hidden_until: now() + HIDE_MS }); },
    /** place: 'summary' (the strip), or 'recordings' (the card, its notification, the bar and the menus once those are used up). */
    clicked(place) { tried = 0; track('callmd_upgrade_clicked', { place }); },
  };
}

module.exports = { createUpgrade, DEFAULT, HIDE_MS, PLAN_MS };
