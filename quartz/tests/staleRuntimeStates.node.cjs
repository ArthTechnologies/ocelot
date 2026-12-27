const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const stale = require('../scripts/staleRuntimeStates');
const { createRefreshAction, runLocalRefresh } = require('../scripts/nodeRefreshAction');

const HEADER = '  sl  local_address rem_address   st\n';
function world(states, extra = {}) {
  const calls = { docker: [], restored: [] };
  const tracked = new Set(extra.tracked || []);
  const mc = {
    peekState: id => states[id] || 'false',
    hasTrackedServerRun: id => tracked.has(id),
    reconcileStaleStopping() {}, restoreStaleStopping() {},
    reconcileStaleRuntime(id) {
      if (!['starting', 'stopping', 'installing'].includes(states[id]) || tracked.has(id)) return null;
      const from = states[id]; states[id] = 'false'; return from;
    },
    restoreStaleRuntime(id, from) { calls.restored.push([id, from]); states[id] = from; return true; },
  };
  const deps = {
    getConfig: () => ({ dockerMode: 'true' }),
    docker: args => { calls.docker.push(args.join(' ')); return extra.docker ? extra.docker(args, states, tracked) : ''; },
    readSocketTable: () => extra.sockets || HEADER,
  };
  return { mc, deps, calls, states, tracked };
}
function temp(fn) {
  return async () => {
    const cwd = process.cwd(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-rt-'));
    process.chdir(dir);
    try { for (const id of ['1', '2', '3']) fs.mkdirSync(`servers/${id}`, { recursive: true }); await fn(); }
    finally { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

test('stale starting/stopping/installing with no evidence of work is reconciled and customer files are untouched', temp(async () => {
  fs.writeFileSync('servers/1/world.dat', 'keep');
  const w = world({ 1: 'starting', 2: 'stopping', 3: 'installing' });
  assert.deepEqual(stale.inspect(w.mc, w.deps).map(item => item.proven), [true, true, true]);
  const result = stale.reconcile(w.mc, w.deps);
  assert.deepEqual(result.reconciled.map(item => item.from).sort(), ['installing', 'starting', 'stopping']);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(w.states, { 1: 'false', 2: 'false', 3: 'false' });
  assert.equal(fs.readFileSync('servers/1/world.dat', 'utf8'), 'keep');
}));
test('online and stopped servers are never touched', temp(async () => {
  const w = world({ 1: 'true', 2: 'false', 3: 'disconnected' });
  assert.deepEqual(stale.inspect(w.mc, w.deps), []);
  assert.deepEqual(stale.reconcile(w.mc, w.deps), { reconciled: [], blockers: [] });
  assert.deepEqual(w.states, { 1: 'true', 2: 'false', 3: 'disconnected' });
}));
test('a tracked run is active and blocks; its state is not cleared', temp(async () => {
  const w = world({ 1: 'starting' }, { tracked: ['1'] });
  const [item] = stale.inspect(w.mc, w.deps);
  assert.equal(item.proven, false); assert.equal(item.status, 'active');
  const result = stale.reconcile(w.mc, w.deps);
  assert.equal(result.blockers.length, 1); assert.equal(w.states[1], 'starting');
}));
test('a running container on the slot or port blocks as active', temp(async () => {
  const w = world({ 2: 'stopping' }, { docker: () => 'abcdef\n' });
  const [item] = stale.inspect(w.mc, w.deps);
  assert.equal(item.status, 'active'); assert.equal(stale.reconcile(w.mc, w.deps).reconciled.length, 0);
  assert.equal(w.states[2], 'stopping');
}));
test('a socket on the game port blocks; unreadable evidence needs investigation', temp(async () => {
  const sock = HEADER + `   0: 00000000:${(10000 + 1).toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 0A\n`;
  let w = world({ 1: 'starting' }, { sockets: sock });
  assert.equal(stale.inspect(w.mc, w.deps)[0].proven, false);
  w = world({ 1: 'starting' }, { docker: () => { throw new Error('docker down'); } });
  const [item] = stale.inspect(w.mc, w.deps);
  assert.equal(item.status, 'needs_investigation');
  assert.equal(stale.reconcile(w.mc, w.deps).reconciled.length, 0); assert.equal(w.states[1], 'starting');
}));
test('work that begins after the state is cleared restores the previous state (race)', temp(async () => {
  const w = world({ 1: 'starting' });
  const original = w.mc.reconcileStaleRuntime;
  w.mc.reconcileStaleRuntime = id => { const from = original(id); w.tracked.add(id); return from; };
  const result = stale.reconcile(w.mc, w.deps);
  assert.equal(result.reconciled.length, 0);
  assert.deepEqual(w.calls.restored, [['1', 'starting']]);
  assert.equal(w.states[1], 'starting');
}));
test('a missing peekState (old runtime) reports nothing instead of throwing', () => {
  assert.deepEqual(stale.inspect({}), []);
});

function runtimeFor(w, probe) {
  return { mc: w.mc, ftp: {}, config: {}, geyserProbe: probe || { hasActiveJobs: () => false },
    backups: { getProgressSummary: () => ({ cycle: { running: false }, servers: [] }) },
    modpackChecker: { isRunning: () => false }, scraper: { isRunning: () => false } };
}
function refreshWith(runtime, w, extra = {}) {
  const preflights = [], exits = [], errors = [];
  const action = createRefreshAction({ getRuntime: () => runtime,
    refresh: { load: () => null, preflight(mc, ftp, config, options) { preflights.push(options || null); if (extra.preflightThrows) throw new Error(extra.preflightThrows); }, prepare() {} },
    staleStates: { inspect: m => stale.inspect(m, w.deps), reconcile: m => stale.reconcile(m, w.deps) },
    git: async a => a[0] === 'status' ? '' : a[0] === 'rev-list' ? '0' : 'main', exit: code => exits.push(code), log: { log() {}, error: (...a) => errors.push(a.join(' ')) } });
  return { action, preflights, exits, errors };
}
test('refresh proposal reports proven-stale servers as non-blocking and stays read-only', temp(async () => {
  const w = world({ 1: 'starting' });
  const { action, preflights } = refreshWith(runtimeFor(w), w);
  const result = await action.preflight();
  assert.equal(result.ok, true);
  assert.deepEqual(result.staleStates, [{ serverId: '1', state: 'starting' }]);
  assert.deepEqual(preflights[0], { skipServers: ['1'] });
  assert.equal(w.states[1], 'starting', 'proposal must not mutate');
}));
test('refresh refusal names each blocker, its server and its status', temp(async () => {
  const w = world({ 1: 'starting', 2: 'stopping' }, { tracked: ['1'] });
  w.deps.docker = () => { throw new Error('x'); };
  const probe = { hasActiveJobs: () => true, blockers: () => [{ kind: 'geyser_probe', serverId: '51000', status: 'recovering', detail: 'Docker is not answering' }] };
  const { action } = refreshWith(runtimeFor(w, probe), w);
  const result = await action.preflight();
  assert.equal(result.ok, false);
  assert.match(result.reason, /\[active\] server_state \(server\/slot 1\)/);
  assert.match(result.reason, /\[needs_investigation\] server_state \(server\/slot 2\)/);
  assert.match(result.reason, /\[recovering\] geyser_probe \(server\/slot 51000\): Docker is not answering/);
  assert.equal(result.blockers.length, 3);
}));
test('execution clears stale states, pulls, and rechecks right before reload', temp(async () => {
  const w = world({ 1: 'installing' });
  const runtime = runtimeFor(w);
  const { action, exits, errors } = refreshWith(runtime, w);
  const after = [];
  const out = await action.execute({}, { afterResponse: fn => after.push(fn) });
  assert.equal(w.states[1], 'false');
  assert.deepEqual(out.clearedStaleStates, [{ serverId: '1', from: 'installing' }]);
  w.states[2] = 'starting'; w.tracked.add('2'); // work begins after the response
  assert.equal(after.length, 1);
  after[0]();
  assert.deepEqual(exits, [], 'reload must not happen');
  assert.match(errors.join(), /Wait for/);
  assert.equal(w.states[2], 'starting');
}));

function local(w, runtime, extra = {}) {
  const log = [], exits = [], prepared = [];
  const refresh = { load: () => extra.handoff || null, preflight() { if (extra.preflightThrows) throw new Error(extra.preflightThrows); },
    prepare() { prepared.push(1); } };
  const run = () => runLocalRefresh({ runtime, refresh, exit: c => exits.push(c), log: { log: m => log.push(m) },
    staleStates: { inspect: m => stale.inspect(m, w.deps), reconcile: m => stale.reconcile(m, w.deps) } });
  return { run, exits, prepared, log };
}
test('stdin refreshCode refuses with the structured blocker list and never snapshots or exits', temp(async () => {
  const w = world({ 1: 'starting' }, { tracked: ['1'] });
  const probe = { hasActiveJobs: () => true, blockers: () => [{ kind: 'geyser_probe', serverId: '51000', status: 'needs_investigation', detail: 'unlabelled container' }] };
  const l = local(w, runtimeFor(w, probe));
  assert.throws(() => l.run(), /\[active\] server_state \(server\/slot 1\)/);
  assert.throws(() => l.run(), /\[needs_investigation\] geyser_probe \(server\/slot 51000\)/);
  assert.deepEqual(l.exits, []); assert.deepEqual(l.prepared, []);
}));
test('stdin refreshCode refuses for each active job kind', temp(async () => {
  const w = world({});
  for (const patch of [{ modpackChecker: { isRunning: () => true } }, { scraper: { isRunning: () => true } },
    { backups: { getProgressSummary: () => ({ cycle: { running: true }, servers: [] }) } },
    { backups: { getProgressSummary: () => ({ cycle: { running: false }, servers: [{ id: 5, status: 'in_progress' }] }) } },
    { staffClone: { hasActiveJobs: () => true } }]) {
    const l = local(w, { ...runtimeFor(w), ...patch });
    assert.throws(() => l.run(), /Wait for 1 blocker/);
    assert.deepEqual(l.exits, []);
  }
}));
test('stdin refreshCode clears proven-stale states, rechecks, snapshots and exits 75 in one step', temp(async () => {
  const w = world({ 1: 'stopping' });
  const l = local(w, runtimeFor(w));
  l.run();
  assert.equal(w.states[1], 'false');
  assert.deepEqual(l.prepared, [1]); assert.deepEqual(l.exits, [75]);
}));
test('stdin refreshCode honours a failed container preflight and a pending handoff', temp(async () => {
  const w = world({});
  let l = local(w, runtimeFor(w), { preflightThrows: 'unexpected container' });
  assert.throws(() => l.run(), /unexpected container/); assert.deepEqual(l.exits, []);
  l = local(w, runtimeFor(w), { handoff: { x: 1 } });
  assert.throws(() => l.run(), /handoff/); assert.deepEqual(l.exits, []);
}));
test('run.js routes the stdin command through the shared gate', () => {
  const source = fs.readFileSync(path.join(__dirname, '../run.js'), 'utf8');
  const block = source.slice(source.indexOf('case "refreshCode":'), source.indexOf('case "help":'));
  assert.match(block, /runLocalRefresh/);
  assert.doesNotMatch(block, /hasActiveJobs|refreshCode\.prepare/);
});
