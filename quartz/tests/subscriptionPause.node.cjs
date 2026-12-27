const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const pause = require('../scripts/subscriptionPause.js');

const now = () => Math.floor(Date.now() / 1000);
const flex = (over = {}) => ({
  id: 'sub_owned', customer: 'cus_owner', status: 'active',
  billing_mode: { type: 'flexible' }, collection_method: 'charge_automatically',
  cancel_at_period_end: false, cancel_at: null, schedule: null, trial_end: null,
  current_period_end: now() + 86400,
  items: { data: [{ plan: { amount: 599, interval: 'month', currency: 'usd' } }] }, ...over,
});

test('pauseBlockReason allows only active flexible auto-billed subscriptions', () => {
  assert.equal(pause.pauseBlockReason(flex()), null);
  assert.match(pause.pauseBlockReason(flex({ billing_mode: { type: 'classic' } })), /before pausing was available/);
  assert.match(pause.pauseBlockReason(flex({ billing_mode: undefined })), /before pausing/);
  assert.match(pause.pauseBlockReason(flex({ status: 'paused' })), /already paused/);
  for (const status of ['past_due', 'trialing', 'canceled', 'unpaid', 'incomplete']) {
    assert.match(pause.pauseBlockReason(flex({ status })), /active/);
  }
  assert.match(pause.pauseBlockReason(flex({ collection_method: 'send_invoice' })), /automatically/);
  assert.match(pause.pauseBlockReason(flex({ cancel_at_period_end: true })), /cancel/);
  assert.match(pause.pauseBlockReason(flex({ cancel_at: now() + 100 })), /cancel/);
  assert.match(pause.pauseBlockReason(flex({ schedule: 'sub_sched_1' })), /scheduled change/);
  assert.match(pause.pauseBlockReason(flex({ trial_end: now() + 1000 })), /free trial/);
  assert.equal(pause.pauseBlockReason(flex({ trial_end: now() - 1000 })), null, 'finished trial is fine');
  assert.ok(pause.pauseBlockReason(null));
});

test('resumeBlockReason requires a paused auto-billed subscription', () => {
  assert.equal(pause.resumeBlockReason(flex({ status: 'paused' })), null);
  assert.match(pause.resumeBlockReason(flex()), /not paused/);
  assert.match(pause.resumeBlockReason(flex({ status: 'paused', collection_method: 'send_invoice' })), /automatically/);
  assert.equal(pause.isPaused(flex({ status: 'paused' })), true);
  assert.equal(pause.isPaused(flex()), false);
});

function fixture(subscription, { customerEmail = 'owner@example.com', resumeStatus = 'active' } = {}) {
  const calls = [];
  const syncs = [];
  const base = {
    customers: {
      retrieve: async () => ({ email: customerEmail }),
      list: (_, cb) => cb(null, { data: [{ id: 'cus_owner' }] }),
    },
    invoices: { list: async () => ({ data: [] }) },
    paymentIntents: {}, charges: { list: async () => ({ data: [] }) },
    subscriptions: {
      retrieve: async () => subscription,
      list: async () => ({ data: [subscription] }),
    },
  };
  const modern = {
    ...base,
    subscriptions: {
      ...base.subscriptions,
      pause: async (id, params) => { calls.push(['pause', id, params]); subscription = { ...subscription, status: 'paused' }; return { ...subscription, status_details: { paused: { transitioned_at: 1790000000 } } }; },
      resume: async (id, params) => { calls.push(['resume', id, params]); return { ...subscription, status: resumeStatus }; },
    },
  };
  const routes = {};
  const router = { get: (u, h) => { routes[`GET ${u}`] = h; }, post: (u, h) => { routes[`POST ${u}`] = h; } };
  const versions = [];
  const mocks = {
    express: { Router: () => router }, fs: {}, stripe: () => base,
    'stripe-modern': (_k, o) => { versions.push(o.apiVersion); return o.apiVersion === pause.PAUSE_API_VERSION ? modern : modern; },
    '../scripts/stripeClient.js': { createStripe: (k, o) => (o && o.module ? mocks[o.module](k, o.clientOptions) : mocks.stripe(k)) },
    '../scripts/utils.js': {
      getConfig: () => ({ mode: 'provider' }),
      readJSON: () => ({ email: 'owner@example.com', token: 'valid', servers: [] }),
      syncSubscriptionsForEmail: async (e) => { syncs.push(e); return true; },
    },
    '../scripts/subscriptionPause.js': pause,
    '../scripts/customerEvents.js': { track() {} },
    '../scripts/subscriptionPeriod.js': require('../scripts/subscriptionPeriod.js'),
    '../scripts/billingFailure.js': require('../scripts/billingFailure.js'),
    '../scripts/mc.js': { getServersOnThreads: () => [] },
    '../scripts/files.js': {}, '../scripts/security/rce.js': {}, '../scripts/freeSlots.js': {},
    '../scripts/serverCreationSurvey.js': require('../scripts/serverCreationSurvey.js'),
    '../scripts/commands.js': { getPerCoreUsage: () => [], getMemoryUsage: () => 0, getCpuUsage: () => 0, getCpuName: () => 't' },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../routes/info.js'), 'utf8'), {
    require: (n) => { assert.ok(n in mocks, `Unexpected dependency: ${n}`); return mocks[n]; },
    module: { exports: {} }, console, setInterval: () => {},
  });
  async function request(route, body = { subscriptionId: 'sub_owned' }, token = 'valid') {
    const res = { status(c) { this.code = c; return this; }, json(d) { this.data = d; } };
    await routes[route]({ headers: { username: 'owner@example.com', token }, body, query: body }, res);
    return res;
  }
  return { calls, syncs, versions, request };
}

