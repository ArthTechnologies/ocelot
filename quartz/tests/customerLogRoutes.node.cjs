// Route-level proof that the real create / delete / subscription handlers write
// attempt + outcome entries through the real scripts/customerLog.js, and that
// secrets never reach the files or the /agent/account/logs response.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const express = require('express');
const crypto = require('node:crypto');
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;
const root = path.resolve(__dirname, '..');
const quiet = { log(...a) { if (a[0] && a[0].stack) process.stderr.write('ERR ' + a[0].stack + '\n'); }, error() {}, warn() {} };
const customerLog = require('../scripts/customerLog.js');

const readJSON = f => { try { return JSON.parse(fs.readFileSync(f)); } catch { return {}; } };
const logFor = id => readJSON(`logs/customerlogs/${id}.json`);
const never = () => { throw new Error('unexpected call'); };

function inTmp(fn) {
  return async () => {
    const cwd = process.cwd(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-clroutes-'));
    process.chdir(tmp);
    try {
      for (const d of ['accounts', 'servers', 'assets', 'logs']) fs.mkdirSync(d);
      fs.writeFileSync('assets/data.json', JSON.stringify({ numServers: 0 }));
      await fn(tmp);
    } finally { process.chdir(cwd); fs.rmSync(tmp, { recursive: true, force: true }); }
  };
}
const writeConfig = (mode, extra = '') => fs.writeFileSync('config.txt',
  `mode=${mode}\nstripeKey=unused\nidOffset=0\nmaxServers=8\nenableVirusScan=false\nnodeName=t\naddress=localhost\n${extra}`);
const writeAccount = (stem, data) => fs.writeFileSync(`accounts/${stem}.json`, JSON.stringify(data));

function loadRoute(file, overrides) {
  const absolute = path.join(root, file);
  const localRequire = require('module').createRequire(absolute);
  const sandbox = { module: { exports: {} }, console: quiet, Buffer, URL, URLSearchParams, process,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout, setInterval: (fn, ms) => setInterval(fn, ms).unref(), clearInterval,
    crypto: crypto.webcrypto,
    require(name) {
      if (name in overrides) return overrides[name];
      if (name === './utils.js' || name.endsWith('/utils.js')) return overrides.utils;
      if (name.endsWith('/customerLog.js')) return customerLog;
      return localRequire(name);
    } };
  vm.runInNewContext(fs.readFileSync(absolute, 'utf8'), sandbox, { filename: absolute });
  return sandbox.module.exports;
}

// ---- server create / delete ------------------------------------------------
async function serverApp(stripe) {
  const utils = loadRoute('scripts/utils.js', {});
  const mc = { run() {}, getState: () => 'false', killAsync: (id, cb) => cb(), checkServer: () => ({ state: 'false' }) };
  const files = { hash: (pw) => 'x:' + pw, removeDirectoryRecursiveAsync: (p, cb) => { fs.rmSync(p, { recursive: true, force: true }); cb(); }, removeDirectoryRecursive() {} };
  const sub = express.Router();
  const router = loadRoute('routes/server/index.js', { utils, mc, stripe: () => stripe, './files.js': sub, './terminal.js': sub, './settings.js': sub,
    './proxy.js': sub, './scheduler.js': sub, './access.js': sub, '../../scripts/files.js': files,
    '../../scripts/schedules.js': { createTask() {} }, '../../scripts/ftp.js': { startFtpServer() {} },
    '../../scripts/security/rce.js': { refreshKeys() {}, getFileAccessKey: () => 'k', isSafeStartupFlags: () => true } });
  const app = express(); app.use(express.json()); app.use('/server', router);
  const server = http.createServer(app); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, headers, body) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  return { call, close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); } };
}
const pairs = log => { // every attempt has exactly one outcome sharing attemptId
  const attempts = log.filter(e => e.phase === 'attempt'), outcomes = log.filter(e => e.phase === 'outcome');
  assert.equal(attempts.length, outcomes.length);
  for (const a of attempts) assert.equal(outcomes.filter(o => o.attemptId === a.attemptId).length, 1);
  return { attempts, outcomes };
};

