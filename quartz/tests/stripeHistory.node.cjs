const test = require('node:test');
const assert = require('node:assert/strict');
const { createStripeHistory } = require('../scripts/stripeHistory.js');

// A fake Stripe: customers newest-first like the real list, pages of `pageSize`.
function fakeStripe({ customers, subsByCustomer, pageSize = 100 }) {
  const calls = { customerLists: [], subLists: [] };
  const page = (all, after) => {
    const start = after ? all.findIndex((x) => x.id === after) + 1 : 0;
    const data = all.slice(start, start + pageSize);
    return { data, has_more: start + pageSize < all.length };
  };
  return { calls, customers: {
    list: async (args) => { calls.customerLists.push(args); return page(customers.filter((c) => c.email === args.email), args.starting_after); },
    retrieve: async (id) => { const c = customers.find((x) => x.id === id); if (!c) throw new Error('No such customer'); return c; },
  }, subscriptions: {
    list: async (args) => { calls.subLists.push(args); return page(subsByCustomer[args.customer] || [], args.starting_after); },
  } };
}
const sub = (id, status, created, extra = {}) => ({ id, status, created, current_period_start: created, current_period_end: created + 100,
  items: { data: [{ price: { id: 'price_' + id, product: 'prod_basic', unit_amount: 500, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } }, quantity: 1 }] }, ...extra });

test('every customer sharing the email is returned with all of its subscriptions, oldest first', async () => {
  const customers = [5, 4, 3, 2, 1].map((n) => ({ id: 'cus_' + n, email: 'a@x.test', created: n * 1000 }));
  const subsByCustomer = {
    cus_1: [sub('sub_1', 'canceled', 1100, { canceled_at: 1900, ended_at: 1900 })],
    cus_2: [sub('sub_2', 'canceled', 2100)], cus_3: [sub('sub_3', 'canceled', 3100)],
    cus_4: [sub('sub_4a', 'canceled', 4100), sub('sub_4b', 'past_due', 4200)],
    cus_5: [sub('sub_5', 'active', 5100)],
  };
  const stripe = fakeStripe({ customers, subsByCustomer });
  const out = await createStripeHistory(stripe).collect({ email: 'a@x.test' });
  assert.deepEqual(out.customers.map((c) => c.customerId), ['cus_1', 'cus_2', 'cus_3', 'cus_4', 'cus_5']);
  assert.equal(out.customers.flatMap((c) => c.subscriptions).length, 6);
  assert.ok(out.customers.every((c) => c.subscriptions.every((s) => s.customerId === c.customerId)));
  assert.equal(out.customers[0].subscriptions[0].status, 'canceled');
  assert.equal(out.customers[0].subscriptions[0].items[0].unitAmount, 500);
  assert.ok(stripe.calls.subLists.every((a) => a.status === 'all'), 'cancelled subscriptions are requested');
  assert.ok(stripe.calls.customerLists.every((a) => a.limit === 100), 'not limited to the first customer');
  assert.equal(out.truncated, false);
});

test('a customer id cached on the account is included even when its email differs, without duplicating', async () => {
  const customers = [
    { id: 'cus_new', email: 'a@x.test', created: 2000 },
    { id: 'cus_old', email: 'old@x.test', created: 1000 },
  ];
  const stripe = fakeStripe({ customers, subsByCustomer: { cus_new: [sub('s1', 'active', 2100)], cus_old: [sub('s0', 'canceled', 1100)] } });
  const out = await createStripeHistory(stripe).collect({ email: 'a@x.test', customerIds: ['cus_old', 'cus_new', 'cus_missing'] });
  assert.deepEqual(out.customers.map((c) => c.customerId), ['cus_old', 'cus_new']);
  assert.equal(out.notes.length, 1);
  assert.match(out.notes[0], /cus_missing/);
});

test('customers and subscriptions are paged until Stripe has no more', async () => {
  const customers = Array.from({ length: 5 }, (_, i) => ({ id: 'cus_' + i, email: 'a@x.test', created: i }));
  const manySubs = Array.from({ length: 5 }, (_, i) => sub('sub_' + i, 'canceled', i));
  const stripe = fakeStripe({ customers, subsByCustomer: { cus_0: manySubs }, pageSize: 2 });
  const out = await createStripeHistory(stripe).collect({ email: 'a@x.test' });
  assert.equal(out.customers.length, 5);
  assert.equal(out.customers.find((c) => c.customerId === 'cus_0').subscriptions.length, 5);
  assert.equal(out.truncated, false);
});

test('no customer for the email gives an empty history, not an error', async () => {
  const out = await createStripeHistory(fakeStripe({ customers: [], subsByCustomer: {} })).collect({ email: 'none@x.test' });
  assert.deepEqual(out.customers, []);
});
