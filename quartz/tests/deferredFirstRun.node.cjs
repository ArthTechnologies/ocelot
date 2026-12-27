const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const http = require('http');
const express = require('express');
const crypto = require('crypto');
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;
const root = path.resolve(__dirname, '..');
const quiet = { log() {}, error() {}, warn() {} };

function load(file, overrides = {}) {
  const absolute = path.join(root, file);
  const localRequire = require('module').createRequire(absolute);
  const sandbox = { module: { exports: {} }, console: quiet, Buffer, URL, URLSearchParams,
    process, setTimeout, clearTimeout, setInterval: (fn, ms) => setInterval(fn, ms).unref(), clearInterval, crypto: crypto.webcrypto,
    require(name) {
      if (name in overrides) return overrides[name];
      if (name.endsWith('/utils.js') || name === './utils.js') return overrides.utils;
      if (name.endsWith('/mc.js') || name === './mc.js') return overrides.mc;
      if (name === 'stripe') return () => ({});
      if (name.endsWith('/stripeClient.js')) return { createStripe: () => ({}) };
      if (/\/(ftp|stats|backups|schedules|commands|accountLinking|bootCheck|files)\.js$/.test(name)) return overrides[name] || {};
      if (name.endsWith('/security/rce.js')) return { getFileAccessKey: () => 'key', isSafeStartupFlags: () => true, refreshKeys() {} };
      return localRequire(name);
    } };
  vm.runInNewContext(fs.readFileSync(absolute, 'utf8'), sandbox, { filename: absolute });
  return sandbox.module.exports;
}