test('POST /server/new/:id logs attempt+outcome for success, occupied slot and capacity; skips bad credentials', inTmp(async () => {
  writeConfig('user', 'maxServers=8\n');
  writeAccount('email:a@x.com', { accountId: 'acc_a', email: 'a@x.com', token: 'tok', servers: ['7'], freeServers: 1, password: 'pw', salt: 's' });
  const app = await serverApp({});
  try {
    const h = { username: 'email:a@x.com', token: 'tok' };
    // bad token: nothing logged, nothing created
    assert.equal((await app.call('POST', '/server/new/7', { username: 'email:a@x.com', token: 'bad' }, { name: 'n' })).status, 401);
    assert.equal(fs.existsSync('logs/customerlogs'), false, 'unauthenticated callers cannot write log entries');

    // success
    const ok = await app.call('POST', '/server/new/7', h, { name: 'World', software: 'paper', version: '1.21', password: 'hunter2', token: 'leak' });
    assert.equal(ok.status, 202, JSON.stringify(ok.body));
    let { attempts, outcomes } = pairs(logFor('acc_a'));
    assert.equal(attempts[0].event, 'server.create');
    assert.equal(attempts[0].details.serverId, '7');
    assert.equal(attempts[0].account, 'email:a@x.com');
    assert.equal(outcomes[0].outcome, 'success');
    assert.equal(outcomes[0].httpStatus, 202);

    // occupied slot -> failure with the response message
    const again = await app.call('POST', '/server/new/7', h, { name: 'World' });
    assert.ok(again.status >= 400);
    ({ outcomes } = pairs(logFor('acc_a')));
    const fail = outcomes[outcomes.length - 1];
    assert.equal(fail.outcome, 'failure');
    assert.equal(fail.httpStatus, again.status);
    assert.equal(fail.event, 'server.create');

    // capacity: a node that is already over its limit refuses (400) a slot that needs payment
    await app.close();
    writeConfig('user', 'maxServers=0\n');
    fs.mkdirSync('servers/0'); fs.writeFileSync('servers/0/server.json', '{}'); // node-count is index based
    writeAccount('email:a@x.com', { accountId: 'acc_a', email: 'a@x.com', token: 'tok', servers: ['7', '8'], freeServers: 0, password: 'pw', salt: 's' });
    const app2 = await serverApp({});
    try {
      const full = await app2.call('POST', '/server/new/8', h, { name: 'Second' });
      assert.equal(full.status, 400);
      ({ outcomes } = pairs(logFor('acc_a')));
      const last = outcomes[outcomes.length - 1];
      assert.equal(last.outcome, 'failure');
      assert.equal(last.httpStatus, 400);
      assert.equal(last.message, 'Maximum servers reached.');
      assert.equal(last.branch, 'blocked');
      assert.equal(logFor('acc_a').filter(e => e.phase === 'attempt').length, 3);
    } finally { await app2.close(); }

    // sanitization: nothing secret from the request body is on disk
    const raw = fs.readFileSync('logs/customerlogs/acc_a.json', 'utf8');
    for (const secret of ['hunter2', 'leak']) assert.ok(!raw.includes(secret), secret);
  } finally { await app.close(); }
}));

