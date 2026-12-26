const { test } = require('node:test');
const assert = require('node:assert/strict');
const { subscriptionPeriodEnd } = require('../scripts/subscriptionPeriod');
test('uses legacy subscription period where present', () => {
  assert.equal(subscriptionPeriodEnd({ current_period_end: 200 }), 200);
});
test('uses earliest item period for flexible mixed intervals', () => {
  assert.equal(subscriptionPeriodEnd({items:{data:[{current_period_end:300},{current_period_end:200}]}}), 200);
});
test('does not infer a period from incomplete item data', () => {
  assert.equal(subscriptionPeriodEnd({items:{has_more:true,data:[{current_period_end:200}]}}), null);
  assert.equal(subscriptionPeriodEnd({items:{data:[{current_period_end:200},{}]}}), null);
  assert.equal(subscriptionPeriodEnd({items:{data:[]}}), null);
});