// Solo mode needs no account or payment, so this drives the real create route.
test('creating a server saves the create-page choices and does not start it', async () => {
  const cwd = process.cwd(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-first-run-'));
  process.chdir(tmp);
  try {
    for (const dir of ['accounts', 'servers', 'assets', 'logs']) fs.mkdirSync(dir);
    fs.writeFileSync('config.txt', 'mode=solo\nstripeKey=unused\nidOffset=0\nmaxServers=8\nenableVirusScan=false\nnodeName=t\naddress=localhost\n');
    fs.writeFileSync('assets/data.json', JSON.stringify({ numServers: 0 }));
    fs.writeFileSync('accounts/noemail.json', JSON.stringify({ accountId: 'solo', servers: ['7'], email: 'noemail', freeServers: 0 }));
    const utils = load('scripts/utils.js');
    const runs = [];
    const mc = { run: (...args) => runs.push(args), getState: () => 'false', checkServer: () => ({ state: 'false' }) };
    const router = load('routes/server/index.js', { utils, mc, './files.js': express.Router(), './terminal.js': express.Router(),
      './settings.js': express.Router(), './proxy.js': express.Router(), './scheduler.js': express.Router(), './access.js': express.Router(),
      '../../scripts/files.js': {}, '../../scripts/schedules.js': { createTask() {} } });
    const app = express(); app.use(express.json()); app.use('/server', router);
    const server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const body = { name: 'My world', software: 'fabric', version: '1.21', addons: ['nullscape'], cmd: ['op me'],
        modpackURL: 'https://example.invalid/pack.zip', modpackID: '123', modpackVersionID: '456' };
      const check = await require('../scripts/serverCreationSurvey').survey({
        id:'7', accountName:'noemail', config:{mode:'solo',maxServers:'8'}, stripe:{}, inputs:body
      });
      assert.equal(check.creation.outcome, 'eligible');
      assert.equal(fs.existsSync('servers/7/server.json'), false, 'survey must not create the server');
      const res = await fetch(`http://127.0.0.1:${server.address().port}/server/new/7`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', username: 'noemail', token: 'x' }, body: JSON.stringify(body) });
      assert.equal(res.status, 202);
      assert.deepEqual(runs, [], 'creating must not call run()');
      const saved = JSON.parse(fs.readFileSync('servers/7/server.json', 'utf8'));
      assert.equal(saved.name, 'My world');
      assert.deepEqual(saved.pendingFirstRun, { software: 'fabric', version: '1.21', addons: ['nullscape'], cmd: ['op me'],
        modpackURL: 'https://example.invalid/pack.zip', modpackID: '123', modpackVersionID: '456' });
    } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  } finally { process.chdir(cwd); fs.rmSync(tmp, { recursive: true, force: true }); }
});

// The exact block run() executes after it reads server.json, sliced out of mc.js.
function firstRunBlock() {
  const source = fs.readFileSync(path.join(root, 'scripts/mc.js'), 'utf8');
  const start = source.indexOf('// A server that was created but never started');
  const end = source.indexOf('// i isNew is undefined');
  assert.ok(start > 0 && end > start, 'first-run block found in mc.js');
  return source.slice(start, end);
}
function applyFirstRun(server, args) {
  const writes = [];
  const sandbox = { server, id: '7', writes, software: undefined, version: undefined, addons: undefined, cmd: undefined,
    modpackURL: undefined, modpackID: undefined, modpackVersionID: undefined, isNew: false, ...args,
    writeJSON: (file, data) => writes.push([file, JSON.parse(JSON.stringify(data))]) };
  vm.runInNewContext(`${firstRunBlock()}\nthis.out = { software, version, addons, cmd, modpackURL, modpackID, modpackVersionID, isNew };`, sandbox);
  return { ...sandbox.out, writes };
}

test('the first start applies the saved choices as a new install, once; later starts are ordinary', () => {
  const pending = { software: 'fabric', version: '1.21', addons: ['x'], cmd: ['op me'], modpackURL: 'u', modpackID: '1', modpackVersionID: '2' };
  const server = { name: 'n', software: 'fabric', version: '1.21', pendingFirstRun: pending };
  // What the Start button, the watchdog and restart all pass: no arguments, isNew=false.
  const first = applyFirstRun(server, { software: undefined, version: undefined, addons: undefined, cmd: undefined,
    modpackURL: undefined, modpackID: undefined, modpackVersionID: undefined, isNew: false });
  assert.equal(first.isNew, true);
  assert.deepEqual({ ...first, writes: undefined, isNew: undefined }, { ...pending, writes: undefined, isNew: undefined });
  assert.equal(first.writes.length, 1);
  assert.equal(first.writes[0][0], 'servers/7/server.json');
  assert.equal('pendingFirstRun' in first.writes[0][1], false, 'the marker is cleared so the next start is ordinary');
  assert.equal(first.writes[0][1].name, 'n', 'the rest of server.json is kept');

  const later = applyFirstRun({ name: 'n', software: 'fabric', version: '1.21' }, { software: undefined, isNew: false });
  assert.equal(later.isNew, false);
  assert.equal(later.writes.length, 0);
});

test('an explicit new-server run (modpack checker) and servers with no marker are untouched', () => {
  const checker = applyFirstRun({ modpackCheck: true }, { software: 'forge', version: '1.20.1', isNew: true });
  assert.equal(checker.isNew, true);
  assert.equal(checker.software, 'forge');
  assert.equal(checker.writes.length, 0);
});

test('a never-started server gets no auto-restart record and is not restarted', () => {
  const runSource = fs.readFileSync(path.join(root, 'run.js'), 'utf8');
  const fn = runSource.match(/function getServerStates\(\) \{[\s\S]*?\n\}\n/)[0];
  const cwd = process.cwd(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-watchdog-'));
  process.chdir(tmp);
  try {
    fs.mkdirSync('servers/7', { recursive: true });
    fs.writeFileSync('servers/7/server.json', JSON.stringify({ name: 'new', pendingFirstRun: { software: 'fabric' } }));
    let db = { serverStates: [], serverStateDetails: {} };
    const runs = []; const timers = []; let now = Date.parse('2026-10-03T00:00:00Z');
    const sandbox = {
      readJSON: (p) => (p.startsWith('servers/') ? JSON.parse(fs.readFileSync(p, 'utf8')) : JSON.parse(JSON.stringify(db))),
      writeJSON: (p, d) => { db = JSON.parse(JSON.stringify(d)); },
      fs, console: quiet, Date: { now: () => now }, isIsolatedSlot: () => false,
      setTimeout: (cb, ms) => timers.push({ at: now + ms, cb }),
      f: { getState: () => 'false', getLastStartFailure: () => null, run: (id) => runs.push(String(id)) },
      startFailure: require('../scripts/startFailure.js'),
      serverStartQueue: { isPending: () => false, enqueue: (id) => timers.push({ at: now + 5000, cb: () => runs.push(String(id)) }) },
    };
    vm.runInNewContext(`${fn}\nthis.tick = getServerStates;`, sandbox);
    for (let i = 0; i < 6; i++) { sandbox.tick(); now += 180000; for (const t of timers.splice(0)) t.cb(); }
    assert.deepEqual(runs, []);
    assert.equal(db.serverStateDetails[7] === undefined || db.serverStateDetails[7].shouldBeRunning === false, true);
  } finally { process.chdir(cwd); fs.rmSync(tmp, { recursive: true, force: true }); }
});
