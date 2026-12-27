const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createGeyserCompat } = require('../scripts/geyserCompat');
const { createGeyserProbe, createProbeAction, removeContainer, registerSchedule, dockerRunArgs } = require('../scripts/geyserProbe');
const { createRefreshAction } = require('../scripts/nodeRefreshAction');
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
  }, waitForBootOutcome: options.waitForBootOutcome || (async () => ({ status: options.outcome || 'online' })) };
  const sandbox = { module: { exports: {} }, require: () => mc, Date, Map };
  vm.runInNewContext(bootSource, sandbox);
  const bootCheck = sandbox.module.exports;
  const engine = createGeyserProbe({ slots, compat, bootCheck, getConfig: () => config, getState: () => 'false',
    docker: options.docker, removeContainer: options.docker ? undefined : async id => { if (options.cleanupFail) throw new Error('Docker unavailable'); removed.push(id); },
    inspectContainer: options.inspectContainer,
    ...(options.deps || {}), scheduleRecovery: options.scheduleRecovery, sleep: async () => {}, statfs: () => ({ bavail: 10e9, bsize: 1 }) });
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
for (const [line, verdict] of [['Started Geyser on UDP port 61000', 'ready'], ['[15:20:58 INFO]: [Geyser-Spigot] Done (1.842s)! Run /geyser help for help!\n', 'ready'], ['Error occurred while enabling Geyser', 'notready']]) {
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

for (const status of ['running', 'cleanup_failed']) {
  test(`orphan ${status} record is cleared only when slot and container are absent`, temp(async () => {
    const job = { jobId: 'geyser_51000_123', serverId: '51000', status, cleanedUp: false, error: 'old error' };
    fs.writeFileSync('logs/geyserProbes.json', JSON.stringify([job]));
    const calls = [], { engine } = fixture({ inspectContainer: async id => { calls.push(id); return null; } });
    await engine.recover();
    assert.ok(calls.length >= 1 && calls.every(id => id === '51000'));
    assert.equal(engine.hasActiveJobs(), false);
    assert.equal(engine.list()[0].status, 'interrupted');
    assert.equal(engine.list()[0].cleanedUp, true);
    assert.equal(engine.list()[0].error, undefined);
    const runtime = { mc: {}, ftp: {}, config: {}, geyserProbe: engine, backups: { getProgressSummary: () => ({ cycle: { running: false }, servers: [] }) }, modpackChecker: { isRunning: () => false }, scraper: { isRunning: () => false } };
    const refresh = createRefreshAction({ getRuntime: () => runtime, refresh: { load: () => null, preflight() {} }, git: async args => args[0] === 'status' ? '' : args[0] === 'rev-list' ? '0' : 'main' });
    assert.equal((await refresh.preflight()).ok, true);
  }));
}
test('orphan container and Docker errors keep recovery blocked without removal', temp(async () => {
  const calls = [];
  for (const inspectContainer of [async () => JSON.stringify([{ Mounts: [{ Source: '/foreign', Destination: '/server' }] }]), async () => { throw new Error('Docker unavailable'); }]) {
    fs.writeFileSync('logs/geyserProbes.json', JSON.stringify([{ jobId: 'geyser_51000_123', serverId: '51000', status: 'cleanup_failed', cleanedUp: false }]));
    const { engine } = fixture({ inspectContainer, docker: async a => { if (a[0] === 'inspect') return inspectContainer(); calls.push(a[0]); return ''; } });
    await engine.recover();
    assert.equal(engine.hasActiveJobs(), true);
    assert.equal(engine.list()[0].cleanedUp, false);
    assert.match(engine.list()[0].error, /foreign mount|container still exists|Docker unavailable/);
    assert.deepEqual(calls, [], 'no stop/rm issued');
  }
}));
test('a slot appearing during container inspection is never removed or declared clean', temp(async () => {
  fs.writeFileSync('logs/geyserProbes.json', JSON.stringify([{ jobId: 'geyser_51000_123', serverId: '51000', status: 'running', cleanedUp: false }]));
  const { engine, removed } = fixture({ inspectContainer: async () => { fs.mkdirSync('servers/51000'); fs.writeFileSync('servers/51000/server.json', 'customer'); return null; } });
  await engine.recover();
  assert.equal(engine.hasActiveJobs(), true);
  assert.match(engine.list()[0].error, /appeared/);
  assert.equal(fs.readFileSync('servers/51000/server.json', 'utf8'), 'customer');
  assert.deepEqual(removed, []);
}));
test('a running probe is not inspected or reconciled during recovery', temp(async () => {
  let finish, inspected = 0;
  const { engine } = fixture({ waitForBootOutcome: () => new Promise(resolve => { finish = resolve; }), inspectContainer: async () => { inspected++; return null; } });
  const result = engine.start(args);
  await engine.recover();
  assert.equal(engine.hasActiveJobs(), true);
  assert.equal(inspected, 0);
  assert.equal(engine.list()[0].status, 'running');
  finish({ status: 'timed_out' }); await result.job.completion;
  assert.equal(engine.list()[0].cleanedUp, true);
}));
test('an invalid orphan record stays blocked without Docker inspection', temp(async () => {
  fs.writeFileSync('logs/geyserProbes.json', JSON.stringify([{ jobId: 'geyser_51000_123', serverId: '../51000', status: 'running', cleanedUp: false }]));
  let inspected = 0;
  const { engine } = fixture({ inspectContainer: async () => { inspected++; return null; } });
  await engine.recover();
  assert.equal(engine.hasActiveJobs(), true);
  assert.equal(inspected, 0);
  assert.match(engine.list()[0].error, /Invalid probe record/);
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
test('container cleanup forces removal after stop failure and verifies absence', temp(async () => {
  const calls = [], id = 'a'.repeat(64);
  await removeContainer('51000', async argv => {
    calls.push(argv);
    if (argv[0] === 'inspect') return calls.length === 1 ? JSON.stringify([{ Id: id, Mounts: [{ Source: path.resolve('servers/51000'), Destination: '/server' }] }]) : null;
    if (argv[0] === 'stop') throw new Error('stop timed out');
    return '';
  });
  assert.deepEqual(calls.map(c => c[0]), ['inspect', 'stop', 'rm', 'inspect']);
  assert.equal(calls[2][2], id);
}));
test('foreign mounts and changed ownership are never force removed', temp(async () => {
  const id = 'b'.repeat(64), calls = [];
  await assert.rejects(removeContainer('51000', async argv => { calls.push(argv); return JSON.stringify([{ Id: id, Mounts: [{ Source: '/foreign', Destination: '/server' }] }]); }), /foreign mount/);
  assert.equal(calls.length, 1);
  let owned = true;
  await assert.rejects(removeContainer('51000', async argv => {
    if (argv[0] === 'inspect') return JSON.stringify([{ Id: id, Mounts: [{ Source: path.resolve('servers/51000'), Destination: '/server' }] }]);
    owned = false; throw new Error('stop failed');
  }, () => owned), /ownership changed/);
}));
test('force failure and unverified removal retain useful errors', temp(async () => {
  const id = 'c'.repeat(64), info = JSON.stringify([{ Id: id, Mounts: [{ Source: path.resolve('servers/51000'), Destination: '/server' }] }]);
  await assert.rejects(removeContainer('51000', async argv => {
    if (argv[0] === 'inspect') return info;
    throw new Error(argv[0] === 'stop' ? 'stop failed' : 'remove denied');
  }), /remove denied.*stop failed/);
  await assert.rejects(removeContainer('51000', async argv => argv[0] === 'inspect' ? info : ''), /still exists/);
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

test('the scheduled function creates its cron once and automatically probes unknown cached combos with cleanup', temp(async () => {
  for (const jar of ['paper-26.2-beta.jar', 'paper-26.2-release.jar', 'spigot-1.21.1.jar', 'vanilla-27.0.jar']) {
    fs.writeFileSync(`assets/jars/${jar}`, '');
  }
  const { engine, compat, boots, removed } = fixture({ line: 'Started Geyser on UDP port' });
  compat.startBoot('existing');
  compat.observe('existing', { software: 'paper', version: '26.3' }, 'Started Geyser on UDP port');
  const tasks = [], functions = {};
  const schedules = { registerFunction: (name, fn) => { functions[name] = fn; },
    readSchedules: () => ({ systemTasks: tasks }),
    createSystemTask: (id, title, type, cron, command) => tasks.push({ type, cron, command }) };
  registerSchedule(schedules, () => engine);
  registerSchedule(schedules, () => engine);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].cron, '45 */2 * * *');
  assert.equal(tasks[0].command, 'probeGeyserCompat');
  const result = await functions.probeGeyserCompat(); // no agent action or approval API
  assert.equal(result.started, 2);
  assert.deepEqual(boots.map(server => `${server.software}-${server.version}`), ['paper-26.2', 'spigot-1.21.1']);
  assert.equal(compat.lookup('paper', '26.2').status, 'ready');
  assert.equal(compat.lookup('spigot', '1.21.1').status, 'ready');
  assert.equal(removed.length, 2);
  assert.deepEqual(fs.readdirSync('servers'), []);
  assert.equal(engine.list().every(job => job.cleanedUp), true);
}));

test('two probes per cycle rotate past unknown attempts across restarts and reset for a new build', temp(async () => {
  for (const version of ['26.2', '26.1', '26.0']) fs.writeFileSync(`assets/jars/paper-${version}-beta.jar`, '');
  const first = fixture({ outcome: 'timed_out' });
  assert.equal((await first.engine.scan()).started, 2);
  assert.deepEqual(first.boots.map(server => server.version), ['26.3', '26.2']);
  const second = fixture({ outcome: 'timed_out' });
  assert.equal((await second.engine.scan()).started, 2);
  assert.deepEqual(second.boots.map(server => server.version), ['26.1', '26.0']);
  assert.equal(second.compat.lookup('paper', '26.1').status, 'unknown');
  fs.renameSync(`assets/jars/${stamp(123)}`, `assets/jars/${stamp(124)}`);
  await second.engine.scan();
  assert.deepEqual(second.boots.slice(2).map(server => server.version), ['26.3', '26.2']);
  assert.deepEqual(fs.readdirSync('servers'), []);
}));

test('overlapping automatic scans are skipped while the launched probe is awaited', temp(async () => {
  let finish;
  const { engine, boots } = fixture({ waitForBootOutcome: () => new Promise(resolve => { finish = resolve; }) });
  const pending = engine.scan();
  assert.equal(boots.length, 1);
  assert.equal(engine.hasActiveJobs(), true);
  assert.equal((await engine.scan()).skipped, true);
  finish({ status: 'timed_out' });
  assert.equal((await pending).started, 1);
  assert.equal(engine.hasActiveJobs(), false);
  assert.deepEqual(fs.readdirSync('servers'), []);
}));

test('automatic cycles stop after cleanup fails and refuse further starts', temp(async () => {
  fs.writeFileSync('assets/jars/paper-26.2-beta.jar', '');
  const { engine, boots } = fixture({ outcome: 'timed_out', cleanupFail: true });
  assert.equal((await engine.scan()).started, 1);
  assert.equal(boots.length, 1);
  assert.equal(engine.list()[0].status, 'cleanup_failed');
  assert.equal((await engine.scan()).skipped, true);
  assert.equal(engine.hasActiveJobs(), true);
}));

test('automatic scans skip completed verdicts and cannot bypass resource preflight', temp(async () => {
  const { engine, compat, boots, config } = fixture();
  compat.startBoot('existing');
  compat.observe('existing', args, 'Error occurred while enabling Geyser');
  assert.equal((await engine.scan()).started, 0);
  fs.renameSync(`assets/jars/${stamp(123)}`, `assets/jars/${stamp(124)}`);
  config.dockerMode = 'false';
  assert.equal((await engine.scan()).started, 0);
  assert.equal(boots.length, 0);
  assert.deepEqual(fs.readdirSync('servers'), []);
}));

test('failed cleanup is retried in the same process and unblocks refresh only after success', temp(async () => {
  const pending = [], options = { cleanupFail: true, outcome: 'timed_out', scheduleRecovery: fn => pending.push(fn) };
  const { engine } = fixture(options);
  const result = engine.start(args); await result.job.completion;
  assert.equal(engine.hasActiveJobs(), true);
  const runtime = { mc: {}, ftp: {}, config: {}, geyserProbe: engine, backups: { getProgressSummary: () => ({ cycle: { running: false }, servers: [] }) }, modpackChecker: { isRunning: () => false }, scraper: { isRunning: () => false } };
  const refresh = createRefreshAction({ getRuntime: () => runtime, refresh: { load: () => null, preflight() {} }, git: async args => args[0] === 'status' ? '' : args[0] === 'rev-list' ? '0' : 'main' });
  assert.equal((await refresh.preflight()).ok, false);
  assert.equal(pending.length, 1);
  pending.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(engine.hasActiveJobs(), true);
  assert.equal(pending.length, 1);
  options.cleanupFail = false;
  pending.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(engine.hasActiveJobs(), false);
  assert.equal((await refresh.preflight()).ok, true);
  assert.equal(engine.list()[0].cleanedUp, true);
  assert.equal(engine.list()[0].error, undefined);
  assert.equal(fs.existsSync(`servers/${result.job.serverId}`), false);
}));
test('changed or missing ownership evidence keeps recovery and refresh blocked', temp(async () => {
  const pending = [], options = { cleanupFail: true, outcome: 'timed_out', scheduleRecovery: fn => pending.push(fn) };
  const { engine, removed } = fixture(options);
  const result = engine.start(args); await result.job.completion;
  fs.writeFileSync(`servers/${result.job.serverId}/.geyser-probe`, 'foreign');
  options.cleanupFail = false;
  await engine.recover();
  assert.equal(engine.hasActiveJobs(), true);
  assert.equal(removed.length, 0);
  assert.match(engine.list()[0].error, /ownership changed|not a recorded probe/);
  fs.unlinkSync(`servers/${result.job.serverId}/.geyser-probe`);
  await engine.recover();
  assert.equal(engine.hasActiveJobs(), true);
  assert.equal(removed.length, 0);
}));

// ---- Stale-blocker recovery (missing artifacts, durable ownership, unknown containers) ----
const JOB = 'geyser_51000_123';
const abs = id => path.resolve('servers', String(id));
const inspectJson = (labels, overrides = {}) => JSON.stringify([{ Id: 'a'.repeat(64), Name: '/quartz-geyser-probe-51000',
  Mounts: [{ Source: abs(51000), Destination: '/server' }], Config: { Labels: labels }, ...overrides }]);
function dockerFake(options = {}) {
  const calls = [];
  let exists = options.exists !== false;
  const docker = async a => {
    calls.push(a.join(' '));
    if (options.fail && a[0] === options.fail) throw new Error('Docker unavailable');
    if (a[0] === 'inspect') return exists ? options.inspect : null;
    if (a[0] === 'rm') { exists = false; return ''; }
    return '';
  };
  return { docker, calls };
}
function recordOrphan(status = 'running') {
  fs.writeFileSync('logs/geyserProbes.json', JSON.stringify([{ jobId: JOB, serverId: '51000', status, cleanedUp: false }]));
}
test('new probes carry a durable ownership label and name; other servers get none', () => {
  assert.equal(dockerRunArgs({ geyserProbe: true, geyserProbeJob: JOB }, '51000'), ` --name quartz-geyser-probe-51000 --label quartz.geyser-probe-job=${JOB}`);
  assert.equal(dockerRunArgs({ geyserProbe: true, geyserProbeJob: 'x; rm -rf /' }, '51000'), ' --name quartz-geyser-probe-51000');
  assert.equal(dockerRunArgs({}, '5'), '');
  assert.equal(dockerRunArgs({ geyserProbe: 'true' }, '5'), '');
});
test('start records the job before creating the folder and stamps the probe job id into server.json', temp(async () => {
  const { engine, boots } = fixture();
  const result = engine.start(args);
  const saved = JSON.parse(fs.readFileSync('logs/geyserProbes.json'));
  assert.equal(saved[0].jobId, result.job.jobId);
  await result.job.completion;
  assert.equal(boots[0].geyserProbeJob, result.job.jobId);
}));
test('missing folder plus a labelled stopped orphan container is removed and recorded clean', temp(async () => {
  recordOrphan();
  const d = dockerFake({ inspect: inspectJson({ 'quartz.geyser-probe-job': JOB }) });
  const { engine } = fixture({ docker: d.docker });
  await engine.recover();
  assert.ok(d.calls.some(c => /^rm -f a{64}$/.test(c)), d.calls.join('|'));
  assert.equal(engine.list()[0].status, 'interrupted');
  assert.equal(engine.list()[0].cleanedUp, true);
  assert.equal(engine.hasActiveJobs(), false);
  assert.deepEqual(engine.blockers(), []);
}));
test('a container without the job label (older probe) is left alone with explicit instructions', temp(async () => {
  recordOrphan();
  const d = dockerFake({ inspect: inspectJson({}) });
  const { engine } = fixture({ docker: d.docker });
  await engine.recover();
  assert.ok(!d.calls.some(c => /^(rm|stop)/.test(c)), 'unknown container untouched');
  assert.equal(engine.hasActiveJobs(), true);
  const advice = engine.list()[0].error;
  assert.match(advice, /docker inspect quartz-geyser-probe-51000/);
  assert.match(advice, /exited or created/);
  assert.match(advice, /docker rm quartz-geyser-probe-51000(?![\w-])/);
  assert.doesNotMatch(advice, /rm -f|rm -fv|-v\b|--force|--volumes/ );
  assert.match(advice, /running or you are unsure, leave it/);
  const [blocker] = engine.blockers();
  assert.equal(blocker.status, 'needs_investigation'); assert.equal(blocker.serverId, '51000');
}));
test('a label naming a different job, or a foreign mount, is never removed', temp(async () => {
  for (const inspect of [inspectJson({ 'quartz.geyser-probe-job': 'geyser_51000_999' }), inspectJson({ 'quartz.geyser-probe-job': JOB }, { Mounts: [{ Source: '/foreign', Destination: '/server' }] })]) {
    recordOrphan();
    const d = dockerFake({ inspect });
    const { engine } = fixture({ docker: d.docker });
    await engine.recover();
    assert.ok(!d.calls.some(c => /^(rm|stop)/.test(c)));
    assert.equal(engine.hasActiveJobs(), true);
  }
}));
test('a container whose slot is now owned by an account is never touched', temp(async () => {
  recordOrphan();
  const d = dockerFake({ inspect: inspectJson({ 'quartz.geyser-probe-job': JOB }) });
  const { engine } = fixture({ docker: d.docker, deps: { ownedByAccount: () => true } });
  await engine.recover();
  assert.ok(!d.calls.some(c => /^(rm|stop)/.test(c)));
  assert.equal(engine.blockers()[0].status, 'needs_investigation');
}));
test('a Docker failure is a transient (recovering) blocker, retried and then cleared', temp(async () => {
  recordOrphan();
  const pending = [], opts = { fail: 'inspect', inspect: null };
  const d = dockerFake(opts);
  const { engine } = fixture({ docker: d.docker, scheduleRecovery: fn => pending.push(fn) });
  await engine.recover();
  assert.equal(engine.blockers()[0].status, 'recovering');
  assert.match(engine.blockers()[0].detail, /Docker unavailable/);
  assert.equal(pending.length, 1);
  delete opts.fail;
  await engine.recover();
  assert.equal(engine.hasActiveJobs(), false);
  assert.equal(engine.list()[0].cleanedUp, true);
}));
test('an empty leftover probe folder with no owner is removed; customer files and non-empty folders are not', temp(async () => {
  fs.mkdirSync('servers/51000'); fs.mkdirSync('servers/51001'); fs.writeFileSync('servers/51001/world.dat', 'customer');
  recordOrphan();
  const { engine } = fixture({ inspectContainer: async () => null, deps: { slotContainers: async () => [], ownedByAccount: () => false } });
  await engine.recover();
  assert.equal(fs.existsSync('servers/51000'), false);
  assert.equal(fs.readFileSync('servers/51001/world.dat', 'utf8'), 'customer');
  assert.equal(engine.list()[0].cleanedUp, true);
}));
test('an empty folder is preserved when an account lists it or a container mounts it', temp(async () => {
  for (const deps of [{ ownedByAccount: () => true, slotContainers: async () => [] }, { ownedByAccount: () => false, slotContainers: async () => ['abc'] }]) {
    fs.mkdirSync('servers/51000'); recordOrphan();
    const { engine } = fixture({ inspectContainer: async () => null, deps });
    await engine.recover();
    assert.equal(fs.existsSync('servers/51000'), true);
    assert.equal(engine.list()[0].cleanedUp, false);
    fs.rmdirSync('servers/51000');
  }
}));
test('an unrecorded empty folder is only reclaimed after the grace period and with no staff clone job', temp(async () => {
  fs.mkdirSync('servers/51000');
  const base = { inspectContainer: async () => null };
  let { engine } = fixture({ ...base, deps: { slotContainers: async () => [], ownedByAccount: () => false } });
  await engine.recover();
  assert.equal(fs.existsSync('servers/51000'), true, 'fresh folder may belong to a job just starting');
  const old = new Date(Date.now() - 3600e3); fs.utimesSync('servers/51000', old, old);
  ({ engine } = fixture({ ...base, deps: { slotContainers: async () => [], ownedByAccount: () => false, otherSlotJobs: () => true } }));
  await engine.recover();
  assert.equal(fs.existsSync('servers/51000'), true, 'active clone job may own it');
  ({ engine } = fixture({ ...base, deps: { slotContainers: async () => [], ownedByAccount: () => false } }));
  await engine.recover();
  assert.equal(fs.existsSync('servers/51000'), false);
}));
test('a folder outside the staff range is never reclaimed without a probe record', temp(async () => {
  fs.mkdirSync('servers/7'); const old = new Date(Date.now() - 3600e3); fs.utimesSync('servers/7', old, old);
  const { engine } = fixture({ inspectContainer: async () => null, deps: { slotContainers: async () => [], ownedByAccount: () => false } });
  await engine.recover();
  assert.equal(fs.existsSync('servers/7'), true);
}));
test('unfinished probe records survive the history cap', temp(async () => {
  const history = Array.from({ length: 30 }, (_, i) => ({ jobId: `geyser_51000_${i + 1000}`, serverId: '51000', status: 'done', cleanedUp: true, startedAt: i }));
  fs.writeFileSync('logs/geyserProbes.json', JSON.stringify([{ jobId: JOB, serverId: '51001', status: 'cleanup_failed', cleanedUp: false }, ...history]));
  const { engine } = fixture({ inspectContainer: async () => null });
  const result = engine.start(args); await result.job.completion;
  const saved = JSON.parse(fs.readFileSync('logs/geyserProbes.json'));
  assert.ok(saved.some(r => r.jobId === JOB), 'unfinished record kept');
  assert.ok(saved.length <= 22);
}));
test('a running probe reports an active blocker naming its slot', temp(async () => {
  let finish;
  const { engine } = fixture({ waitForBootOutcome: () => new Promise(resolve => { finish = resolve; }) });
  await engine.recover();
  const result = engine.start(args);
  const [blocker] = engine.blockers();
  assert.equal(blocker.status, 'active'); assert.equal(blocker.serverId, result.job.serverId);
  finish({ status: 'timed_out' }); await result.job.completion;
  assert.deepEqual(engine.blockers(), []);
}));
