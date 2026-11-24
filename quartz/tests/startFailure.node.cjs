const { test } = require('node:test');
const assert = require('node:assert/strict');
const sf = require('../scripts/startFailure.js');

const DEFAULTS = '-Xms2G -Xmx4G -XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200 -Dusing.aikars.flags=https://mcflags.emc.gs';

test('validator accepts normal flags', () => {
  assert.deepEqual(sf.validateStartupFlags(DEFAULTS, { maxRamGB: 4 }), { ok: true });
  assert.deepEqual(sf.validateStartupFlags('-Xmx4096M', { maxRamGB: 4 }), { ok: true });
  assert.deepEqual(sf.validateStartupFlags('-Xmx4g -Xms512m'), { ok: true });
});

test('validator rejects heap flag case typos and suggests the fix', () => {
  for (const bad of ['-XmX4G', '-xmx4g', '-XMX4G']) {
    const r = sf.validateStartupFlags(bad);
    assert.equal(r.ok, false, bad);
    assert.match(r.msg, /Did you mean -Xmx4G\?/, bad);
  }
  const r = sf.validateStartupFlags('-xMs2g');
  assert.match(r.msg, /Did you mean -Xms2G\?/);
});

test('validator rejects Xms larger than Xmx', () => {
  const r = sf.validateStartupFlags('-Xms6G -Xmx4G');
  assert.equal(r.ok, false);
  assert.match(r.msg, /-Xms6G is larger than -Xmx4G/);
});

test('validator rejects Xmx above the plan only when a plan is given', () => {
  const r = sf.validateStartupFlags('-Xmx8G', { maxRamGB: 4 });
  assert.equal(r.ok, false);
  assert.match(r.msg, /4 GB/);
  assert.deepEqual(sf.validateStartupFlags('-Xmx8G'), { ok: true });
});

test('validator rejects non-flags, unitless heaps and malformed -XX', () => {
  assert.equal(sf.validateStartupFlags('-Xmx4G nogui').ok, false);
  assert.match(sf.validateStartupFlags('-Xmx4').msg, /Add a unit/);
  assert.equal(sf.validateStartupFlags('-XX:UseG1GC').ok, false);
  assert.equal(sf.validateStartupFlags('-xx:+UseG1GC').ok, false);
});

test('takeContainerId strips the marker and keeps other output', () => {
  const id = 'a'.repeat(64);
  const r = sf.takeContainerId(`[quartz-container] ${id}\nsome error\n`);
  assert.equal(r.id, id);
  assert.equal(r.text, 'some error\n');
  assert.deepEqual(sf.takeContainerId('plain'), { id: null, text: 'plain' });
});

function fakeDocker(status, exitCode, logs) {
  const calls = [];
  const execFile = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'inspect') return { stdout: `${status} ${exitCode}\n`, stderr: '' };
    if (args[0] === 'logs') return { stdout: '', stderr: logs };
    if (args[0] === 'rm') return { stdout: args[1], stderr: '' };
    throw new Error('unexpected');
  };
  return { calls, capture: sf.createStartFailureCapture({ execFile }) };
}

test('capture reads exit code and JVM error, then removes the exited container', async () => {
  const id = 'b'.repeat(64);
  const { calls, capture } = fakeDocker('exited', 1,
    'Unrecognized option: -XmX4G\nError: Could not create the Java Virtual Machine.\nError: A fatal exception has occurred. Program will exit.\n');
  const r = await capture(id, 'You cannot attach to a stopped container, start it first');
  assert.equal(r.exitCode, 1);
  assert.equal(r.message, 'Unrecognized option: -XmX4G');
  assert.equal(r.removed, true);
  assert.deepEqual(calls.map((c) => c[1]), ['inspect', 'logs', 'rm']);
  assert.deepEqual(calls[2], ['docker', 'rm', id]);
});

test('capture never removes a container that is still running', async () => {
  const { calls, capture } = fakeDocker('running', 0, 'Done (3.2s)!');
  const r = await capture('c'.repeat(12), '');
  assert.equal(r.removed, false);
  assert.ok(!calls.some((c) => c[1] === 'rm'));
});

test('capture without a container id falls back to console text and touches nothing', async () => {
  const { calls, capture } = fakeDocker('exited', 1, '');
  const r = await capture(null, 'Error response from daemon: You cannot attach to a stopped container\nError: Invalid heap size\n');
  assert.equal(calls.length, 0);
  assert.equal(r.message, 'Error: Invalid heap size');
  const r2 = await capture('not-an-id; rm -rf /', '');
  assert.equal(calls.length, 0);
  assert.match(r2.message, /exited before it finished starting/);
});

// Simulates run.js: one watchdog tick every 3 minutes, a relaunch whenever it
// says "restart", and each relaunch failing instantly (never reaching "true").
test('watchdog stops after 3 instant start failures and never resets itself', () => {
  const MIN = 60 * 1000;
  let now = 1_700_000_000_000;
  let details = { shouldBeRunning: true, lastState: 'false', failureCount: 0, lastFailure: null, lastSuccess: now - 60 * MIN };
  let failure = { at: now - MIN, exitCode: 1, message: 'Unrecognized option: -XmX4G' };
  let previousState = 'false';
  let restarts = 0;
  let giveUps = 0;
  for (let tick = 0; tick < 200; tick++) { // 10 hours
    const step = sf.watchdogStep(details, { currentState: 'false', previousState, startFailure: failure, now });
    details = step.details;
    if (step.action === 'restart') {
      restarts++;
      failure = { at: now + 6000, exitCode: 1, message: 'Unrecognized option: -XmX4G' };
    }
    if (step.action === 'giveUp') giveUps++;
    now += 3 * MIN;
  }
  assert.equal(restarts, 2); // the first failure plus 2 retries = 3 failed starts
  assert.equal(giveUps, 1);
  assert.equal(details.failureCount, 3);
  assert.equal(details.shouldBeRunning, false);
  assert.equal(details.lastStartFailure.message, 'Unrecognized option: -XmX4G');
});

test('watchdog: a successful run resets the count and clears the failure', () => {
  const now = 1_700_000_000_000;
  const prev = { shouldBeRunning: true, failureCount: 2, lastFailure: now - 1000, lastCountedStartFailure: now - 1000, lastStartFailure: { message: 'x' }, gaveUp: now - 10 };
  const { details, action } = sf.watchdogStep(prev, { currentState: 'true', previousState: 'starting', startFailure: null, now });
  assert.equal(action, 'none');
  assert.equal(details.failureCount, 0);
  assert.equal(details.shouldBeRunning, true);
  assert.equal(details.lastStartFailure, undefined);
  assert.equal(details.gaveUp, undefined);
});

test('watchdog does not count the same start failure twice', () => {
  const now = 1_700_000_000_000;
  const failure = { at: now - 1000, exitCode: 1, message: 'x' };
  let { details } = sf.watchdogStep({ shouldBeRunning: true, failureCount: 0 }, { currentState: 'false', previousState: 'starting', startFailure: failure, now });
  ({ details } = sf.watchdogStep(details, { currentState: 'false', previousState: 'false', startFailure: failure, now: now + 180000 }));
  assert.equal(details.failureCount, 1);
});
