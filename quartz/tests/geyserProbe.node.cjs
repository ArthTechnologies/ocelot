const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createGeyserCompat } = require('../scripts/geyserCompat');
const { createGeyserProbe, createProbeAction, removeContainer } = require('../scripts/geyserProbe');
const { createStaffClone } = require('../scripts/staffClone');
const isolated = require('../scripts/staffCloneSlots');
const bootSource = fs.readFileSync(path.join(__dirname, '../scripts/bootCheck.js'), 'utf8');
const stamp = build => `geyser-spigot-${Buffer.from(`${build}:2026-10-11`).toString('base64')}.jar`;
function fixture(options = {}) {
  const config = { dockerMode: 'true', idOffset: '1000', maxServers: '32' };
  const compat = createGeyserCompat();
  const readJSON = file => { try { return JSON.parse(fs.readFileSync(file)); } catch (_) { return {}; } };
  const slots = createStaffClone({ getConfig: () => config, readJSON, writeJSON() {}, getState: () => 'false', checkerIds: () => [50000] });
  const boots = [];
  const removed = [];
  const mc = { run(id) {
    const server = readJSON(`servers/${id}/server.json`);
    boots.push(server);
    compat.startBoot(id);
    if (options.line) compat.observe(id, server, options.line);
    if (options.tamper) fs.writeFileSync(`servers/${id}/.geyser-probe`, 'foreign');
  }, waitForBootOutcome: async () => ({ status: options.outcome || 'online' }) };
  const sandbox = { module: { exports: {} }, require: () => mc, Date, Map };
  vm.runInNewContext(bootSource, sandbox);
  const bootCheck = sandbox.module.exports;
  const engine = createGeyserProbe({ slots, compat, bootCheck, getConfig: () => config, getState: () => 'false',
    removeContainer: async id => { if (options.cleanupFail) throw new Error('Docker unavailable'); removed.push(id); },
    sleep: async () => {}, statfs: () => ({ bavail: 10e9, bsize: 1 }) });
  return { engine, compat, boots, removed, slots, config };
}
function temp(fn) {
  return async () => {
    const cwd = process.cwd(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'geyser-probe-'));
    process.chdir(dir);
    try {
      for (const dir of ['servers', 'accounts', 'logs', 'assets/jars']) fs.mkdirSync(dir, { recursive: true });
      for (const jar of [stamp(123), 'paper-26.3-beta.jar', 'floodgate-spigot.jar']) fs.writeFileSync(`assets/jars/${jar}`, '');
      await fn();
    } finally { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); }
  };
}
const args = { software: 'paper', version: '26.3' };
for (const [line, verdict] of [['Started Geyser on UDP port 61000', 'ready'], ['Error occurred while enabling Geyser', 'notready']]) {
  test(`a fresh isolated boot records ${verdict} and cleans up`, temp(async () => {
    const { engine, compat, boots, removed } = fixture({ line });
    assert.equal(compat.lookup('paper', '26.3').status, 'unknown');
    const result = engine.start(args);
    assert.equal(result.ok, true);
    assert.equal(isolated.countCapacityServers(fs), 0, 'probe is not customer capacity');
    assert.equal(engine.preflight(args).ok, false, 'one probe at a time');
    await result.job.completion;
    assert.equal(compat.lookup('paper', '26.3').status, verdict);
    assert.equal(JSON.parse(fs.readFileSync('logs/geyserCompat.json'))['paper-26.3']['123'].status, verdict);
    assert.equal(boots[0].adminServer, true);
    assert.equal(boots[0].accountId, undefined);
    assert.equal(boots[0].productID, undefined);
    assert.equal(boots[0].ramOverrideGB, 2);
    assert.equal(isolated.isIsolatedSlot(boots[0]), true);
    assert.equal(isolated.keepsOwnPorts(boots[0]), false);
    assert.equal(removed.length, 1);
    assert.equal(fs.existsSync(`servers/${result.job.serverId}`), false);
    assert.equal(engine.list()[0].cleanedUp, true);
    assert.equal(engine.hasActiveJobs(), false);
    assert.equal(engine.preflight(args).ok, false, 'known combo needs no probe');
  }));
}
test('a boot timeout produces no invented verdict and still cleans up', temp(async () => {
  const { engine, compat } = fixture({ outcome: 'timed_out' });
  const result = engine.start(args); await result.job.completion;
  assert.equal(compat.lookup('paper', '26.3').status, 'unknown');
  assert.equal(engine.list()[0].outcome.status, 'timed_out');
  assert.equal(engine.list()[0].cleanedUp, true);
}));
test('invalid combos, missing jars and customer reservations are refused or skipped', temp(async () => {
  const { engine, slots } = fixture();
  assert.equal(engine.preflight({ software: 'paper', version: '../26.3' }).ok, false);
  assert.equal(engine.preflight({ software: 'fabric', version: '26.3' }).ok, false);
  assert.equal(engine.preflight({ software: 'paper', version: '26.2' }).ok, false);
  fs.writeFileSync('accounts/customer.json', JSON.stringify({ servers: ['51000'] }));
  assert.equal(slots.peekFreeSlot().id, 51001);
  fs.mkdirSync('servers/51001');
  assert.equal(slots.peekFreeSlot().id, 51002);
  fs.unlinkSync('assets/jars/floodgate-spigot.jar');
  assert.equal(engine.preflight(args).ok, false);
}));
test('changed ownership prevents cleanup from touching the container or folder', temp(async () => {
  const { engine, removed } = fixture({ tamper: true, outcome: 'timed_out' });
  const result = engine.start(args); await result.job.completion;
  assert.equal(engine.list()[0].status, 'cleanup_failed');
  assert.equal(removed.length, 0);
  assert.equal(fs.existsSync(`servers/${result.job.serverId}`), true);
  assert.equal(engine.hasActiveJobs(), true);
}));
test('restart recovery removes only marked probe slots and preserves foreign folders', temp(async () => {
  const first = fixture({ cleanupFail: true, outcome: 'timed_out' });
  const result = first.engine.start(args); await result.job.completion;
  fs.mkdirSync('servers/51001');
  fs.writeFileSync('servers/51001/server.json', JSON.stringify({ name: 'customer' }));
  const second = fixture(); await second.engine.recover();
  assert.equal(fs.existsSync(`servers/${result.job.serverId}`), false);
  assert.equal(fs.existsSync('servers/51001/server.json'), true);
  assert.equal(second.engine.list()[0].status, 'interrupted');
  assert.equal(second.engine.list()[0].cleanedUp, true);
}));
test('named container cleanup checks the server mount before stop and remove', temp(async () => {
  const calls = [];
  await removeContainer('51000', async argv => {
    calls.push(argv);
    return argv[0] === 'inspect' ? JSON.stringify([{ Mounts: [{ Source: path.resolve('servers/51000'), Destination: '/server' }] }]) : '';
  });
  assert.deepEqual(calls.map(c => c[0]), ['inspect', 'stop', 'rm']);
  await assert.rejects(removeContainer('51000', async () => JSON.stringify([{ Mounts: [{ Source: '/foreign', Destination: '/server' }] }])), /foreign mount/);
}));
test('probe action requires approval and reports background progress', temp(async () => {
  const { engine } = fixture({ outcome: 'timed_out' });
  const action = createProbeAction(() => engine);
  assert.equal(action.lowRisk, undefined);
  assert.equal(action.mcpName, undefined);
  const result = action.execute(args);
  assert.match(result.jobId, /^geyser_/);
  while (engine.hasActiveJobs()) await new Promise(resolve => setImmediate(resolve));
  assert.equal(engine.list()[0].cleanedUp, true);
}));

test('failed recovery keeps probes and refresh blocked until cleanup succeeds', temp(async () => {
  const first = fixture({ cleanupFail: true, outcome: 'timed_out' });
  const result = first.engine.start(args); await result.job.completion;
  await first.engine.recover();
  assert.equal(first.engine.hasActiveJobs(), true);
  assert.equal(first.engine.preflight(args).ok, false);
  const second = fixture(); await second.engine.recover();
  assert.equal(second.engine.hasActiveJobs(), false);
  assert.equal(second.engine.preflight(args).ok, true);
}));