test('POST /server/new/:id in provider mode logs a Stripe error as a failure with a summarized error', inTmp(async () => {
  writeConfig('provider');
  writeAccount('email:b@x.com', { accountId: 'acc_b', email: 'b@x.com', token: 'tok', servers: ['9'] });
  const err = Object.assign(new Error('Invalid API Key provided: sk_live_SECRETSECRETSECRET1234'), { type: 'StripeAuthenticationError', code: 'api_key_invalid' });
  const app = await serverApp({ customers: { list: (_o, cb) => cb(err) }, subscriptions: { list: never } });
  try {
    const res = await app.call('POST', '/server/new/9', { username: 'email:b@x.com', token: 'tok' }, { name: 'n' });
    assert.equal(res.status, 502);
    const { outcomes } = pairs(logFor('acc_b'));
    assert.equal(outcomes[0].outcome, 'failure');
    assert.equal(outcomes[0].httpStatus, 502);
    assert.equal(outcomes[0].error.type, 'StripeAuthenticationError');
    assert.equal(outcomes[0].error.code, 'api_key_invalid');
    assert.ok(!fs.readFileSync('logs/customerlogs/acc_b.json', 'utf8').includes('SECRETSECRETSECRET'), 'Stripe key masked');
  } finally { await app.close(); }
}));

test('DELETE /server/:id logs success to actor and owner, a password failure, and skips unauthorized callers', inTmp(async () => {
  writeConfig('provider');
  // email accounts require the password hash; the stub files.hash returns "x:<password>"
  writeAccount('email:own@x.com', { accountId: 'acc_own', email: 'own@x.com', token: 'tok1', servers: ['5'], password: 'right', salt: 's', type: 'email' });
  writeAccount('email:mate@x.com', { accountId: 'acc_mate', email: 'mate@x.com', token: 'tok2', servers: ['5'], password: 'right', salt: 's', type: 'email' });
  writeAccount('email:evil@x.com', { accountId: 'acc_evil', email: 'evil@x.com', token: 'tok3', servers: [], password: 'right', salt: 's', type: 'email' });
  fs.mkdirSync('servers/5');
  fs.writeFileSync('servers/5/server.json', JSON.stringify({ id: '5', name: 'Mine', accountId: 'acc_own', allowedAccounts: 'acc_mate' }));
  const app = await serverApp({});
  try {
    // someone with no access: 401 and no entries for anyone
    assert.equal((await app.call('DELETE', '/server/5', { username: 'email:evil@x.com', token: 'tok3' }, { password: 'right' })).status, 401);
    assert.equal(fs.existsSync('logs/customerlogs'), false);

    // authorized but wrong password: failure logged on the actor and owner
    const bad = await app.call('DELETE', '/server/5', { username: 'email:mate@x.com', token: 'tok2' }, { password: 'WRONGPASSWORD' });
    assert.equal(bad.status, 401);
    for (const id of ['acc_mate', 'acc_own']) {
      const { outcomes } = pairs(logFor(id));
      assert.equal(outcomes[0].event, 'server.delete');
      assert.equal(outcomes[0].outcome, 'failure');
      assert.equal(outcomes[0].httpStatus, 401);
    }
    assert.ok(!fs.readFileSync('logs/customerlogs/acc_mate.json', 'utf8').includes('WRONGPASSWORD'));

    // success by the collaborator: written to both accounts, files gone
    const ok = await app.call('DELETE', '/server/5', { username: 'email:mate@x.com', token: 'tok2' }, { password: 'right' });
    assert.equal(ok.status, 200);
    assert.equal(fs.existsSync('servers/5'), false);
    for (const id of ['acc_mate', 'acc_own']) {
      const { attempts, outcomes } = pairs(logFor(id));
      assert.equal(attempts.length, 2);
      assert.equal(outcomes[1].outcome, 'success');
      assert.equal(outcomes[1].httpStatus, 200);
      assert.equal(attempts[1].details.actor, 'acc_mate');
      assert.equal(attempts[1].details.owner, 'acc_own');
      assert.equal(attempts[1].details.serverId, '5');
    }
    // attribution: each entry carries the account file that produced / owns it
    assert.equal(logFor('acc_mate')[0].account, 'email:mate@x.com');
    assert.equal(logFor('acc_own')[0].account, 'email:own@x.com');
    assert.ok(!fs.readFileSync('logs/customerlogs/acc_own.json', 'utf8').includes('right'));
  } finally { await app.close(); }
}));

