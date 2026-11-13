const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture(status = 'active', customerEmail = 'owner@example.com') {
  const subscription = {
    id: 'sub_owned', customer: 'cus_owner', status,
    cancel_at_period_end: false, canceled_at: null, ended_at: null,
    current_period_end: 1800000000,
    items: { data: [{ plan: { amount: 599, interval: 'month', currency: 'usd' } }] },
  };
  const updates = [];
  const stripe = {
    customers: {
      retrieve: async () => ({ email: customerEmail }),
      list: (_, callback) => callback(null, { data: [{ id: 'cus_owner' }] }),
    },
    subscriptions: {
      retrieve: async () => subscription,
      list: (_, callback) => callback(null, { data: [subscription] }),
      cancel: () => assert.fail('Must never cancel immediately'),
      update: async (id, params) => {
        updates.push({ id, ...params });
        Object.assign(subscription, params, { canceled_at: 1790000000 });
        return subscription;
      },
    },
  };
  const routes = {};
  const router = {
    get: (url, handler) => { routes[`GET ${url}`] = handler; },
    post: (url, handler) => { routes[`POST ${url}`] = handler; },
  };
  const mocks = {
    express: { Router: () => router }, fs: {}, stripe: () => stripe,
    '../scripts/utils.js': {
      getConfig: () => ({ mode: 'provider' }),
      readJSON: () => ({ email: 'owner@example.com', token: 'valid', servers: [] }),
    },
    '../scripts/mc.js': { getServersOnThreads: () => [] },
    '../scripts/files.js': {}, '../scripts/security/rce.js': {},
    '../scripts/freeSlots.js': {},
    '../scripts/serverCreationSurvey.js': require('../scripts/serverCreationSurvey.js'),
    '../scripts/commands.js': {
      getPerCoreUsage: () => [], getMemoryUsage: () => 0,
      getCpuUsage: () => 0, getCpuName: () => 'test',
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../routes/info.js'), 'utf8'), {
    require: (name) => {
      assert.ok(name in mocks, `Unexpected dependency: ${name}`);
      return mocks[name];
    },
    module: { exports: {} }, console, setInterval: () => {},
  });
  async function request(route = 'POST /billing/cancel', body = { subscriptionId: subscription.id }, token = 'valid') {
    const response = { status(code) { this.code = code; return this; }, json(data) { this.data = data; } };
    await routes[route]({ headers: { username: 'owner@example.com', token }, body }, response);
    return response;
  }
  return { subscription, stripe, updates, request };
}

for (const status of ['active', 'trialing', 'past_due']) {
  test(`cancellation without a reason schedules period end and preserves ${status} status`, async () => {
    const f = fixture(status);
    const response = await f.request();
    assert.equal(response.code, 200);
    assert.equal(response.data.status, status);
    assert.equal(response.data.cancel_at_period_end, true);
    assert.equal(response.data.current_period_end, 1800000000);
    assert.deepEqual(f.updates, [{ id: 'sub_owned', cancel_at_period_end: true }]);
    const billing = await f.request('GET /billing');
    const listed = billing.data.subscriptions[0];
    assert.equal(listed.cancel_at_period_end, true);
    assert.equal(listed.current_period_end, 1800000000);
    assert.equal(listed.canceled_at, 1790000000);
    assert.equal(listed.ended_at, null);
    assert.equal((await f.request()).code, 200, 'Repeated cancellation remains safe');
    assert.equal(f.subscription.status, status);
  });
}

test('unauthorized, missing, unowned, and canceled subscriptions cannot be changed', async () => {
  const valid = fixture();
  assert.equal((await valid.request('POST /billing/cancel', {}, 'wrong')).code, 401);
  assert.equal((await valid.request('POST /billing/cancel', {})).code, 400);
  assert.equal(valid.updates.length, 0);
  const unowned = fixture('active', 'someone-else@example.com');
  assert.equal((await unowned.request()).code, 403);
  assert.equal(unowned.updates.length, 0);
  const ended = fixture('canceled');
  assert.equal((await ended.request()).code, 400);
  assert.equal(ended.updates.length, 0);
});

for (const reason of ['Too expensive', 'Too expensive, Too many issues, Taking a break']) {
  test(`cancellation forwards the plain-text reason: ${reason}`, async () => {
    const f = fixture();
    const response = await f.request('POST /billing/cancel', { subscriptionId: 'sub_owned', reason });
    assert.equal(response.code, 200);
    assert.equal(response.data.cancel_at_period_end, true);
    assert.equal(f.updates.length, 1);
    assert.equal(f.updates[0].cancel_at_period_end, true);
    assert.equal(f.updates[0].cancellation_details.comment, reason);
    assert.equal(f.updates[0].cancellation_details.feedback, undefined);
  });
}
