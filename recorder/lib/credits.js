'use strict';

/**
 * Out-of-credit handling, matching the VideoDB MCP server: running out of
 * credit is an account state the user fixes in the console, not a failure.
 * Every surface (widget, notification, CLI, skills) shows the same "Add
 * credits" link, says no subscription is needed, and waits for the user.
 */

const CONSOLE_URL = require('./release').SERVERS.console; // the test console in a team test build
const BILLING_URL = CONSOLE_URL ? `${CONSOLE_URL}/?page=billing` : null;
const CREDIT_PATTERN = /insufficient (?:credit|balance)|add credits|out of credits|not enough credits/i;
const MODEL_PATTERN = /invalid model tier|model '[^']*' is not supported/i;

/** The API's own message, unwrapped from the SDK's error shapes. */
function apiDetail(error) {
  if (!error) return '';
  const cause = error.cause;
  if (typeof cause === 'string' && cause && cause !== 'Unknown cause') return cause;
  if (cause instanceof Error && cause.message) return cause.message;
  if (cause && typeof cause.cause === 'string' && cause.cause !== 'Unknown cause') return cause.cause;
  const body = error.response && error.response.data;
  if (body && typeof body.message === 'string') return body.message;
  if (body && typeof body.error === 'string') return body.error;
  return error instanceof Error ? error.message : String(error);
}

function httpStatus(error) {
  return error && error.response && Number(error.response.status);
}

/** The API's own answer, wherever the SDK put it: { code, ...its fields }. A refusal that arrives while waiting has no HTTP status. */
function answerOf(error) {
  const body = [error?.data, error?.response?.data].find((d) => d && typeof d === 'object' && !Array.isArray(d)) || {};
  const code = error?.code ?? body.error_code;
  return { body, code: typeof code === 'string' ? code : null };
}

/**
 * VideoDB refused the model itself, so asking the same model again won't help: { free, minTopup }, or null.
 * free: the account is on the Free plan, which has only the smaller models. minTopup: the smallest top-up, in dollars, when named.
 */
function asModelRefusal(error) {
  const { code, body } = answerOf(error);
  if (code === 'feature_requires_pro' && (body.data?.feature ?? 'model') === 'model') {
    const minTopup = Number(body.min_topup);
    return { free: true, minTopup: minTopup > 0 && Number.isFinite(minTopup) ? minTopup : null };
  }
  return MODEL_PATTERN.test(apiDetail(error)) ? { free: false, minTopup: null } : null;
}

/** VideoDB's two sentences for a text its model didn't write. They come without a code or a status, and nothing is charged. */
const UNWRITTEN = new Map([['Failed to generate text response', 'empty answer'], ['Failed to generate text.', 'broke off']]);

/**
 * Why VideoDB wrote no text: { cause, again }. cause is for the log and never holds VideoDB's sentence: its code when it
 * gave one, else a word from a fixed list. again: the same request may well work a moment later.
 */
function textFailure(error) {
  const { code, body } = answerOf(error);
  if (code) return { cause: /^[a-z0-9_]{1,40}$/.test(code) ? code : 'other', again: code === 'operation_failed' };
  if (/TimeoutError$/.test(error?.constructor?.name)) return { cause: 'timeout', again: false };
  if (/^(?:VideoDB Error: )?Request failed: /.test(error?.message)) return { cause: 'offline', again: false };
  const unwritten = body.success === false && !(error.status ?? httpStatus(error)) && UNWRITTEN.get(body.message);
  return unwritten ? { cause: unwritten, again: true } : { cause: 'other', again: false };
}

const LIMIT_PATTERN = /free plan (?:includes|allows) (\d+) (recordings)\b/i;

/**
 * The Free plan has no more of something, or doesn't have it, whatever the credit balance: { action, limit }, or null.
 * action: VideoDB's name for it ('capture_session' is a recording), null for a paid-only feature. limit: how many the plan
 * includes, null when VideoDB didn't say. The capture program passes the refusal on as words only.
 */
function asPlanLimit(error) {
  const { code, body } = answerOf(error);
  const said = LIMIT_PATTERN.exec(apiDetail(error));
  if (code === 'usage_limit_reached' || (!code && said)) {
    const limit = Number(body.data?.limit ?? said?.[1]);
    return { action: body.data?.action ?? (said ? 'capture_session' : null), limit: Number.isInteger(limit) && limit > 0 ? limit : null };
  }
  return code === 'feature_requires_pro' && !asModelRefusal(error) ? { action: null, limit: null } : null;
}

/** VideoDB's name for the feature a free account may not use, for the log. Or null. */
function paidFeature(error) {
  const feature = answerOf(error).body.data?.feature;
  return typeof feature === 'string' && /^\w{1,40}$/.test(feature) ? feature : null;
}

