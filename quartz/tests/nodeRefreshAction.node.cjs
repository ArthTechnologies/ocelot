const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { createRefreshAction, responseContext } = require('../scripts/nodeRefreshAction');

function fixture(overrides = {}) {
  const calls = [];
  let responseFinished;
  const runtime = { mc: {}, ftp: {}, config: { dockerMode: true },
    backups: { getProgressSummary: () => ({ cycle: { running: false }, servers: [] }) },
    modpackChecker: { isRunning: () => false }, scraper: { isRunning: () => false } };
  const refresh = { load: () => null,
    preflight: () => calls.push('preflight'), prepare: () => calls.push('prepare') };
  const git = async args => {
    calls.push(args.join(' '));
    if (args[0] === 'symbolic-ref') return 'main';
    if (args[0] === 'status') return '';
    if (args[0] === 'rev-list') return '0';
    if (args.includes('@{upstream}')) return 'origin/main';
    return calls.includes('pull --ff-only') ? 'new-commit' : 'old-commit';
  };
  const action = createRefreshAction({ git, refresh, getRuntime: () => runtime,
    exit: code => calls.push(`exit ${code}`), log: { log() {}, error: (...args) => calls.push(args.join(' ')) }, ...overrides });
  const context = { afterResponse: callback => { responseFinished = callback; } };
  return { calls, runtime, refresh, action, context, finish: () => responseFinished() };
}

test('proposal preflight is read-only; execution pulls and waits for response before checkpoint and exit', async () => {
  const f = fixture();
  const plan = await f.action.preflight();
  assert.equal(plan.ok, true);
  assert.equal(plan.upstream, 'origin/main');
  assert.ok(!f.calls.includes('prepare'));
  assert.ok(!f.calls.includes('pull --ff-only'));
  const result = await f.action.execute({}, f.context);
  assert.equal(result.accepted, true);
  assert.equal(result.done, false);
  assert.equal(result.previousCommit, 'old-commit');
  assert.equal(result.commit, 'new-commit');
  assert.ok(!f.calls.includes('prepare'));
  assert.ok(!f.calls.includes('exit 75'));
  assert.equal((await f.action.preflight()).ok, false, 'duplicate refresh is refused');
  await assert.rejects(f.action.execute({}, f.context), /already in progress/);
  f.finish();
  assert.deepEqual(f.calls.slice(-2), ['prepare', 'exit 75']);
});

test('busy workloads and an existing recovery handoff refuse before pulling', async () => {
  for (const setBusy of [
    f => { f.runtime.scraper.isRunning = () => true; },
    f => { f.runtime.geyserProbe = { hasActiveJobs: () => true }; },
    f => { f.runtime.modpackChecker.isRunning = () => true; },
    f => { f.runtime.backups.getProgressSummary = () => ({ cycle: { running: true }, servers: [] }); },
    f => { f.runtime.backups.getProgressSummary = () => ({ cycle: { running: false }, servers: [{ status: 'in_progress' }] }); },
    f => { f.refresh.load = () => ({ version: 1 }); },
    f => { f.refresh.preflight = () => { throw new Error('Server is installing'); }; },
  ]) {
    const f = fixture();
    setBusy(f);
    assert.equal((await f.action.preflight()).ok, false);
    await assert.rejects(f.action.execute({}, f.context));
    assert.ok(!f.calls.includes('pull --ff-only'));
    assert.ok(!f.calls.includes('prepare'));
  }
});

test('pull failure preserves the current worker and releases the refresh lock', async () => {
  const f = fixture({ git: async args => {
    if (args[0] === 'pull') throw new Error('Cannot fast-forward');
    return args[0] === 'status' ? '' : args[0] === 'rev-list' ? '0' : 'main';
  } });
  await assert.rejects(f.action.execute({}, f.context), /Cannot fast-forward/);
  assert.equal((await f.action.preflight()).ok, true);
  assert.ok(!f.calls.includes('prepare'));
  assert.ok(!f.calls.includes('exit 75'));
  await assert.rejects(f.action.execute({}), /HTTP response handoff/);
});

test('work beginning during the pull or before the response finishes prevents unsafe reload', async () => {
  const f = fixture();
  await f.action.execute({}, f.context);
  f.runtime.scraper.isRunning = () => true;
  f.finish();
  assert.ok(!f.calls.includes('prepare'));
  assert.ok(!f.calls.includes('exit 75'));
  assert.ok(f.calls.some(call => call.includes('reload cancelled after git pull')));
  f.runtime.scraper.isRunning = () => false;
  assert.equal((await f.action.preflight()).ok, true);

  const g = fixture({ git: async args => {
    if (args[0] === 'pull') g.runtime.scraper.isRunning = () => true;
    return args[0] === 'status' ? '' : args[0] === 'rev-list' ? '0' : 'main';
  } });
  await assert.rejects(g.action.execute({}, g.context), /Wait for/);
  assert.ok(!g.calls.includes('prepare'));
});