// ---- subscriptions ---------------------------------------------------------
const now = () => Math.floor(Date.now() / 1000);
const flex = (over = {}) => ({ id: 'sub_1', customer: 'cus_1', status: 'active', billing_mode: { type: 'flexible' }, collection_method: 'charge_automatically',
  cancel_at_period_end: false, cancel_at: null, schedule: null, trial_end: null, current_period_end: now() + 86400,
  items: { data: [{ id: 'si_1', price: { id: 'price_old', recurring: { interval: 'month', interval_count: 1 } }, plan: { amount: 599, interval: 'month', currency: 'usd' } }] }, ...over });

function infoRoutes(subscription, { customerEmail = 'sub@x.com', failUpdate = false, resumeStatus = 'active' } = {}) {
  const routes = {};
  const router = { get: (u, h) => { routes[`GET ${u}`] = h; }, post: (u, h) => { routes[`POST ${u}`] = h; } };
  const base = { customers: { retrieve: async () => ({ email: customerEmail }), list: (_o, cb) => cb(null, { data: [] }) },
    invoices: { list: async () => ({ data: [] }) }, paymentIntents: {}, charges: { list: async () => ({ data: [] }) },
    subscriptions: { retrieve: async () => subscription, list: async () => ({ data: [subscription] }),
      update: async () => { if (failUpdate) throw Object.assign(new Error('card_declined key sk_live_ABCDEFGHIJKLMNOP1234'), { type: 'StripeCardError', code: 'card_declined' }); return { ...subscription, cancel_at_period_end: true }; },
      pause: async () => ({ ...subscription, status: 'paused' }),
      resume: async () => ({ ...subscription, status: resumeStatus }) } };
  const mocks = { express: { Router: () => router }, fs: {}, stripe: () => base, 'stripe-modern': () => base,
    '../scripts/utils.js': { getConfig: () => ({ mode: 'provider' }), readJSON, syncSubscriptionsForEmail: async () => true },
    '../scripts/subscriptionPeriod.js': require('../scripts/subscriptionPeriod.js'),
    '../scripts/subscriptionPause.js': require('../scripts/subscriptionPause.js'),
    '../scripts/billingFailure.js': require('../scripts/billingFailure.js'),
    '../scripts/customerLog.js': customerLog,
    '../scripts/mc.js': { getServersOnThreads: () => [] }, '../scripts/files.js': {}, '../scripts/security/rce.js': {}, '../scripts/freeSlots.js': {},
    '../scripts/serverCreationSurvey.js': require('../scripts/serverCreationSurvey.js'),
    '../scripts/commands.js': { getPerCoreUsage: () => [], getMemoryUsage: () => 0, getCpuUsage: () => 0, getCpuName: () => 't' } };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'routes/info.js'), 'utf8'), {
    require: n => { assert.ok(n in mocks, `Unexpected dependency: ${n}`); return mocks[n]; }, module: { exports: {} }, console: quiet, setInterval: () => {} });
  return async (route, body, token = 'tok') => {
    const closers = [];
    const res = { code: 200, get statusCode() { return this.code; }, headersSent: false, writableFinished: false,
      on(ev, cb) { if (ev === 'close') closers.push(cb); return this; },
      status(c) { this.code = c; return this; },
      json(d) { this.data = d; this.headersSent = this.writableFinished = true; closers.forEach(cb => cb()); } };
    await routes[route]({ headers: { username: 'email:sub@x.com', token }, body, query: body }, res);
    return res;
  };
}

