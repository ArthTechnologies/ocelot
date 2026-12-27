const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const http = require('http');
const express = require('express');
const crypto = require('crypto');
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;
const { classify, createGeyserCompat } = require('../scripts/geyserCompat.js');
const root = path.resolve(__dirname, '..');
const quiet = { log() {}, error() {}, warn() {} };

function inTemp(fn) {
  return async () => {
    const cwd = process.cwd(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'geyser-compat-'));
    process.chdir(tmp);
    fs.mkdirSync('assets/jars', { recursive: true }); fs.mkdirSync('logs'); fs.mkdirSync('servers'); fs.mkdirSync('accounts');
    try { await fn(); } finally { process.chdir(cwd); fs.rmSync(tmp, { recursive: true, force: true }); }
  };
}
const stamp = (build) => `geyser-spigot-${Buffer.from(`${build}:2026-09-25T13:54:24.209Z`).toString('base64')}.jar`;

test('console lines are read as Geyser started, failed, or nothing', () => {
  assert.equal(classify('[13:01:02 INFO]: [Geyser-Spigot] Started Geyser on UDP port 11005'), 'ready');
  assert.equal(classify('[13:01:02 ERROR]: Error occurred while enabling Geyser-Spigot v2.11.3-SNAPSHOT (Is it up to date?)'), 'notready');
  assert.equal(classify("[13:01:02 ERROR]: Could not load 'plugins/cx_geyser-spigot_Geyser.jar' in folder 'plugins'"), 'notready');
  assert.equal(classify('[13:01:02 INFO]: Done (4.2s)! For help, type "help"'), null);
  assert.equal(classify('[13:01:02 INFO]: [Geyser-Spigot] Disabling Geyser-Spigot'), null, 'a normal shutdown says nothing either way');
});

test('the first verdict of each boot is stored per software, version and Geyser build', inTemp(() => {
  fs.writeFileSync('assets/jars/' + stamp(1247), '');
  const compat = createGeyserCompat();
  const paper = { software: 'paper', version: '26.3' };
  compat.startBoot(1);
  assert.equal(compat.observe(1, paper, 'Error occurred while enabling Geyser-Spigot v2.11.3'), 'notready');
  assert.equal(compat.observe(1, paper, 'Started Geyser on UDP port'), null, 'later lines of the same boot are ignored');
  assert.deepEqual(compat.lookup('paper', '26.3'), { build: '1247', status: 'notready' });

  compat.startBoot(1); // the next boot gets its own verdict
  assert.equal(compat.observe(1, paper, 'Started Geyser on UDP port'), 'ready');
  assert.deepEqual(compat.lookup('Paper', '26.3*beta'), { build: '1247', status: 'ready' });
  const log = JSON.parse(fs.readFileSync('logs/geyserCompat.json', 'utf8'));
  assert.equal(log['paper-26.3']['1247'].status, 'ready');
}));

test('other versions, a newer Geyser build and non-Paper servers stay unknown', inTemp(() => {
  fs.writeFileSync('assets/jars/' + stamp(1247), '');
  const compat = createGeyserCompat();
  compat.startBoot(2);
  compat.observe(2, { software: 'paper', version: '26.2' }, 'Started Geyser on UDP port');
  assert.equal(compat.lookup('paper', '26.3').status, 'unknown');
  compat.startBoot(3);
  assert.equal(compat.observe(3, { software: 'fabric', version: '26.3' }, 'Started Geyser on UDP port'), null);
  assert.equal(compat.lookup('fabric', '26.3').status, 'unknown');

  fs.renameSync('assets/jars/' + stamp(1247), 'assets/jars/' + stamp(1250)); // scraper picked up a new build
  assert.deepEqual(compat.lookup('paper', '26.2'), { build: '1250', status: 'unknown' });

  fs.rmSync('assets/jars/' + stamp(1250));
  compat.startBoot(2);
  assert.equal(compat.observe(2, { software: 'paper', version: '26.2' }, 'Started Geyser on UDP port'), null, 'nothing recorded without a known build');
}));

