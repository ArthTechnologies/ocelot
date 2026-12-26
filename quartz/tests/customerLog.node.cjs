const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const customerLog = require('../scripts/customerLog.js');

function inTmp(fn) {
  const cwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-customerlog-'));
  process.chdir(tmp);
  const restore = () => { process.chdir(cwd); fs.rmSync(tmp, { recursive: true, force: true }); };
  let result;
  try { result = fn(tmp); } catch (e) { restore(); throw e; }
  if (result && typeof result.then === 'function') return result.finally(restore);
  restore();
  return result;
}

function fakeRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.status = function (n) { this.statusCode = n; return this; };
  res.json = function (body) { this.body = body; this.emit('close'); return this; };
  return res;
}

test('file is created lazily as a JSON array named by account id', () => inTmp(() => {
  assert.equal(fs.existsSync('logs/customerlogs'), false);
  assert.equal(customerLog.read('acc_abc').total, 0);
  assert.equal(fs.existsSync('logs/customerlogs'), false, 'reading never creates files');
  assert.equal(customerLog.record('acc_abc', { event: 'server.create', phase: 'attempt' }), true);
  const parsed = JSON.parse(fs.readFileSync('logs/customerlogs/acc_abc.json', 'utf8'));
  assert.ok(Array.isArray(parsed));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].event, 'server.create');
  assert.ok(parsed[0].ts);
}));

test('invalid account ids are rejected and cannot escape the directory', () => inTmp(() => {
  for (const bad of ['../x', 'a/b', 'a\\b', '', undefined, null, 5, 'x'.repeat(200), 'a b', '..', 'a.json']) {
    assert.equal(customerLog.record(bad, { event: 'e' }), false, String(bad));
  }
  assert.equal(fs.existsSync('logs'), false);
  assert.equal(customerLog.read('../x').invalidAccountId, true);
}));

test('secrets and payment data are redacted, values truncated', () => inTmp(() => {
  customerLog.record('acc_s', {
    event: 'subscription.cancel',
    password: 'hunter2',
    token: 'tok123',
    nested: { authorization: 'Bearer abc.def.ghi', salt: 'x', card: { number: '4242424242424242' }, ok: 'visible' },
    note: 'key sk_live_ABCDEFGHIJKLMNOP1234 and whsec_abcdefghijk',
    secretish: 'pi_123_secret_ABCDEFGH',
    long: 'a'.repeat(5000),
  });
  const raw = fs.readFileSync('logs/customerlogs/acc_s.json', 'utf8');
  for (const leaked of ['hunter2', 'tok123', 'abc.def.ghi', '4242424242424242', 'sk_live_ABCDEFGHIJKLMNOP1234', 'whsec_abcdefghijk', 'pi_123_secret_ABCDEFGH']) {
    assert.ok(!raw.includes(leaked), 'leaked ' + leaked);
  }
  const e = JSON.parse(raw)[0];
  assert.equal(e.nested.ok, 'visible');
  assert.ok(e.long.length <= 520);
}));

test('error summaries keep diagnostics but not the full object', () => {
  const err = Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError', code: 'card_declined', decline_code: 'generic_decline', raw: { secret: 'x' }, headers: { authorization: 'k' } });
  const s = customerLog.summarizeError(err);
  assert.equal(s.code, 'card_declined');
  assert.equal(s.decline_code, 'generic_decline');
  assert.equal(s.message, 'Your card was declined.');
  assert.equal(s.raw, undefined);
  assert.equal(s.headers, undefined);
});

test('corrupt file is set aside and logging recovers', () => inTmp(() => {
  fs.mkdirSync('logs/customerlogs', { recursive: true });
  fs.writeFileSync('logs/customerlogs/acc_c.json', '{not json');
  assert.equal(customerLog.record('acc_c', { event: 'server.delete' }), true);
  const files = fs.readdirSync('logs/customerlogs');
  assert.ok(files.some((f) => f.startsWith('acc_c.corrupt-')), files.join());
  assert.equal(JSON.parse(fs.readFileSync('logs/customerlogs/acc_c.json', 'utf8')).length, 1);
}));

test('log is capped at MAX_ENTRIES keeping the newest', () => inTmp(() => {
  fs.mkdirSync('logs/customerlogs', { recursive: true });
  const seed = Array.from({ length: customerLog.MAX_ENTRIES }, (_, i) => ({ ts: new Date().toISOString(), event: 'old', n: i }));
  fs.writeFileSync('logs/customerlogs/acc_cap.json', JSON.stringify(seed));
  customerLog.record('acc_cap', { event: 'new' });
  const all = JSON.parse(fs.readFileSync('logs/customerlogs/acc_cap.json', 'utf8'));
  assert.equal(all.length, customerLog.MAX_ENTRIES);
  assert.equal(all[all.length - 1].event, 'new');
  assert.equal(all[0].n, 1);
}));

test('many rapid writes lose nothing and leave no temp files', () => inTmp(() => {
  for (let i = 0; i < 200; i++) customerLog.record('acc_many', { event: 'e', n: i });
  const all = JSON.parse(fs.readFileSync('logs/customerlogs/acc_many.json', 'utf8'));
  assert.equal(all.length, 200);
  assert.deepEqual(all.map((e) => e.n), Array.from({ length: 200 }, (_, i) => i));
  assert.deepEqual(fs.readdirSync('logs/customerlogs'), ['acc_many.json']);
}));