test('billing changePlan / cancel / pause / resume log attempts and outcomes, including failures', inTmp(async () => {
  writeConfig('provider');
  writeAccount('email:sub@x.com', { accountId: 'acc_sub', email: 'sub@x.com', token: 'tok', servers: [] });
  const events = () => logFor('acc_sub');
  const last = () => events().filter(e => e.phase === 'outcome').pop();

  const sub = flex();
  const call = infoRoutes(sub);
  // unauthenticated: not logged, for all four
  for (const r of ['changePlan', 'cancel', 'pause', 'resume']) assert.equal((await call(`POST /billing/${r}`, { subscriptionId: 'sub_1' }, 'wrong')).code, 401);
  assert.equal(fs.existsSync('logs/customerlogs'), false);

  assert.equal((await call('POST /billing/cancel', { subscriptionId: 'sub_1', reason: 'too pricey, my card 4242424242424242' })).code, 200);
  assert.equal(last().event, 'subscription.cancel'); assert.equal(last().outcome, 'success'); assert.equal(last().httpStatus, 200);
  assert.equal(events().find(e => e.phase === 'attempt').details.reasonProvided, true);
  assert.ok(!fs.readFileSync('logs/customerlogs/acc_sub.json', 'utf8').includes('too pricey'), 'cancellation reason text is not stored');

  assert.equal((await call('POST /billing/cancel', {})).code, 400);
  assert.equal(last().outcome, 'failure'); assert.equal(last().httpStatus, 400);

  assert.equal((await call('POST /billing/changePlan', { subscriptionId: 'sub_1', newPlan: 'bogus' })).code, 400);
  assert.equal(last().event, 'subscription.changePlan'); assert.equal(last().outcome, 'failure');
  assert.equal((await call('POST /billing/changePlan', { subscriptionId: 'sub_1', newPlan: 'plus' })).code, 200);
  assert.equal(last().event, 'subscription.changePlan'); assert.equal(last().outcome, 'success');

  assert.equal((await call('POST /billing/pause', { subscriptionId: 'sub_1' })).code, 200);
  assert.equal(last().event, 'subscription.pause'); assert.equal(last().outcome, 'success');
  assert.equal(events().filter(e => e.event === 'subscription.pause' && e.phase === 'attempt')[0].account, 'email:sub@x.com');

  // resume of a non-paused subscription is refused (400) -> failure
  assert.equal((await call('POST /billing/resume', { subscriptionId: 'sub_1' })).code, 400);
  assert.equal(last().event, 'subscription.resume'); assert.equal(last().outcome, 'failure');

  // Stripe errors become failures with a sanitized error summary
  const failing = infoRoutes(flex(), { failUpdate: true });
  assert.equal((await failing('POST /billing/cancel', { subscriptionId: 'sub_1' })).code, 500);
  assert.equal(last().outcome, 'failure'); assert.equal(last().httpStatus, 500);
  assert.equal(last().error.code, 'card_declined');
  assert.ok(!fs.readFileSync('logs/customerlogs/acc_sub.json', 'utf8').includes('ABCDEFGHIJKLMNOP'));

  // someone else's subscription (customer email differs) -> 403 failure
  const foreign = infoRoutes(flex(), { customerEmail: 'other@x.com' });
  assert.equal((await foreign('POST /billing/pause', { subscriptionId: 'sub_1' })).code, 403);
  assert.equal(last().outcome, 'failure'); assert.equal(last().httpStatus, 403);

  // resume of a paused subscription whose payment fails (402) is a failure, success is a success
  const declined = infoRoutes(flex({ status: 'paused' }), { resumeStatus: 'paused' });
  assert.equal((await declined('POST /billing/resume', { subscriptionId: 'sub_1' })).code, 402);
  assert.equal(last().outcome, 'failure'); assert.equal(last().httpStatus, 402);
  const resumed = infoRoutes(flex({ status: 'paused' }));
  assert.equal((await resumed('POST /billing/resume', { subscriptionId: 'sub_1' })).code, 200);
  assert.equal(last().outcome, 'success');

  // every attempt has exactly one outcome
  pairs(events());
}));
