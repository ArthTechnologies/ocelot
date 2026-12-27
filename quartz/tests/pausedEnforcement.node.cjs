const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Slice enforceSubscription out of utils.js so no Stripe/config is loaded.
const src = fs.readFileSync(path.join(__dirname, '../scripts/utils.js'), 'utf8');
const start = src.indexOf('async function enforceSubscription');
const end = src.indexOf('// Refresh one customer');
assert.ok(start > 0 && end > start);

function run(subscriptions, { freeCovered = false, state = 'true' } = {}) {
  const stopped = [], binned = [], events = [];
  const mods = {
    './mc.js': { getState: () => state, stopAsync: (id, cb) => { stopped.push(id); cb && cb(); } },
    './customerEvents.js': { record: (acct, event, d) => { events.push({ acct, event, ...d }); return true; } },
    './accountLinking.js': { getLinkedAccountFiles: () => [] },
    './freeSlots.js': { freeSlotCoveredServers: () => new Set(freeCovered ? ['7'] : []) },
  };
  const context = {
    console: { log() {} }, Date, String,
    require: (n) => { assert.ok(n in mods, n); return mods[n]; },
    readJSON: () => ({ accountId: 'acc1' }),
    fs: { existsSync: () => true },
    hasActiveStripeSubscription: async () => false,
    moveServerToTrashbin: (e) => binned.push(e.serverId),
  };
  vm.createContext(context);
  vm.runInContext(src.slice(start, end) + '\nthis.enforceSubscription = enforceSubscription;', context);
  return context.enforceSubscription({ serverId: '7', owner: 'email:a@b.c.json', accountId: 'acc1', email: 'a@b.c', subscriptions })
    .then(() => ({ stopped, binned, events }));
}
const longAgo = Math.floor(Date.now() / 1000) - 60 * 86400;

test('a paused subscription stops the server but never bins it, even long after the pause', async () => {
  const r = await run([{ status: 'paused', start_date: longAgo, current_period_end: longAgo + 86400 }]);
  assert.deepEqual(r.stopped, ['7']);
  assert.deepEqual(r.binned, []);
  assert.deepEqual(r.events.map((e) => e.event), ['expiry.stopped']);
  assert.equal(r.events[0].acct, 'acc1');
});

test('the daily sweep does not re-log an already stopped lapsed server', async () => {
  const r = await run([{ status: 'paused', start_date: longAgo }], { state: 'false' });
  assert.deepEqual(r.events, []);
});

test('an active subscription is left alone', async () => {
  const r = await run([{ status: 'active', start_date: longAgo, current_period_end: longAgo }]);
  assert.deepEqual(r.stopped, []);
  assert.deepEqual(r.binned, []);
});

test('a paused plus an active subscription keeps the server running', async () => {
  const r = await run([{ status: 'paused', start_date: longAgo }, { status: 'active', start_date: longAgo }]);
  assert.deepEqual(r.stopped, []);
});

test('a paused subscription on a free-covered server is left running', async () => {
  const r = await run([{ status: 'paused', start_date: longAgo }], { freeCovered: true });
  assert.deepEqual(r.stopped, []);
});

test('a long-lapsed canceled subscription still goes through the old stop-and-bin path', async () => {
  const ended = longAgo + 86400;
  const r = await run([{ status: 'canceled', start_date: longAgo, ended_at: ended, current_period_end: ended }]);
  assert.deepEqual(r.stopped, ['7']);
  assert.deepEqual(r.binned, ['7']);
  assert.deepEqual(r.events.map((e) => e.event), ['expiry.stopped', 'expiry.trashed']);
});