test('real local Git upstream fast-forwards; dirty, detached, untracked collisions and divergent checkouts refuse', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quartz-pull-'));
  const previousCwd = process.cwd();
  const upstream = path.join(root, 'upstream');
  const checkout = path.join(root, 'node');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  function commit(cwd, value) {
    fs.writeFileSync(path.join(cwd, 'code.txt'), value);
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', value);
  }
  try {
    fs.mkdirSync(upstream);
    git(upstream, 'init', '-b', 'main');
    commit(upstream, 'initial');
    git(root, 'clone', upstream, checkout);
    commit(upstream, 'updated');
    process.chdir(checkout);
    // Use the production Git runner with a local upstream (no network or credentials).
    const f = fixture({ git: undefined });
    assert.equal((await f.action.preflight()).ok, true);
    await f.action.execute({}, f.context);
    assert.equal(fs.readFileSync('code.txt', 'utf8'), 'updated');
    f.finish();
    const g = fixture({ git: undefined });
    fs.writeFileSync('code.txt', 'dirty');
    assert.match((await g.action.preflight()).reason, /local tracked changes/);
    git(checkout, 'restore', 'code.txt');
    git(checkout, 'checkout', '--detach');
    assert.equal((await g.action.preflight()).ok, false);
    git(checkout, 'checkout', 'main');
    fs.writeFileSync(path.join(upstream, 'new.txt'), 'upstream file');
    commit(upstream, 'third');
    fs.writeFileSync('new.txt', 'local untracked file');
    await assert.rejects(g.action.execute({}, g.context), /untracked working tree/);
    assert.equal(fs.readFileSync('new.txt', 'utf8'), 'local untracked file');
    assert.ok(!g.calls.includes('prepare'));
    fs.unlinkSync('new.txt');
    commit(checkout, 'local commit');
    assert.match((await g.action.preflight()).reason, /local commits ahead/);
    await assert.rejects(g.action.execute({}, g.context), /local commits ahead/);
  } finally {
    process.chdir(previousCwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('node refresh is discovered as an approval-only action and uses shared audit/preflight execution', async () => {
  const f = fixture();
  const sandbox = { module: { exports: {} }, console: { log() {}, error() {} }, require: name => {
    if (name === 'fs') return fs;
    if (name === './nodeRefreshAction.js') return { createRefreshAction: () => f.action };
    if (name === './serverVersionAction.js') return { createVersionAction: () => ({}) };
    if (name === './serverStopAction.js') return { createStopAction: () => ({}) };
    if (name === './staleStartKillAction.js') return { createStaleStartKillAction: () => ({}) };
    if (name === './voiceChatPortAction.js') return { createVoicePortAction: () => ({}) };
    if (name === './geyserProbe.js') return require('../scripts/geyserProbe.js');
    if (name === './staffCloneAction.js') return { createCloneAction: () => ({}) };
    return {};
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../scripts/agentActions.js'), 'utf8'), sandbox);
  const registry = sandbox.module.exports;
  const descriptor = registry.descriptors().find(action => action.verb === 'node.refreshCode');
  assert.ok(descriptor);
  assert.equal(descriptor.lowRisk, false);
  assert.equal(descriptor.params.length, 0);
  assert.equal(registry.lowRiskActions().some(action => action.verb === 'node.refreshCode'), false);
  const result = await registry.runAction('node.refreshCode', {}, 'test via Vega', f.context);
  assert.equal(result.status, 200);
  assert.equal(result.body.ran, true);
  assert.equal(result.body.accepted, true);
  assert.equal(result.body.done, false);
  assert.ok(!f.calls.includes('prepare'));
  f.finish();
  assert.deepEqual(f.calls.slice(-2), ['prepare', 'exit 75']);
});

test('HTTP acknowledgment reaches the client before the worker exits for refresh', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quartz-refresh-http-'));
  const entry = path.join(root, 'entry.cjs');
  const modulePath = path.resolve(__dirname, '../scripts/nodeRefreshAction.js');
  fs.writeFileSync(entry, `
    const { createRefreshAction, responseContext } = require(${JSON.stringify(modulePath)});
    const runtime = { mc: {}, ftp: {}, config: {},
      backups: { getProgressSummary: () => ({ cycle: { running: false }, servers: [] }) },
      scraper: { isRunning: () => false }, modpackChecker: { isRunning: () => false } };
    const action = createRefreshAction({ getRuntime: () => runtime,
      git: async args => args[0] === 'status' ? '' : args[0] === 'rev-list' ? '0' : 'main',
      refresh: { load: () => null, preflight() {}, prepare() {} }, log: { log() {} } });
    const server = require('node:http').createServer(async (req, res) => {
      const result = await action.execute({}, responseContext(res));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ...result, padding: 'x'.repeat(50000) }));
    });
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));
  `);
  const child = spawn(process.execPath, [entry], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const timer = setTimeout(() => child.kill(), 10000);
  try {
    const [data] = await once(child.stdout, 'data');
    const response = await fetch(`http://127.0.0.1:${Number(data.toString().trim())}/`);
    const body = await response.json();
    assert.equal(body.accepted, true);
    assert.equal(body.padding.length, 50000);
    const [code] = await exited;
    assert.equal(code, 75, errors);
  } finally {
    clearTimeout(timer);
    child.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('response finish/close triggers a single handoff, including an already disconnected caller', async () => {
  for (const destroyed of [false, true]) {
    const res = new (require('node:events').EventEmitter)();
    res.destroyed = destroyed;
    let calls = 0;
    responseContext(res).afterResponse(() => { calls++; });
    assert.equal(calls, 0);
    res.emit('finish');
    res.emit('close');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
  }
});
