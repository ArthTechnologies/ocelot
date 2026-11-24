const { test } = require('node:test');
const assert = require('node:assert/strict');
const { collect } = require('../scripts/stripeSubscriptions');

function fixture() {
  return {
    customers: { list: async ({starting_after}) => starting_after
      ? {data:[{id:'c2'}],has_more:false}
      : {data:[{id:'c1'}],has_more:true} },
    subscriptions: { list: async ({customer,starting_after}) => customer === 'c1'
      ? {data:[{id:'s1',status:'canceled'}],has_more:false}
      : starting_after ? {data:[{id:'s3',status:'active'}],has_more:false}
        : {data:[{id:'s2',status:'incomplete'}],has_more:true} },
  };
}
test('collects all customer and subscription pages and deduplicates customer IDs', async () => {
  const result = await collect(fixture(), ['A@example.com','a@example.com'], ['c2']);
  assert.deepEqual(new Set(result.customerIds), new Set(['c1','c2']));
  assert.deepEqual(new Set(result.subscriptions.map(s => s.id)), new Set(['s1','s2','s3']));
});
test('a failed customer or subscription page is not a complete answer', async () => {
  for (const resource of ['customers','subscriptions']) {
    const stripe = fixture(); stripe[resource].list = async () => { throw Error('unavailable'); };
    await assert.rejects(collect(stripe, ['a@example.com']), /unavailable/);
  }
});
test('malformed paging fails instead of silently missing entitlements', async () => {
  const stripe = fixture(); stripe.customers.list = async () => ({data:[],has_more:true});
  await assert.rejects(collect(stripe, ['a@example.com']), /Incomplete/);
});

test('missing billing identity is rejected', async () => {
 await assert.rejects(collect(fixture(), [undefined]), /identity/);
});