// The real routes/info.js, with only its heavy dependencies stubbed.
test('GET /info/geyser answers with the recorded status', inTemp(async () => {
  fs.writeFileSync('assets/jars/' + stamp(1247), '');
  fs.writeFileSync('logs/geyserCompat.json', JSON.stringify({ 'paper-26.3': { 1247: { status: 'notready', at: 'x' } } }));
  fs.writeFileSync('config.txt', 'mode=user\nstripeKey=unused\n');
  const absolute = path.join(root, 'routes/info.js');
  const localRequire = require('module').createRequire(absolute);
  const sandbox = { module: { exports: {} }, console: quiet, Buffer, URL, process, setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval() {},
    require(name) {
      if (name === 'stripe') return () => ({});
      if (name.endsWith('/stripeClient.js')) return { createStripe: () => ({}) };
      if (name.endsWith('scripts/utils.js')) return { getConfig: () => ({ mode: 'user' }), readJSON: () => ({}), writeJSON() {} };
      if (name.includes('/scripts/') && !name.endsWith('geyserCompat.js')) return {};
      return localRequire(name);
    } };
  vm.runInNewContext(fs.readFileSync(absolute, 'utf8'), sandbox, { filename: absolute });
  const app = express(); app.use('/info', sandbox.module.exports);
  const server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/info/geyser`;
  try {
    assert.deepEqual(await (await fetch(base + '?software=paper&version=26.3')).json(), { build: '1247', status: 'notready' });
    assert.deepEqual(await (await fetch(base + '?software=paper&version=26.2')).json(), { build: '1247', status: 'unknown' });
    assert.equal((await fetch(base + '?software=paper&version=../x')).status, 400);
  } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
}));

test('recognizes the exact Geyser-Spigot initialization line but not generic or misleading output', () => {
  const line='[15:20:58 INFO]: [Geyser-Spigot] Done (1.842s)! Run /geyser help for help!';
  assert.equal(classify(line),'ready');
  assert.equal(classify('[15:20:58 INFO]: [Geyser-Spigot] Done (1,842s)! Run /geyser help for help!'),'ready');
  for (const text of [
    '[15:20:58 INFO]: Done (1.842s)! For help, type "help"',
    '[15:20:58 INFO]: Done (1.842s)! Run /geyser help for help!',
    '[Geyser-Spigot] Done (1.842s)! Run /geyser help',
    '[Geyser-Spigot] Done (1.842s)! Run /geyser help for help! failed',
    'Error: [Geyser-Spigot] Done (1.842s)! Run /geyser help for help!',
    '[15:20:58 ERROR]: [Geyser-Spigot] Done (1.842s)! Run /geyser help for help!',
    '[15:20:58 WARN]: [Geyser-Spigot] Done (1.842s)! Run /geyser help for help!',
    '[chat] Failed to start Geyser on my other server',
  ]) assert.equal(classify(text),null,text);
  assert.equal(classify('[Geyser-Spigot] Failed to start Geyser on 0.0.0.0:19132\n'+line),'notready');
});

test('full new line survives chunk boundaries, rejects partial lines and resets at the next boot', inTemp(() => {
  fs.writeFileSync('assets/jars/'+stamp(1312),'');
  const compat=createGeyserCompat(),server={software:'paper',version:'26.3'};
  const line='[15:20:58 INFO]: [Geyser-Spigot] Done (1.842s)! Run /geyser help for help!';
  compat.startBoot('1');
  for(const part of [line.slice(0,20),line.slice(20,55),line.slice(55)]) assert.equal(compat.observe('1',server,part),null);
  assert.equal(compat.lookup('paper','26.3').status,'unknown');
  assert.equal(compat.observe('1',server,'\n'),'ready');
  assert.deepEqual(compat.lookup('paper','26.3'),{build:'1312',status:'ready'});
  compat.startBoot('1');
  assert.equal(compat.observe('1',server,'[Geyser-Spigot] Done (1.842s)! Run /geyser help for help! failed\n'),null);
  assert.equal(compat.observe('1',server,'[Geyser-Spigot] Failed to start Geyser on 0.0.0.0:19132\n'+line+'\n'),'notready');
  assert.equal(compat.lookup('paper','26.3').status,'notready');
}));

test('truncated or oversized lines cannot turn a suffix into a ready verdict', inTemp(() => {
  fs.writeFileSync('assets/jars/'+stamp(1312),'');
  const compat=createGeyserCompat(),server={software:'paper',version:'26.3'};
  compat.startBoot('1');
  assert.equal(compat.observe('1',server,'x'.repeat(9000)),null);
  assert.equal(compat.observe('1',server,'[Geyser-Spigot] Done (1s)! Run /geyser help for help!\n'),null);
  assert.equal(compat.lookup('paper','26.3').status,'unknown');
  assert.equal(compat.observe('1',server,'[Geyser-Spigot] Done (1s)! Run /geyser help for help!\n'),'ready');
}));