/** The Free plan's limit in one or two sentences, the number always VideoDB's own. */
function planLimitText({ action, limit } = {}) {
  const [what, more] = { capture_session: ['recording', 'record more'], clip_edit: ['clip edit', 'make more'] }[action] || [];
  if (!what) return 'This needs a paid account. Upgrade to use it.';
  return `${limit ? `Free accounts include ${limit} ${what}${limit === 1 ? '' : 's'}.` : `Free ${what}s used.`} Upgrade to ${more}.`;
}

function planLimited(plan, billingUrl = BILLING_URL) {
  return {
    status: 'free_limit_reached',
    message: `${planLimitText(plan)} Nothing was charged and the request did not run.`,
    action_required: 'upgrade',
    console_url: billingUrl,
    plan,
    instructions:
      'Tell the user what message says. Show console_url as an "Upgrade" link and say no subscription is required: adding credit upgrades the account. Do not say they are out of credits. Wait until they confirm before retrying.',
  };
}

/** The statuses that wait for the person to add credit: the credit is used up, or the Free plan's share is. */
const BLOCKED = new Set(['insufficient_credit', 'free_limit_reached']);
const isBlocked = (result) => BLOCKED.has(result?.status);

/**
 * What only adding credit solves, or null if the error is something else: no credit left (insufficient_credit), or the
 * Free plan's limit (free_limit_reached, with its plan), which VideoDB words with "Add credits" too.
 */
function asInsufficientCredit(error, billingUrl = BILLING_URL) {
  if (asModelRefusal(error)) return null; // its message says "once you add credits", whatever the balance
  const plan = asPlanLimit(error);
  if (plan) return planLimited(plan, billingUrl);
  const detail = apiDetail(error).trim();
  if (!CREDIT_PATTERN.test(detail) && httpStatus(error) !== 402) return null;
  return insufficientCredit(detail, billingUrl);
}

function insufficientCredit(detail, billingUrl = BILLING_URL) {
  return {
    status: 'insufficient_credit',
    message: `${detail || 'VideoDB reported insufficient credit for this account.'} Nothing was charged and the request did not run.`,
    action_required: 'add_credits',
    console_url: billingUrl,
    instructions:
      'Tell the user there are not enough VideoDB credits to continue. Show console_url as an "Add credits" link and say no subscription is required. Do not mention plans, upgrades or promotions. Wait until they confirm they have added credits before retrying.',
  };
}

/** The credit balance from GET /billing/usage. The SDK renames credit_balance to creditBalance; both are read. */
function balanceOf(usage) {
  if (!usage || typeof usage !== 'object') return NaN;
  const raw = usage.credit_balance ?? usage.creditBalance;
  return raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
}

/** The account's currency, when GET /billing/usage names one (an ISO code); otherwise US dollars, which VideoDB credit is in. */
function currencyOf(usage) {
  const raw = usage && typeof usage === 'object' ? usage.currency ?? usage.credit_currency ?? usage.creditCurrency : null;
  return typeof raw === 'string' && /^[A-Za-z]{3}$/.test(raw.trim()) ? raw.trim().toUpperCase() : 'USD';
}

/** Under this much (in the account's currency) the app window's foot shows the balance in amber and Add credit as a button. */
const LOW_BALANCE = 1;

/**
 * The app window's foot: { amount: '$12.40', low } for "$12.40 credit · Add credit", or null when the balance is
 * not known (nothing is shown then). Two decimals, and no minus sign on an amount that rounds to zero.
 */
function creditFoot(credit, locale) {
  if (!credit || typeof credit.balance !== 'number' || !Number.isFinite(credit.balance)) return null;
  try {
    const amount = new Intl.NumberFormat(locale, { style: 'currency', currency: credit.currency || 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'negative' }).format(credit.balance);
    return { amount, low: credit.balance < LOW_BALANCE };
  } catch {
    return null; // a currency code Intl does not know
  }
}

/** Pre-flight from GET /billing/usage: blocked when the balance is zero or below. */
function fromUsage(usage, billingUrl = BILLING_URL) {
  const balance = balanceOf(usage);
  if (!Number.isFinite(balance)) return null;
  if (balance > 0) return null;
  return { ...insufficientCredit('Your VideoDB credit balance is used up.', billingUrl), balance };
}

module.exports = { CONSOLE_URL, BILLING_URL, apiDetail, httpStatus, asModelRefusal, textFailure, asPlanLimit, paidFeature, planLimitText, planLimited, isBlocked, asInsufficientCredit, insufficientCredit, balanceOf, fromUsage, currencyOf, LOW_BALANCE, creditFoot };
