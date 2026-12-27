// Fixes: a deliberate stop stays stopped, node faults never use up the retry
// budget, starts are paced.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const sf = require('../scripts/startFailure.js');
const { createStartQueue } = require('../scripts/startQueue.js');

const MIN = 60 * 1000;

// One tick every 3 minutes; `restart` is applied by the caller.
function run(details, ticks, stateAt, failureAt = () => null, start = 1_700_000_000_000) {
  let prev = 'true';
  const actions = [];
  let now = start;
  for (let i = 0; i < ticks; i++) {
    const state = stateAt(i);
    const step = sf.watchdogStep(details, { currentState: state, previousState: prev, startFailure: failureAt(i, now), now });
    details = step.details;
    actions.push(step.action);
    prev = state;
    now += 3 * MIN;
  }
  return { details, actions };
}

test('a deliberate stop is never counted or restarted, across many ticks', () => {
  const d = { shouldBeRunning: false, deliberateStopAt: 1, stopReason: 'customer', failureCount: 0, lastFailure: null };
  const { details, actions } = run(d, 40, () => 'false');
  assert.ok(actions.every((a) => a === 'none'));
  assert.equal(details.failureCount, 0);
  assert.equal(details.shouldBeRunning, false);
});

test('without the intent record the same stop IS treated as a crash (the old bug)', () => {
  const { actions } = run({ shouldBeRunning: true, failureCount: 0, lastFailure: null }, 6, (i) => (i < 1 ? 'true' : 'false'));
  assert.ok(actions.includes('restart'));
});

test('stop -> start -> crash -> restart still works', () => {
  let d = { shouldBeRunning: false, deliberateStopAt: 1, failureCount: 0 };
  // Start: the server reaches "true", which clears the intent.
  let step = sf.watchdogStep(d, { currentState: 'true', previousState: 'false', startFailure: null, now: 1000 });
  assert.equal(step.details.deliberateStopAt, undefined);
  assert.equal(step.details.shouldBeRunning, true);
  // Crash.
  const out = run(step.details, 6, () => 'false', () => null, 2000);
  assert.ok(out.actions.includes('restart'));
});

test('a server pending its boot start counts no failure', () => {
  let d = { shouldBeRunning: true, failureCount: 0, lastFailure: null, lastState: 'false' };
  for (let i = 0; i < 10; i++) {
    const s = sf.watchdogStep(d, { currentState: 'false', previousState: 'false', startFailure: null, startPending: true, now: 1e12 + i * 3 * MIN });
    d = s.details;
    assert.equal(s.action, 'none');
  }
  assert.equal(d.failureCount, 0);
});

