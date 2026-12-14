'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const credits = require('../lib/credits');

test('the balance is read the way the SDK hands it over (creditBalance), and the way the API sends it (credit_balance)', () => {
  // videodb's SDK converts every response to camelCase, so checkUsage() returns creditBalance.
  assert.equal(credits.fromUsage({ creditBalance: 0 }).status, 'insufficient_credit');
  assert.equal(credits.fromUsage({ creditBalance: -1.5 }).balance, -1.5);
  assert.equal(credits.fromUsage({ creditBalance: 3.2 }), null);
  assert.equal(credits.fromUsage({ credit_balance: 0 }).status, 'insufficient_credit');
  assert.equal(credits.fromUsage({ credit_balance: '12' }), null);
});

test('a usage answer without a balance never blocks a recording (INST-99)', () => {
  // One combined balance includes free credits; there is no separate free-credit field to add.
  assert.equal(credits.fromUsage({}), null);
  assert.equal(credits.fromUsage(null), null);
  assert.equal(credits.fromUsage({ creditBalance: null }), null);
  assert.equal(credits.fromUsage({ credit_balance: '' }), null);
  assert.ok(Number.isNaN(credits.balanceOf({ total: 4 })));
});

test('the app window foot: the balance as money in the account currency, US dollars when none is named', () => {
  assert.equal(credits.currencyOf({ creditBalance: 3 }), 'USD');
  assert.equal(credits.currencyOf({ currency: 'eur' }), 'EUR');
  assert.equal(credits.currencyOf({ creditCurrency: 'INR' }), 'INR');
  assert.equal(credits.currencyOf({ currency: 'dollars' }), 'USD', 'not an ISO code');
  assert.equal(credits.currencyOf(null), 'USD');
  assert.deepEqual(credits.creditFoot({ balance: 12.4, currency: 'USD' }, 'en-US'), { amount: '$12.40', low: false });
  assert.deepEqual(credits.creditFoot({ balance: 1234.5, currency: 'USD' }, 'en-US'), { amount: '$1,234.50', low: false });
  assert.deepEqual(credits.creditFoot({ balance: 12.4, currency: 'EUR' }, 'en-US'), { amount: '€12.40', low: false });
  assert.deepEqual(credits.creditFoot({ balance: 12.4 }, 'en-US'), { amount: '$12.40', low: false }, 'no currency: US dollars');
  assert.equal(credits.creditFoot({ balance: -0.001, currency: 'USD' }, 'en-US').amount, '$0.00', 'no minus sign on nothing');
  assert.equal(credits.creditFoot({ balance: -2.5, currency: 'USD' }, 'en-US').amount, '-$2.50');
});

test('the app window foot: low under one unit of the currency, and nothing when the balance is unknown', () => {
  assert.equal(credits.LOW_BALANCE, 1);
  assert.equal(credits.creditFoot({ balance: 1, currency: 'USD' }, 'en-US').low, false);
  assert.equal(credits.creditFoot({ balance: 0.99, currency: 'USD' }, 'en-US').low, true);
  assert.equal(credits.creditFoot({ balance: 0, currency: 'USD' }, 'en-US').low, true);
  assert.equal(credits.creditFoot({ balance: -3, currency: 'USD' }, 'en-US').low, true);
  assert.equal(credits.creditFoot(null), null);
  assert.equal(credits.creditFoot({ balance: NaN, currency: 'USD' }), null);
  assert.equal(credits.creditFoot({ balance: '12', currency: 'USD' }), null);
  assert.equal(credits.creditFoot({ balance: 5, currency: 'XQZ1' }), null, 'a currency Intl refuses');
});
