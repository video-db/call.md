'use strict';

/**
 * The connect card: how Call.md asks someone to connect VideoDB in Claude or ChatGPT, on the floating controls and in
 * the Call.md window. One model, kept by main.js, and one view of it, drawn by either surface:
 *
 *   Ask about this call in Claude ⓘ
 *   1  Open Claude's connector page                [Open]
 *   2  Connect VideoDB as you@company.com
 *   3  Come back here                              [I've done it]
 *                                                  Not now
 * The ⓘ holds what needs explaining: the same Claude account as the Claude app, and the plan small print.
 *
 * It shows from every Ask while that assistant isn't set up, from Connect, and from the Saved card's Ask. Call.md can't
 * connect VideoDB for the person: only they can, in their Claude or ChatGPT account, so "I've done it" is what sets it
 * up, and Try it then asks the call's question, so they see it work. Not now closes it and changes nothing.
 *
 * Offer both unless the person asked for one or already chose a default.
 *
 * Up to two offers without being asked (assistants.asked): setup, the first Saved card or a later tip.
 * Never during a call.
 */

const NAMES = Object.freeze({ claude: 'Claude', chatgpt: 'ChatGPT' });
const DAY_MS = 24 * 60 * 60 * 1000;
const OFFERS = 2; // offered at most twice unasked
const TIP_AFTER_MS = 3 * DAY_MS; // the tip comes at least this long after the first offer

const known = (id) => id === 'claude' || id === 'chatgpt';

/**
 * Which assistant a card opens on, or null for the choice.
 *   asked: the assistant the person asked for (a menu row, the Saved card's Ask), or null
 *   saved: settings.assistants
 */
function cardAssistant({ asked = null, saved = {} } = {}) {
  if (known(asked)) return asked;
  if (saved && known(saved.default)) return saved.default;
  return null;
}

/** The small print for each assistant: what its plans allow, said once, up front. */
function planNote(id) {
  if (id === 'chatgpt') return 'Needs a ChatGPT plan that allows apps. On Team or Enterprise your admin may need to add VideoDB.';
  return "Free plans hold a limited number of connectors. On Team or Enterprise your admin may need to add VideoDB.";
}

/**
 * What the card shows now.
 *   card: { id, opened, done, topic } (main.js): id null for the choice; opened once Open was clicked; done once I've
 *         done it; topic 'call' (this call) or 'calls'
 *   email: the VideoDB account Call.md is signed in with, or null
 *   nudge: { url } to say "Claude works best in its app. Get Claude", or null
 * Returns { step: 'choice' | 'steps' | 'done', title, … } with every word the surfaces draw; null without a card.
 */
function cardView({ card = null, email = null, nudge = null } = {}) {
  if (!card) return null;
  const what = card.topic === 'calls' ? 'your calls' : 'this call';
  if (!known(card.id)) {
    return {
      step: 'choice',
      title: `Ask about ${what} in Claude or ChatGPT`,
      choices: [
        { id: 'claude', label: 'Claude · recommended' },
        { id: 'chatgpt', label: 'ChatGPT' },
      ],
      notNow: 'Not now',
    };
  }
  const name = NAMES[card.id];
  if (card.done) {
    return { step: 'done', id: card.id, title: `${name} is set up`, tryIt: 'Try it' };
  }
  const account = typeof email === 'string' && email.trim() ? email.trim() : null;
  return {
    step: 'steps',
    id: card.id,
    title: `Ask about ${what} in ${name}`,
    steps: [
      { n: 1, title: `Open ${name}'s connector page`, action: { id: 'open', label: 'Open' }, done: Boolean(card.opened) },
      { n: 2, title: account ? `Connect VideoDB as ${account}` : 'Connect VideoDB with your VideoDB account' },
      { n: 3, title: 'Come back here', action: { id: 'done', label: "I've done it" } },
    ],
    info: `Opens in your browser. Use the same ${name} account as your app.\n${planNote(card.id)}`,
    notNow: 'Not now',
    nudge: card.id === 'claude' && nudge && nudge.url ? { text: 'Claude works best in its app.', label: 'Get Claude', url: nudge.url } : null,
  };
}

/**
 * assistants.asked, cleaned: { count, last } (last in ms, 0 never). Before 2.0.10 it was settings.connect
 * ({ asked, opened, signin, recording }) and assistants.offered (setup's step): either counts as offered, and a page
 * opened counts as both offers used.
 */
function cleanAsked(asked, { connect = null, offered = false } = {}) {
  const a = asked && typeof asked === 'object' && !Array.isArray(asked) ? asked : null;
  if (a) {
    const count = Number.isFinite(a.count) ? Math.max(0, Math.min(OFFERS, Math.floor(a.count))) : 0;
    return { count, last: Number.isFinite(a.last) && a.last > 0 ? a.last : 0 };
  }
  const c = connect && typeof connect === 'object' ? connect : {};
  const before = (Number(c.asked) > 0 ? Math.floor(Number(c.asked)) : 0) + (offered === true ? 1 : 0);
  return { count: c.opened === true ? OFFERS : Math.min(OFFERS, before), last: 0 };
}

/** One more unasked offer made now: { count, last }. */
function offered(asked, now = Date.now()) {
  const a = cleanAsked(asked);
  return { count: Math.min(OFFERS, a.count + 1), last: now };
}

/**
 * The Saved card's Ask (the assistant's name beside Open, or just Ask before one is picked): until that assistant is set
 * up, on every Saved card. Returns { id, label, offer } or null: offer, whether showing it uses an unasked offer.
 *   setUp: the picked assistant is set up (false before one is picked)
 */
function savedCardAsk({ signedIn = false, saved = {}, setUp = false } = {}) {
  const id = cardAssistant({ saved });
  if (!signedIn || (id && setUp)) return null;
  const { count } = cleanAsked(saved && saved.asked);
  return { id, label: id ? `Ask ${NAMES[id]}` : 'Ask', offer: count === 0 || (count === 1 && saved.setup_offered === true) };
}

/** Whether the connect tip may come now: the second and last unasked offer, a few days after the first. */
function connectTipDue({ setUp = false, asked = null, now = Date.now() } = {}) {
  if (setUp) return false;
  const a = cleanAsked(asked);
  return a.count === 1 && a.last > 0 && now - a.last >= TIP_AFTER_MS;
}

module.exports = { NAMES, OFFERS, TIP_AFTER_MS, cardAssistant, cardView, planNote, cleanAsked, offered, savedCardAsk, connectTipDue };