test('classifyFailure separates node faults from server faults', () => {
  assert.equal(sf.classifyFailure(127, 'docker: not found'), 'environment');
  assert.equal(sf.classifyFailure(125, 'x'), 'environment');
  assert.equal(sf.classifyFailure(1, 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock'), 'environment');
  assert.equal(sf.classifyFailure(1, 'Bind for 0.0.0.0:10005 failed: port is already allocated'), 'environment');
  assert.equal(sf.classifyFailure(1, 'write /x: no space left on device'), 'environment');
  assert.equal(sf.classifyFailure(1, 'Unrecognized option: -XmX4G'), 'server');
  assert.equal(sf.classifyFailure(1, 'Error: Unable to access jarfile server.jar'), 'server');
});

test('node-wide fault never gives up, and the server recovers once it clears', () => {
  let now = 1_700_000_000_000;
  let details = { shouldBeRunning: true, lastState: 'false', failureCount: 0, lastFailure: null };
  let failure = { at: now - MIN, exitCode: 127, message: 'docker: not found', kind: 'environment' };
  let prev = 'false';
  let restarts = 0;
  for (let tick = 0; tick < 100; tick++) { // 5 hours of Docker being down
    const s = sf.watchdogStep(details, { currentState: 'false', previousState: prev, startFailure: failure, now });
    details = s.details;
    assert.notEqual(s.action, 'giveUp');
    if (s.action === 'restart') { restarts++; failure = { at: now + 6000, exitCode: 127, message: 'docker: not found', kind: 'environment' }; }
    now += 3 * MIN;
  }
  assert.equal(details.shouldBeRunning, true);
  assert.equal(details.failureCount, 0);
  assert.ok(details.environmentFailures >= 5);
  assert.ok(restarts >= 5 && restarts < 20, 'retries are backed off, not every tick: ' + restarts);
  // Docker is back; the next restart works.
  const ok = sf.watchdogStep(details, { currentState: 'true', previousState: 'starting', startFailure: null, now });
  assert.equal(ok.details.environmentFailures, 0);
  assert.equal(ok.details.nextRetryAt, undefined);
});

test('server faults back off 5, 15, 45 minutes', () => {
  let now = 1e12;
  let d = { shouldBeRunning: true, failureCount: 0, lastFailure: null, lastState: 'false' };
  const gaps = [];
  let last = null;
  let failure = { at: now - 1, exitCode: 1, message: 'bad flag', kind: 'server' };
  for (let t = 0; t < 120 && gaps.length < 4; t++) {
    const s = sf.watchdogStep(d, { currentState: 'false', previousState: 'false', startFailure: failure, now });
    d = s.details;
    if (s.action === 'restart') {
      if (last !== null) gaps.push(Math.round((failure.at - last) / MIN));
      last = failure.at;
      failure = { at: now + 1000, exitCode: 1, message: 'bad flag', kind: 'server' };
    }
    now += 3 * MIN;
  }
  assert.ok(gaps[0] >= 5 && gaps[0] <= 8, gaps.join());
  assert.ok(gaps[1] >= 15 && gaps[1] <= 18, gaps.join());
  assert.ok(gaps[2] >= 45 && gaps[2] <= 48, gaps.join());
});

// ---- start queue ----
function fakeClock() {
  let t = 0; const timers = [];
  return {
    now: () => t,
    setTimeout: (fn, ms) => { const h = { fn, at: t + ms }; timers.push(h); return h; },
    clearTimeout: (h) => { const i = timers.indexOf(h); if (i !== -1) timers.splice(i, 1); },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        if (!timers.length || timers[0].at > end) break;
        const h = timers.shift(); t = h.at; h.fn();
      }
      t = end;
    },
  };
}

test('start queue paces starts and limits concurrency', () => {
  const clock = fakeClock();
  const states = {}; const started = [];
  const q = createStartQueue({ ...clock, maxConcurrent: 2, spacingMs: 10000, timeoutMs: 600000,
    shouldStart: (id) => (states[id] || 'false') === 'false',
    isSettled: (id) => ['true', 'false'].includes(states[id] || 'false'),
    start: (id) => { started.push([clock.now(), id]); states[id] = 'starting'; } });
  for (let i = 1; i <= 5; i++) q.enqueue(i);
  assert.deepEqual(started.map((s) => s[1]), ['1']);
  clock.advance(10000);
  assert.deepEqual(started.map((s) => s[1]), ['1', '2']);
  clock.advance(60000); // 2 active and neither settled: nothing more starts
  assert.equal(started.length, 2);
  states['1'] = 'true';
  clock.advance(6000);
  assert.equal(started.length, 3);
  assert.ok(started[2][0] - started[1][0] >= 10000);
});

test('start queue re-checks intent and lets a stop cancel a waiting start', () => {
  const clock = fakeClock();
  const stopped = new Set(); const started = [];
  const q = createStartQueue({ ...clock, spacingMs: 10000,
    shouldStart: (id) => !stopped.has(id), isSettled: () => true, start: (id) => started.push(id) });
  q.enqueue(1); q.enqueue(2); q.enqueue(3);
  stopped.add('2');           // customer presses Stop while 2 waits
  clock.advance(60000);
  assert.deepEqual(started, ['1', '3']);
  assert.equal(q.isPending(2), false);
  assert.equal(q.enqueue(1) , true); // can queue again after it ran
});

test('start queue does not stall on a start that never settles', () => {
  const clock = fakeClock(); const started = [];
  const q = createStartQueue({ ...clock, maxConcurrent: 1, spacingMs: 0, timeoutMs: 600000,
    shouldStart: () => true, isSettled: () => false, start: (id) => started.push(id) });
  q.enqueue(1); q.enqueue(2);
  assert.deepEqual(started, ['1']);
  clock.advance(601000);
  assert.deepEqual(started, ['1', '2']);
});