test('pause: authenticates, checks ownership and eligibility, then pauses and syncs', async () => {
  const f = fixture(flex());
  assert.equal((await f.request('POST /billing/pause', { subscriptionId: 'sub_owned' }, 'wrong')).code, 401);
  assert.equal((await f.request('POST /billing/pause', { subscriptionId: 'sub_owned' }, null)).code, 401);
  assert.equal((await f.request('POST /billing/pause', {})).code, 400);
  assert.equal(f.calls.length, 0);
  const res = await f.request('POST /billing/pause');
  assert.equal(res.code, 200);
  assert.equal(res.data.status, 'paused');
  assert.equal(res.data.paused_at, 1790000000);
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls)), [['pause', 'sub_owned', {}]]);
  assert.deepEqual(f.syncs, ['owner@example.com']);
  assert.ok(f.versions.includes(pause.PAUSE_API_VERSION));
});

test('pause: classic, trial and someone else\'s subscription never reach Stripe', async () => {
  const classic = fixture(flex({ billing_mode: { type: 'classic' } }));
  const r1 = await classic.request('POST /billing/pause');
  assert.equal(r1.code, 400);
  assert.match(r1.data.msg, /before pausing/);
  const trial = fixture(flex({ trial_end: now() + 5000 }));
  assert.equal((await trial.request('POST /billing/pause')).code, 400);
  const other = fixture(flex(), { customerEmail: 'other@example.com' });
  assert.equal((await other.request('POST /billing/pause')).code, 403);
  for (const f of [classic, trial, other]) { assert.equal(f.calls.length, 0); assert.equal(f.syncs.length, 0); }
});

test('resume: bills now, and a declined payment keeps it paused (402, no sync)', async () => {
  const ok = fixture(flex({ status: 'paused' }));
  const res = await ok.request('POST /billing/resume');
  assert.equal(res.code, 200);
  assert.equal(res.data.status, 'active');
  assert.deepEqual(JSON.parse(JSON.stringify(ok.calls[0])), ['resume', 'sub_owned', {
    billing_cycle_anchor: { type: 'now' }, proration_behavior: 'create_prorations', payment_behavior: 'resume_on_payment_success',
  }]);
  assert.equal(ok.syncs.length, 1);

  const declined = fixture(flex({ status: 'paused' }), { resumeStatus: 'paused' });
  const bad = await declined.request('POST /billing/resume');
  assert.equal(bad.code, 402);
  assert.match(bad.data.msg, /still paused/);
  assert.equal(declined.syncs.length, 0);

  const notPaused = fixture(flex());
  assert.equal((await notPaused.request('POST /billing/resume')).code, 400);
  const other = fixture(flex({ status: 'paused' }), { customerEmail: 'x@example.com' });
  assert.equal((await other.request('POST /billing/resume')).code, 403);
  assert.equal((await other.request('POST /billing/resume', {}, 'bad')).code, 401);
});

test('GET /billing exposes billing mode, pause state and can_pause', async () => {
  const f = fixture(flex());
  const res = await f.request('GET /billing', {});
  const s = res.data.subscriptions[0];
  assert.equal(s.billing_mode, 'flexible');
  assert.equal(s.can_pause, true);
  assert.equal(s.paused, false);
  const c = await fixture(flex({ billing_mode: undefined })).request('GET /billing', {});
  assert.equal(c.data.subscriptions[0].billing_mode, 'classic');
  assert.equal(c.data.subscriptions[0].can_pause, false);
  assert.ok(c.data.subscriptions[0].pause_blocked_reason);
  const p = await fixture(flex({ status: 'paused' })).request('GET /billing', {});
  assert.equal(p.data.subscriptions[0].paused, true);
});

test('checkout creates flexible subscriptions, with and without a trial', async () => {
  for (const trial of ['true', 'false']) {
    let params, version;
    const routes = {};
    const router = { post: (u, h) => { routes[u] = h; } };
    const modern = { checkout: { sessions: { create: async (p) => { params = p; return { id: 'cs_1', client_secret: 's', url: 'u' }; } } } };
    const mocks = {
      express: { Router: () => router },
      '../scripts/utils.js': { getConfig: () => ({ stripeKey: 'sk_test_x', enableFreeTrial: trial, stripeReturnUrl: 'https://x/return' }) },
      stripe: () => ({ prices: { retrieve: async () => ({ currency: 'usd' }) }, promotionCodes: { list: async () => ({ data: [] }) } }),
      'stripe-modern': (_k, o) => { version = o.apiVersion; return modern; },
    '../scripts/stripeClient.js': { createStripe: (k, o) => (o && o.module ? mocks[o.module](k, o.clientOptions) : mocks.stripe(k)) },
    };
    const src = fs.readFileSync(path.join(__dirname, '../routes/checkout.js'), 'utf8');
    vm.runInNewContext(src, { require: (n) => { assert.ok(n in mocks, n); return mocks[n]; }, module: { exports: {} }, console, process });
    const res = { status(c) { this.code = c; return this; }, json(d) { this.data = d; }, send(d) { this.data = d; } };
    await routes['/:priceId']({ params: { priceId: 'price_1' }, body: { customer_email: 'a@b.c' }, query: {}, headers: {} }, res);
    assert.equal(version, '2025-06-30.basil');
    assert.ok(params, 'session created');
    assert.equal(params.subscription_data.billing_mode.type, 'flexible');
    assert.equal(params.subscription_data.trial_period_days, trial === 'true' ? 14 : undefined);
  }
});