test('interleaved async actions each keep their attempt and outcome', () => inTmp(async () => {
  await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    const h = customerLog.begin('acc_par', 'server.create', { i });
    await new Promise((r) => setTimeout(r, Math.random() * 5));
    h.finish(i % 2 ? 'failure' : 'success');
  }));
  const r = customerLog.read('acc_par', { limit: 500 });
  assert.equal(r.total, 40);
  const ids = new Set(r.entries.map((e) => e.attemptId));
  assert.equal(ids.size, 20);
}));

test('write failures never throw into the caller', () => inTmp(() => {
  fs.mkdirSync('logs');
  fs.writeFileSync('logs/customerlogs', 'a file where the directory should be');
  const origErr = console.error; console.error = () => {};
  try {
    assert.equal(customerLog.record('acc_x', { event: 'e' }), false);
    const h = customerLog.begin('acc_x', 'server.create', {});
    h.finish('success');
  } finally { console.error = origErr; }
}));

test('begin writes attempt then one outcome; finish is idempotent; no ids is a no-op', () => inTmp(() => {
  const h = customerLog.begin('acc_b', 'server.create', { serverId: '7' });
  h.note({ branch: 'x' });
  h.finish('success');
  h.finish('failure');
  const all = JSON.parse(fs.readFileSync('logs/customerlogs/acc_b.json', 'utf8'));
  assert.equal(all.length, 2);
  assert.equal(all[0].phase, 'attempt');
  assert.equal(all[1].phase, 'outcome');
  assert.equal(all[1].outcome, 'success');
  assert.equal(all[1].branch, 'x');
  assert.equal(all[0].attemptId, all[1].attemptId);
  assert.equal(typeof all[1].durationMs, 'number');

  customerLog.begin(undefined, 'server.create', {}).finish('success');
  customerLog.begin(['../bad'], 'server.create', {}).finish('success');
  assert.deepEqual(fs.readdirSync('logs/customerlogs'), ['acc_b.json']);
}));

test('begin writes to every distinct valid account (actor and owner)', () => inTmp(() => {
  customerLog.begin(['acc_actor', 'acc_owner', 'acc_actor', '../x'], 'server.delete', {}).finish('success');
  assert.deepEqual(fs.readdirSync('logs/customerlogs').sort(), ['acc_actor.json', 'acc_owner.json']);
  assert.equal(JSON.parse(fs.readFileSync('logs/customerlogs/acc_actor.json', 'utf8')).length, 2);
}));

test('trackResponse records success, failure with message, and aborted', () => inTmp(() => {
  const ok = fakeRes();
  customerLog.begin('acc_t', 'subscription.pause', {}).trackResponse(ok);
  ok.status(200).json({ msg: 'Paused.' });

  const bad = fakeRes();
  customerLog.begin('acc_t', 'subscription.cancel', {}).error(Object.assign(new Error('boom'), { code: 'resource_missing' })).trackResponse(bad);
  bad.status(402).json({ msg: 'Payment failed' });

  const gone = fakeRes();
  gone.writableFinished = false;
  customerLog.begin('acc_t', 'server.create', {}).trackResponse(gone);
  gone.emit('close');

  const outcomes = customerLog.read('acc_t', { limit: 500 }).entries.filter((e) => e.phase === 'outcome');
  const by = Object.fromEntries(outcomes.map((e) => [e.event, e]));
  assert.equal(by['subscription.pause'].outcome, 'success');
  assert.equal(by['subscription.pause'].httpStatus, 200);
  assert.equal(by['subscription.cancel'].outcome, 'failure');
  assert.equal(by['subscription.cancel'].httpStatus, 402);
  assert.equal(by['subscription.cancel'].message, 'Payment failed');
  assert.equal(by['subscription.cancel'].error.code, 'resource_missing');
  assert.equal(by['server.create'].outcome, 'aborted');
}));

test('read filters, paginates newest first', () => inTmp(() => {
  for (let i = 0; i < 5; i++) customerLog.record('acc_r', { event: i % 2 ? 'server.delete' : 'server.create', outcome: i === 4 ? 'failure' : 'success', n: i });
  const all = customerLog.read('acc_r');
  assert.deepEqual(all.entries.map((e) => e.n), [4, 3, 2, 1, 0]);
  const page = customerLog.read('acc_r', { limit: 2, offset: 1 });
  assert.deepEqual(page.entries.map((e) => e.n), [3, 2]);
  assert.equal(page.nextOffset, 3);
  assert.equal(customerLog.read('acc_r', { event: 'server.delete' }).total, 2);
  assert.equal(customerLog.read('acc_r', { outcome: 'failure' }).entries[0].n, 4);
  assert.equal(customerLog.read('acc_r', { since: '2999-01-01' }).total, 0);
  assert.equal(customerLog.read('acc_r', { limit: 99999 }).total, 5);
}));

test('unreadable file is reported, not thrown', () => inTmp(() => {
  fs.mkdirSync('logs/customerlogs', { recursive: true });
  fs.writeFileSync('logs/customerlogs/acc_u.json', 'nope');
  const r = customerLog.read('acc_u');
  assert.equal(r.unreadable, true);
  assert.equal(r.total, 0);
}));
