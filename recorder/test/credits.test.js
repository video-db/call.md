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
