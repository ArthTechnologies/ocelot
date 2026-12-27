const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { createStaffClone } = require('../scripts/staffClone.js');
const { createCloneAction } = require('../scripts/staffCloneAction.js');
const slots = require('../scripts/staffCloneSlots.js');
const catalog = require('../scripts/agentCatalog.js');

// The MCP SDK calls the Web Crypto global directly, which Node 18 lacks. In
// production routes/mcp.js polyfills it at load, but these tests load that file
// inside a vm context, which would polyfill the vm's global instead.
if (typeof globalThis.crypto === 'undefined') globalThis.crypto = crypto.webcrypto;

const quiet = { log() {}, error() {} };
const readJSON = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
const writeJSON = (file, data) => fs.writeFileSync(file, JSON.stringify(data));

function inTemp(fn) {
  return async (t) => {
    const cwd = process.cwd();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-clone-'));
    try {
      process.chdir(tmp);
      fs.mkdirSync('servers', { recursive: true });
      fs.mkdirSync('accounts', { recursive: true });
      fs.mkdirSync('assets', { recursive: true });
      await fn(tmp, t);
    } finally {
      process.chdir(cwd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

function makeEngine(overrides = {}) {
  const state = overrides.state || {};
  const engine = createStaffClone({
    getConfig: () => ({ idOffset: '0', maxServers: '8', basic: 'prod_basic', plus: 'prod_plus', ...(overrides.config || {}) }),
    readJSON, writeJSON,
    getState: (id) => state[id] || 'false',
    checkerIds: () => [50000, 50001, 50002],
    isSafeStartupFlags: (flags) => /^[A-Za-z0-9 _\-.:=,/@]*$/.test(flags),
    log: quiet,
    ...(overrides.deps || {}),
  });
  return { engine, state };
}

// A customer server with everything a real one has, plus the awkward things.
function makeCustomerServer(id = '5', extra = {}) {
  const root = `servers/${id}`;
  fs.mkdirSync(`${root}/world/region`, { recursive: true });
  fs.mkdirSync(`${root}/world_nether`, { recursive: true });
  fs.mkdirSync(`${root}/mods`, { recursive: true });
  fs.mkdirSync(`${root}/config/voicechat`, { recursive: true });
  fs.mkdirSync(`${root}/libraries/net/fabricmc`, { recursive: true });
  fs.mkdirSync(`${root}/logs`, { recursive: true });
  fs.mkdirSync(`${root}/temp`, { recursive: true });
  fs.mkdirSync(`${root}/.fileVersions`, { recursive: true });
  fs.mkdirSync(`${root}/empty-dir`, { recursive: true });
  fs.writeFileSync(`${root}/world/level.dat`, 'LEVEL-DAT');
  fs.writeFileSync(`${root}/world/region/r.0.0.mca`, crypto.randomBytes(200000));
  fs.writeFileSync(`${root}/world/session.lock`, 'lock');
  fs.writeFileSync(`${root}/world_nether/level.dat`, 'NETHER');
  fs.writeFileSync(`${root}/mods/fabric-api.jar`, 'FABRIC-API');
  fs.writeFileSync(`${root}/mods/cf_123_CFMod.jar`, 'CF-MOD');
  fs.writeFileSync(`${root}/config/voicechat/voicechat-server.properties`, 'port=45999\nbind_address=\n');
  fs.writeFileSync(`${root}/libraries/net/fabricmc/loader.jar`, 'LOADER');
  fs.writeFileSync(`${root}/logs/latest.log`, 'customer log line');
  fs.writeFileSync(`${root}/temp/download.part`, 'scratch');
  fs.writeFileSync(`${root}/.fileVersions/old`, 'history');
  fs.writeFileSync(`${root}/server.jar`, 'LAUNCHER');
  fs.writeFileSync(`${root}/server.properties`, 'server-port=10005\nlevel-name=world\n');
  fs.writeFileSync(`${root}/ops.json`, '[{"name":"owner"}]');
  fs.writeFileSync(`${root}/eula.txt`, 'eula=true');
  fs.writeFileSync(`${root}/hs_err_pid12.log`, 'jvm crash');
  fs.writeFileSync(`${root}/server.json`, JSON.stringify({
    name: 'Kitty minebians', software: 'fabric', version: '26.2', addons: ['terralith'], javaVersion: '25',
    accountId: 'acc_OWNER', allowedAccounts: 'acc_FRIEND', productID: 'prod_plus', subdomain: 'minebians',
    specialPlugins: ['voicechat'], specialDatapacks: ['x'], startupFlags: '-Xmx6G -Dcustom.flag=1',
    autoUpdate: true, expired: false, dataVersion: 1, id: id, ...extra,
  }));
  fs.writeFileSync('accounts/email:owner.json', JSON.stringify({ accountId: 'acc_OWNER', token: 'secret-token', servers: [id] }));
  return root;
}

// Content + mtime digest of a tree, links not followed.
function digest(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) out.push(`L ${full} -> ${fs.readlinkSync(full)}`);
      else if (st.isDirectory()) { out.push(`D ${full}`); walk(full); }
      else if (!st.isFile()) out.push(`O ${full}`);
      else out.push(`F ${full} ${st.size} ${st.mtimeMs} ${crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex')}`);
    }
  };
  walk(root);
  return out.join('\n');
}

async function waitFor(engine, cloneId, ms = 5000) {
  const until = Date.now() + ms;
  for (;;) {
    const job = engine.getJob(cloneId);
    if (job && job.status !== 'running') return job;
    if (Date.now() > until) throw new Error('clone job did not finish: ' + JSON.stringify(job));
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a clone is a faithful, isolated, stopped copy; the source is untouched and no identity carries over', inTemp(async () => {
  const { engine } = makeEngine();
  const sourceRoot = makeCustomerServer('5');
  fs.symlinkSync('/etc/passwd', `${sourceRoot}/evil-file-link`);
  fs.symlinkSync(os.tmpdir(), `${sourceRoot}/evil-dir-link`);
  fs.linkSync(`${sourceRoot}/world/level.dat`, `${sourceRoot}/hardlink.dat`);
  execFileSync('mkfifo', [`${sourceRoot}/pipe`]);
  // A stale restart-intent record for the id the clone will receive.
  writeJSON('assets/data.json', {
    serverStates: ['51000:true', '5:true'],
    serverStateDetails: { 51000: { shouldBeRunning: true, failureCount: 0 }, 5: { shouldBeRunning: true } },
  });
  const before = digest(sourceRoot);
  const accountBefore = fs.readFileSync('accounts/email:owner.json');

  const started = engine.start({ serverId: '5', label: 'ticket #600 voice chat' }, 'ops via mcp');
  assert.equal(started.ok, true);
  assert.equal(started.job.slotId, 51000);
  assert.equal(fs.existsSync('servers/51000'), false, 'nothing visible in servers/ until the copy is complete');
  assert.equal(fs.existsSync('clone-staging/51000'), true);
  const job = await waitFor(engine, '51000');
  assert.equal(job.status, 'done', JSON.stringify(job));

  // Source preserved byte for byte, timestamps and all; account file untouched.
  assert.equal(digest(sourceRoot), before);
  assert.deepEqual(fs.readFileSync('accounts/email:owner.json'), accountBefore);

  // Data that matters is there, identical.
  const clone = 'servers/51000';
  for (const rel of ['world/level.dat', 'world/region/r.0.0.mca', 'world_nether/level.dat', 'mods/fabric-api.jar', 'mods/cf_123_CFMod.jar',
    'config/voicechat/voicechat-server.properties', 'libraries/net/fabricmc/loader.jar', 'server.properties', 'ops.json', 'eula.txt', 'hardlink.dat']) {
    assert.deepEqual(fs.readFileSync(`${clone}/${rel}`), fs.readFileSync(`${sourceRoot}/${rel}`), rel);
  }
  assert.ok(Math.abs(fs.statSync(`${clone}/world/level.dat`).mtimeMs - fs.statSync(`${sourceRoot}/world/level.dat`).mtimeMs) < 1, 'mtime preserved to the millisecond');
  assert.equal(fs.statSync(`${clone}/empty-dir`).isDirectory(), true);
  assert.notEqual(fs.statSync(`${clone}/hardlink.dat`).ino, fs.statSync(`${sourceRoot}/hardlink.dat`).ino, 'hard links become independent files');

  // Ephemeral/unsafe things are left out, and said so.
  for (const rel of ['logs', 'temp', '.fileVersions', 'server.jar', 'world/session.lock', 'hs_err_pid12.log', 'evil-file-link', 'evil-dir-link', 'pipe']) {
    assert.equal(fs.existsSync(`${clone}/${rel}`), false, rel);
  }
  assert.equal(fs.existsSync(`${clone}/.clone-job`), false, 'staging marker removed');
  const skipped = Object.fromEntries(job.result.skipped.entries.map((e) => [e.path, e.reason]));
  assert.match(skipped['evil-file-link'], /symbolic link/);
  assert.match(skipped['evil-dir-link'], /symbolic link/);
  assert.match(skipped.pipe, /not a regular file/);
  assert.match(skipped.logs, /excluded/);
  assert.equal(fs.existsSync('clone-staging/51000'), false);

  // Fresh identity: nothing of the owner's, no entitlement, no subdomain.
  const server = JSON.parse(fs.readFileSync(`${clone}/server.json`, 'utf8'));
  assert.equal(server.id, '51000');
  assert.equal(server.staffClone, true);
  assert.equal(server.adminServer, true);
  assert.equal(server.allowedAccounts, '');
  for (const field of ['accountId', 'productID', 'subdomain', 'autoUpdate', 'expired']) assert.equal(field in server, false, field);
  assert.ok(!JSON.stringify(server).includes('acc_OWNER') && !JSON.stringify(server).includes('acc_FRIEND') && !JSON.stringify(server).includes('prod_plus'));
  assert.equal(server.software, 'fabric');
  assert.equal(server.version, '26.2');
  assert.equal(server.javaVersion, '25');
  assert.deepEqual(server.specialPlugins, ['voicechat']);
  assert.equal(server.ramOverrideGB, 6, 'plus tier RAM, from the product id, without copying the id');
  assert.equal(server.startupFlags, '-Xmx6G -Dcustom.flag=1', 'custom JVM flags that fit the clone are kept');
  assert.equal(server.clone.sourceId, '5');
  assert.equal(server.clone.label, 'ticket #600 voice chat');
  assert.equal(server.clone.createdBy, 'ops via mcp');
  assert.equal(server.clone.consistency, 'source-stopped-no-change-observed');
  assert.equal(server.name, 'Staff clone of #5 - ticket #600 voice chat');

  // A reused id inherits no restart intent; the source's own record is not touched.
  const data = readJSON('assets/data.json');
  assert.deepEqual(data.serverStates, ['5:true']);
  assert.deepEqual(Object.keys(data.serverStateDetails), ['5']);

  // The job outlives the process: it is readable from the persisted record.
  const { engine: afterRestart } = makeEngine();
  assert.equal(afterRestart.getJob('51000').status, 'done');
  const listing = afterRestart.list();
  const entry = listing.clones.find((c) => c.cloneId === '51000');
  assert.equal(entry.status, 'ready');
  assert.equal(entry.state, 'stopped');
  assert.equal(entry.clone.sourceId, '5');
  assert.equal(listing.free, 15);
}));

test('RAM is capped for the clone and oversized or unsafe JVM flags are not copied', inTemp(async () => {
  makeCustomerServer('5', { productID: 'prod_max', startupFlags: '-Xmx12G -Dcustom.flag=1' });
  const { engine } = makeEngine({ config: { max: 'prod_max' } });
  engine.start({ serverId: '5' }, 't');
  const job = await waitFor(engine, '51000');
  assert.equal(job.status, 'done');
  const server = readJSON('servers/51000/server.json');
  assert.equal(server.ramOverrideGB, 8);
  assert.equal('startupFlags' in server, false, 'the default flags for 8 GB apply instead (run() fills them in)');
  assert.ok(server.clone.notes.some((n) => /RAM capped at 8 GB/.test(n)));
  assert.ok(server.clone.notes.some((n) => /-Xmx12G exceeds/.test(n)));
  fs.rmSync('servers/51000', { recursive: true });
  fs.writeFileSync('servers/5/server.json', JSON.stringify({ software: 'paper', version: '1.21', startupFlags: '-Xmx4G; rm -rf /' }));
  engine.start({ serverId: '5' }, 't');
  await waitFor(engine, '51000');
  assert.equal('startupFlags' in readJSON('servers/51000/server.json'), false, 'unsafe flags never reach the clone');
}));

test('a live source is reported as a best-effort copy, never a consistent snapshot; changed files are named', inTemp(async () => {
  const sourceRoot = makeCustomerServer('5');
  const { engine, state } = makeEngine({
    state: { 5: 'true' },
    deps: { afterCopyFile: async (rel) => { if (rel === 'world/level.dat') fs.appendFileSync(`${sourceRoot}/world/level.dat`, 'MORE'); } },
  });
  const preflight = engine.preflight({ serverId: '5' });
  assert.equal(preflight.ok, true);
  assert.match(preflight.effect, /not a consistent snapshot/);
  engine.start({ serverId: '5' }, 'test');
  const job = await waitFor(engine, '51000');
  assert.equal(job.status, 'done');
  assert.equal(job.result.consistency, 'live-copy-not-a-consistent-snapshot');
  assert.equal(job.result.sourceStateAtStart, 'true');
  assert.deepEqual(job.result.changedDuringCopy.files, ['world/level.dat']);
  assert.match(job.result.caveat, /never as a backup/);
  assert.equal(JSON.parse(fs.readFileSync('servers/51000/server.json', 'utf8')).clone.consistency, 'live-copy-not-a-consistent-snapshot');
  assert.equal(state[5], 'true', 'the source state is only ever read');

  // Even a stopped source that changes under the copy is not called consistent.
  fs.rmSync('servers/51000', { recursive: true });
  const stopped = makeEngine({ deps: { afterCopyFile: async (rel) => { if (rel === 'mods/fabric-api.jar') fs.appendFileSync(`${sourceRoot}/mods/fabric-api.jar`, 'x'); } } });
  stopped.engine.start({ serverId: '5' }, 'test');
  const second = await waitFor(stopped.engine, '51000');
  assert.equal(second.result.consistency, 'live-copy-not-a-consistent-snapshot');
}));

test('slot allocation: distinct slots under concurrency, reserved ids skipped, pool and job limits enforced', inTemp(async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { engine } = makeEngine({ deps: { afterCopyFile: () => gate } });
  for (const id of ['5', '6', '7']) makeCustomerServer(id);
  fs.writeFileSync('accounts/email:owner.json', JSON.stringify({ accountId: 'acc_OWNER', servers: ['5', '6', '7', '51000:freed'] }));
  fs.mkdirSync('trashbin/51001-email:old', { recursive: true });
  fs.mkdirSync('servers/51002', { recursive: true });
  fs.writeFileSync('servers/51002/server.json', JSON.stringify({ name: 'someone else', accountId: 'x' }));

  const a = engine.start({ serverId: '5' }, 't');
  const b = engine.start({ serverId: '6' }, 't');
  assert.equal(a.ok && b.ok, true);
  assert.deepEqual([a.job.slotId, b.job.slotId], [51003, 51004], 'account-listed (51000), trashbin (51001) and occupied (51002) ids are skipped');
  assert.equal(engine.start({ serverId: '5' }, 't').ok, false, 'same source twice');
  assert.match(engine.start({ serverId: '5' }, 't').reason, /already being cloned/);
  const third = engine.start({ serverId: '7' }, 't');
  assert.equal(third.ok, false);
  assert.match(third.reason, /already running \(limit 2\)/);
  assert.equal(engine.hasActiveJobs(), true);

  const mid = engine.list();
  assert.equal(mid.running, 2);
  assert.equal(mid.clones.find((c) => c.cloneId === '51003').status, 'copying');
  assert.equal(mid.clones.find((c) => c.cloneId === '51002').status, 'foreign');
  assert.match(mid.clones.find((c) => c.cloneId === '51000').reason, /account/);
  assert.match(mid.clones.find((c) => c.cloneId === '51001').reason, /trashbin/);
  assert.equal(fs.existsSync('servers/51003'), false, 'half-done clones are not visible to the rest of the panel');
  release();
  assert.equal((await waitFor(engine, '51003')).status, 'done');
  assert.equal((await waitFor(engine, '51004')).status, 'done');
  assert.equal(engine.hasActiveJobs(), false);

  // The foreign folder was never touched.
  assert.equal(JSON.parse(fs.readFileSync('servers/51002/server.json', 'utf8')).name, 'someone else');

  // Fill the pool: 16 slots, 5 unavailable/used above -> eventually "none free", with the way out spelled out.
  let last;
  for (let i = 0; i < 20; i++) {
    makeCustomerServer(String(10 + i));
  }
  const results = [];
  for (let i = 0; i < 20; i++) {
    const r = engine.start({ serverId: String(10 + i) }, 't');
    results.push(r);
    if (!r.ok) { last = r; break; }
    await waitFor(engine, String(r.job.slotId));
  }
  assert.ok(last, 'pool eventually fills');
  assert.match(last.reason, /All 16 staff clone slots/);
  assert.match(last.reason, /removeStaffClone/);
  const ids = results.filter((r) => r.ok).map((r) => r.job.slotId);
  assert.equal(new Set(ids).size, ids.length, 'no slot handed out twice');
  assert.ok(ids.every((id) => id >= 51000 && id <= 51015));
}));

test('slot configuration cannot collide with customer ids, the modpack checker or its own derived ports', inTemp(async () => {
  makeCustomerServer('5');
  const clash = (config) => makeEngine({ config }).engine.preflight({ serverId: '5' });
  assert.match(clash({ staffCloneServerId: '20', idOffset: '0', maxServers: '8' }).reason, /overlap the customer id range/);
  assert.match(clash({ staffCloneServerId: '50001' }).reason, /modpack checker/);
  assert.match(clash({ staffCloneServerId: '50033' }).reason, /modpack checker/, 'a checker slot\'s voice port is its id + 33');
  assert.match(clash({ staffCloneServerId: '55500' }).reason, /ports the panel can derive/);
  assert.equal(clash({ staffCloneServerId: '52000', staffCloneSlots: '4' }).slotId, 52000);
  // More slots than the +33 voice offset allows would let two slots share a UDP port.
  assert.equal(makeEngine({ config: { staffCloneSlots: '500' } }).engine.slotPlan().ids.length, 32);
  assert.equal(slots.DEFAULT_SLOT_BASE, 51000);
  assert.equal(makeEngine().engine.isSlotId(51015), true);
  assert.equal(makeEngine().engine.isSlotId(51016), false);
}));

test('failures leave nothing behind: too large, low disk, interrupted jobs, unmarked staging is never deleted', inTemp(async () => {
  const sourceRoot = makeCustomerServer('5');
  const before = digest(sourceRoot);

  const small = makeEngine({ config: { staffCloneMaxGB: '0.0001' } }); // ~100 KB; the world alone is 200 KB
  small.engine.start({ serverId: '5' }, 't');
  const tooLarge = await waitFor(small.engine, '51000');
  assert.equal(tooLarge.status, 'failed');
  assert.equal(tooLarge.error.code, 'too_large');
  assert.equal(fs.existsSync('servers/51000'), false);
  assert.equal(fs.existsSync('clone-staging/51000'), false);

  const lowDisk = makeEngine({ deps: { statfs: () => ({ bavail: 1000, bsize: 4096 }) } });
  lowDisk.engine.start({ serverId: '5' }, 't');
  const noSpace = await waitFor(lowDisk.engine, '51000');
  assert.equal(noSpace.error.code, 'insufficient_disk');
  assert.equal(fs.existsSync('clone-staging/51000'), false);

  // The slot is simply reusable after a failure.
  const ok = makeEngine();
  ok.engine.start({ serverId: '5' }, 't');
  assert.equal((await waitFor(ok.engine, '51000')).status, 'done');
  assert.equal(digest(sourceRoot), before, 'failed and successful clones alike left the source alone');

  // A process that died mid-copy leaves a running record and a marked staging folder.
  fs.mkdirSync('clone-staging/51001', { recursive: true });
  fs.writeFileSync('clone-staging/51001/.clone-job', 'clone_51001_1');
  fs.writeFileSync('clone-staging/51001/partial.bin', 'half');
  fs.writeFileSync('logs-placeholder', '');
  const records = JSON.parse(fs.readFileSync('logs/staffClones.json', 'utf8'));
  records.push({ jobId: 'clone_51001_1', cloneId: '51001', sourceId: '5', status: 'running', phase: 'copying', startedAt: 1, progress: {} });
  fs.writeFileSync('logs/staffClones.json', JSON.stringify(records));
  const fresh = makeEngine().engine;
  const interrupted = fresh.getJob('51001');
  assert.equal(interrupted.status, 'interrupted');
  assert.match(interrupted.error.reason, /partial copy was discarded/);
  assert.equal(fs.existsSync('clone-staging/51001'), false, 'feature-created partial output is removed');

  // Staging that does NOT carry our marker is not ours to delete.
  fs.mkdirSync('clone-staging/51002', { recursive: true });
  fs.writeFileSync('clone-staging/51002/precious.txt', 'not created by a clone job');
  const guarded = makeEngine().engine.list();
  assert.match(guarded.clones.find((c) => c.cloneId === '51002').reason, /staging folder could not be cleared/);
  assert.equal(fs.readFileSync('clone-staging/51002/precious.txt', 'utf8'), 'not created by a clone job');
}));

test('preflight refuses sources that are not live customer servers, bad ids and bad labels', inTemp(async () => {
  makeCustomerServer('5');
  const { engine } = makeEngine();
  const refused = (args) => engine.preflight(args);
  assert.equal(refused({ serverId: '5' }).ok, true);
  assert.match(refused({ serverId: '999' }).reason, /No server 999/);
  for (const bad of ['../5', '5/../..', '5;ls', '', ' ', 'abc', '5 6', '-1', '12345678901']) assert.equal(refused({ serverId: bad }).ok, false, bad);
  assert.match(refused({ serverId: '51003' }).reason, /staff clone slot/);
  assert.match(refused({ serverId: '50000' }).reason, /modpack-checker/);
  fs.mkdirSync('servers/6', { recursive: true });
  assert.match(refused({ serverId: '6' }).reason, /no readable server.json/, 'a freed or empty folder is not a live server');
  fs.mkdirSync('servers/7');
  fs.writeFileSync('servers/7/server.json', JSON.stringify({ staffClone: true }));
  assert.match(refused({ serverId: '7' }).reason, /test slot/);
  fs.mkdirSync('servers/8');
  fs.writeFileSync('servers/8/server.json', JSON.stringify({ modpackCheck: true }));
  assert.match(refused({ serverId: '8' }).reason, /test slot/);
  fs.symlinkSync(path.resolve('servers/5'), 'servers/9');
  assert.match(refused({ serverId: '9' }).reason, /not a plain folder/);
  assert.equal(refused({ serverId: '5', label: 'x'.repeat(61) }).ok, false);
  assert.equal(refused({ serverId: '5', label: 'rm -rf $(whoami); `id`' }).ok, false);
  assert.equal(refused({ serverId: '5', label: 'ticket #600 / voice-chat: Kitty@eu' }).ok, true);
  assert.equal(refused({ serverId: '5', label: 'line\nbreak' }).ok, true, 'control characters are stripped, not trusted');
}));

test('removal is operator-only, stopped staff clones only', inTemp(async () => {
  makeCustomerServer('5');
  const { engine, state } = makeEngine();
  engine.start({ serverId: '5' }, 't');
  await waitFor(engine, '51000');
  fs.mkdirSync('servers/51001');
  fs.writeFileSync('servers/51001/server.json', JSON.stringify({ name: 'customer-ish', accountId: 'x' }));
  assert.match(engine.removeClone('5').reason, /not a staff clone slot id/);
  assert.match(engine.removeClone('51001').reason, /not a staff clone/);
  assert.equal(fs.existsSync('servers/51001/server.json'), true);
  state[51000] = 'true';
  assert.match(engine.removeClone('51000').reason, /Stop it first/);
  state[51000] = 'false';
  writeJSON('assets/data.json', { serverStates: ['51000:true'], serverStateDetails: { 51000: { shouldBeRunning: true } } });
  assert.equal(engine.removeClone('51000').ok, true);
  assert.equal(fs.existsSync('servers/51000'), false);
  assert.equal(fs.existsSync('servers/5/server.json'), true);
  assert.deepEqual(readJSON('assets/data.json'), { serverStates: [], serverStateDetails: {} });
  // The freed slot is handed out again with a clean history.
  const again = engine.start({ serverId: '5' }, 't');
  assert.equal(again.job.slotId, 51000);
  await waitFor(engine, '51000');
}));

test('watchdog, boot auto-start, backups and run() port handling all treat a clone as isolated', inTemp(async () => {
  // run.js: getServerStates() sliced out and driven with a sticky "should be running" record.
  const runSource = fs.readFileSync(path.join(__dirname, '../run.js'), 'utf8');
  const fn = runSource.match(/function getServerStates\(\) \{[\s\S]*?\n\}\n/)[0];
  let now = Date.parse('2026-10-03T00:00:00Z');
  let db = { serverStates: [], serverStateDetails: {
    51000: { shouldBeRunning: true, lastState: 'true', failureCount: 0, lastFailure: null, lastSuccess: 1 },
    5: { shouldBeRunning: true, lastState: 'true', failureCount: 0, lastFailure: null, lastSuccess: 1 },
  } };
  const runs = [];
  const timers = [];
  fs.mkdirSync('servers/5'); fs.mkdirSync('servers/51000'); fs.mkdirSync('servers/50000');
  fs.writeFileSync('servers/5/server.json', JSON.stringify({ name: 'customer' }));
  fs.writeFileSync('servers/51000/server.json', JSON.stringify({ staffClone: true, adminServer: true }));
  fs.writeFileSync('servers/50000/server.json', JSON.stringify({ modpackCheck: true, adminServer: true }));
  const sandbox = {
    readJSON: (p) => (p.startsWith('servers/') ? readJSON(p) : JSON.parse(JSON.stringify(db))),
    writeJSON: (p, d) => { db = JSON.parse(JSON.stringify(d)); },
    fs, console: quiet, Date: { now: () => now }, isIsolatedSlot: slots.isIsolatedSlot,
    setTimeout: (cb, ms) => timers.push({ at: now + ms, cb }),
    f: { getState: () => 'false', getLastStartFailure: () => null, run: (id) => runs.push(String(id)) },
    startFailure: require('../scripts/startFailure.js'),
    serverStartQueue: { isPending: () => false, enqueue: (id) => timers.push({ at: now + 5000, cb: () => runs.push(String(id)) }) },
  };
  vm.runInNewContext(`${fn}\nthis.tick = getServerStates;`, sandbox);
  for (let i = 0; i < 6; i++) {
    sandbox.tick();
    now += 180000;
    for (const t of timers.splice(0)) t.cb();
  }
  assert.ok(runs.includes('5'), 'control: the sticky watchdog still restarts a customer server');
  assert.equal(runs.includes('51000'), false, 'a clone is never restarted by the watchdog');
  assert.equal(runs.includes('50000'), false);
  assert.ok(!db.serverStates.some((entry) => entry.startsWith('51000:')), 'and is not recorded as an auto-start candidate');

  // Source-level guards for the sites that are too big to slice: every boot-time
  // and backup path asks the shared predicate.
  assert.match(runSource, /if \(isIsolatedSlot\(readJSON\("servers\/" \+ id \+ "\/server\.json"\)\)\) continue;/);
  assert.match(runSource, /if \(isIsolatedSlot\(readJSON\(`servers\/\$\{id\}\/server\.json`\)\)\) continue;/);
  const backupsSource = fs.readFileSync(path.join(__dirname, '../scripts/backups.js'), 'utf8');
  assert.match(backupsSource, /isIsolatedSlot\(JSON\.parse\(raw\)\)/);
  const mcSource = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
  assert.equal(/server\.adminServer\)/.test(mcSource), false, 'run() ports are decided by keepsOwnPorts(), never by adminServer alone');
  assert.ok((mcSource.match(/keepsOwnPorts\(server\)/g) || []).length >= 5);
  assert.equal(slots.keepsOwnPorts({ adminServer: true }), true);
  assert.equal(slots.keepsOwnPorts({ adminServer: true, staffClone: true }), false, 'a clone gets its ports restamped from its own id');
  assert.equal(slots.keepsOwnPorts({}), false);

  // Behaviour: run()'s voice chat step rewrites a clone's config but still leaves an admin server's alone.
  const voiceChat = require('../scripts/voiceChat.js');
  const mc = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
  const start = mc.indexOf('function configureVoiceChat(');
  const body = mc.slice(start, mc.indexOf('// A server held for manual mods', start));
  const vs = { voiceChat, keepsOwnPorts: slots.keepsOwnPorts, console: quiet, terminalOutput: {}, getState: () => 'starting', utils: { writeJSON() {} } };
  vm.runInNewContext(`${body}\nthis.configureVoiceChat = configureVoiceChat;`, vs);
  const prepare = (id) => {
    const root = `servers/${id}`;
    fs.mkdirSync(`${root}/config/voicechat`, { recursive: true });
    fs.mkdirSync(`${root}/mods`, { recursive: true });
    fs.writeFileSync(`${root}/mods/voicechat-fabric-2.6.jar`, 'jar');
    fs.writeFileSync(`${root}/config/voicechat/voicechat-server.properties`, 'port=45999\n');
    return root;
  };
  const cloneRoot = prepare('51000');
  vs.configureVoiceChat('51000', cloneRoot, 'fabric', 61000, { staffClone: true, adminServer: true, specialPlugins: ['voicechat'] }, {});
  assert.match(fs.readFileSync(`${cloneRoot}/config/voicechat/voicechat-server.properties`, 'utf8'), /^port=61033$/m);
  const adminRoot = prepare('50000');
  vs.configureVoiceChat('50000', adminRoot, 'fabric', 60000, { adminServer: true, specialPlugins: [] }, {});
  assert.match(fs.readFileSync(`${adminRoot}/config/voicechat/voicechat-server.properties`, 'utf8'), /^port=45999$/m);
}));

test('a node refresh is refused while a clone is copying', async () => {
  const { createRefreshAction } = require('../scripts/nodeRefreshAction.js');
  const runtime = (busy) => ({
    backups: { getProgressSummary: () => ({ cycle: { running: false }, servers: [] }) },
    modpackChecker: { isRunning: () => false }, scraper: { isRunning: () => false },
    staffClone: { hasActiveJobs: () => busy },
    mc: {}, ftp: {}, config: {},
  });
  const refresh = { load: () => null, preflight() {}, prepare() {} };
  const git = async (args) => (args[0] === 'rev-list' ? '0' : args[0] === 'status' ? '' : 'main');
  const busy = createRefreshAction({ git, getRuntime: () => runtime(true), refresh, exit() {}, log: quiet });
  const result = await busy.preflight();
  assert.equal(result.ok, false);
  assert.match(result.reason, /staff clone jobs/);
  const idle = createRefreshAction({ git, getRuntime: () => runtime(false), refresh, exit() {}, log: quiet });
  assert.equal((await idle.preflight()).ok, true);
});

// ---------------------------------------------------------------------------
// Review round 2: traversal, storage limits, disk reservation, refresh, capacity.

function outsideFixture(tmp) {
  const outside = path.join(tmp, 'OUTSIDE-FIXTURE');
  fs.mkdirSync(outside, { recursive: true });
  for (const name of ['a.jar', 'b.jar', 'c.jar']) fs.writeFileSync(path.join(outside, name), `OUTSIDE-SECRET-${name}`);
  fs.mkdirSync(path.join(outside, 'sub'));
  fs.writeFileSync(path.join(outside, 'sub', 'x.txt'), 'OUTSIDE-SECRET-sub');
  return outside;
}

// Every byte under the clone, as text, so a leak of fixture content is a one-line check.
function cloneText(root) {
  let all = '';
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) all += `\n${full}:${fs.readFileSync(full, 'latin1')}`;
    }
  };
  walk(root);
  return all;
}

test('a source directory swapped for a link after its first file was copied is never followed (rename and delete variants)', inTemp(async (tmp) => {
  for (const variant of ['rename-away', 'delete']) {
    const sourceRoot = makeCustomerServer('5');
    fs.mkdirSync(`${sourceRoot}/plugins`);
    for (const name of ['a.jar', 'b.jar', 'c.jar']) fs.writeFileSync(`${sourceRoot}/plugins/${name}`, `INSIDE-${name}`);
    const outside = outsideFixture(tmp);
    let swapped = false;
    const { engine } = makeEngine({
      deps: {
        afterCopyFile: async (rel) => {
          if (rel !== 'plugins/a.jar' || swapped) return;
          swapped = true;
          if (variant === 'rename-away') fs.renameSync(`${sourceRoot}/plugins`, `${sourceRoot}/plugins.moved`);
          else fs.rmSync(`${sourceRoot}/plugins`, { recursive: true });
          fs.symlinkSync(outside, `${sourceRoot}/plugins`);
        },
      },
    });
    const started = engine.start({ serverId: '5' }, 't');
    assert.equal(started.ok, true);
    const job = await waitFor(engine, String(started.job.slotId));
    assert.equal(swapped, true, 'the swap happened mid-copy');
    assert.equal(job.status, 'done', JSON.stringify(job));
    const text = cloneText(`servers/${started.job.slotId}`);
    assert.ok(!text.includes('OUTSIDE-SECRET'), `${variant}: nothing from outside the source was copied`);
    assert.ok(text.includes('INSIDE-a.jar'), 'the file copied before the swap is there');
    if (variant === 'rename-away') {
      // The anchored descriptor still names the original folder, so its remaining files are the real ones.
      assert.ok(text.includes('INSIDE-b.jar') && text.includes('INSIDE-c.jar'));
    } else {
      assert.equal(fs.existsSync(`servers/${started.job.slotId}/plugins/b.jar`), false);
      assert.ok(['plugins/b.jar', 'plugins/c.jar'].every((f) => job.result.vanishedDuringCopy.files.includes(f)), JSON.stringify(job.result.vanishedDuringCopy));
    }
    assert.equal(job.result.consistency, 'live-copy-not-a-consistent-snapshot');
    assert.ok(job.result.changedDuringCopy.files.some((f) => f.startsWith('plugins/') && f.includes('folder was replaced')), JSON.stringify(job.result.changedDuringCopy));
    // The fixture was never opened for write and is intact.
    assert.equal(fs.readFileSync(path.join(outside, 'b.jar'), 'utf8'), 'OUTSIDE-SECRET-b.jar');
    fs.rmSync(`servers/${started.job.slotId}`, { recursive: true });
    fs.rmSync('servers/5', { recursive: true });
    fs.rmSync(outside, { recursive: true });
    fs.rmSync('logs/staffClones.json', { force: true });
  }
}));

test('a directory swapped for a link between listing and descent, or a file for a link, is skipped during the scan', inTemp(async (tmp) => {
  const sourceRoot = makeCustomerServer('5');
  fs.mkdirSync(`${sourceRoot}/data`);
  fs.writeFileSync(`${sourceRoot}/data/real.txt`, 'INSIDE-real');
  fs.writeFileSync(`${sourceRoot}/swapme.txt`, 'INSIDE-file');
  const outside = outsideFixture(tmp);
  const { engine } = makeEngine({
    deps: {
      afterListDir: async (rel) => {
        if (rel !== '') return;
        fs.rmSync(`${sourceRoot}/data`, { recursive: true });
        fs.symlinkSync(outside, `${sourceRoot}/data`);
        fs.rmSync(`${sourceRoot}/swapme.txt`);
        fs.symlinkSync(path.join(outside, 'a.jar'), `${sourceRoot}/swapme.txt`);
      },
    },
  });
  engine.start({ serverId: '5' }, 't');
  const job = await waitFor(engine, '51000');
  assert.equal(job.status, 'done', JSON.stringify(job));
  assert.ok(!cloneText('servers/51000').includes('OUTSIDE-SECRET'));
  assert.equal(fs.existsSync('servers/51000/data'), false);
  assert.equal(fs.existsSync('servers/51000/swapme.txt'), false);
  const reasons = Object.fromEntries(job.result.skipped.entries.map((e) => [e.path, e.reason]));
  assert.match(reasons.data, /replaced by a link/);
  assert.match(reasons['swapme.txt'], /changed type/);
}));

test('the source folder itself swapped for a link before the copy starts is refused', inTemp(async (tmp) => {
  makeCustomerServer('5');
  const outside = outsideFixture(tmp);
  let swapped = false;
  const { engine } = makeEngine({ deps: { afterListDir: async () => {} } });
  const originalPreflight = engine.preflight;
  assert.equal(originalPreflight({ serverId: '5' }).ok, true);
  // Swap between the preflight inside start() and the root open in runJob(): done from the claim step's own fs call.
  const realMkdir = fs.mkdirSync;
  fs.mkdirSync = (...args) => {
    const result = realMkdir(...args);
    if (!swapped && String(args[0]).startsWith('clone-staging/') && !String(args[0]).endsWith('clone-staging')) {
      swapped = true;
      fs.renameSync('servers/5', 'servers/5.moved');
      fs.symlinkSync(path.resolve(outside), 'servers/5');
    }
    return result;
  };
  try {
    engine.start({ serverId: '5' }, 't');
  } finally {
    fs.mkdirSync = realMkdir;
  }
  const job = await waitFor(engine, '51000');
  assert.equal(job.status, 'failed');
  assert.equal(job.error.code, 'source_linked');
  assert.equal(fs.existsSync('servers/51000'), false);
  assert.equal(fs.existsSync('clone-staging/51000'), false);
}));

test('traversal is bounded: depth, and entry count', inTemp(async () => {
  makeCustomerServer('5');
  let deep = 'servers/5/deep';
  for (let i = 0; i < 70; i++) deep += '/d';
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(`${deep}/leaf.txt`, 'leaf');
  const { engine } = makeEngine();
  engine.start({ serverId: '5' }, 't');
  const job = await waitFor(engine, '51000');
  assert.equal(job.status, 'done');
  assert.ok(job.result.skipped.entries.some((e) => /deeper than 64/.test(e.reason)));
  assert.equal(fs.existsSync(`servers/51000/${'deep' + '/d'.repeat(70)}/leaf.txt`), false);
}));

// The decision run() actually makes, sliced out of mc.js (never a re-implementation).
function loadStorageRule(config) {
  const source = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
  const start = source.indexOf('function serverStorageLimitGB(');
  const end = source.indexOf('function run(', start);
  const sandbox = { config };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.limit = serverStorageLimitGB; this.over = isOverStorageLimit;`, sandbox);
  return sandbox;
}

test('a clone the feature accepts is a clone run() lets start: copy limit and runtime storage limit agree, customers unchanged', inTemp(async () => {
  const runSource = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
  assert.match(runSource, /const serverStorageLimit = serverStorageLimitGB\(server\);/);
  assert.match(runSource, /if \(isOverStorageLimit\(size \* 1000000000, server\)\) \{/, 'run() decides oversize with the same function');

  for (const configured of [undefined, '16', '40']) {
    makeCustomerServer('5', { productID: undefined });
    const config = configured ? { staffCloneMaxGB: configured } : {};
    const { engine } = makeEngine({ config });
    const plan = engine.slotPlan();
    assert.equal(plan.maxBytes, plan.maxGb * 1e9, 'decimal gigabytes - the unit run() compares in');
    engine.start({ serverId: '5' }, 't');
    assert.equal((await waitFor(engine, '51000')).status, 'done');
    const clone = readJSON('servers/51000/server.json');
    assert.equal(clone.storageLimitGB, plan.maxGb + 1);

    const rule = loadStorageRule({ plus: 'prod_plus', premium: 'prod_premium' });
    // Largest copy the feature accepts, plus what a first boot adds: still startable.
    assert.equal(rule.over(plan.maxBytes + 0.5e9, clone), false, `limit ${plan.maxGb}`);
    assert.equal(rule.over(plan.maxBytes + 1e9, clone), false, 'exactly at the runtime limit');
    assert.equal(rule.over(plan.maxBytes + 1e9 + 1e6, clone), true, 'past it, run() refuses');
    fs.rmSync('servers/51000', { recursive: true });
    fs.rmSync('servers/5', { recursive: true });
    fs.rmSync('logs/staffClones.json', { force: true });
  }

  // Customer limits are exactly what they were, and the clone field is ignored without the clone marker.
  const rule = loadStorageRule({ plus: 'prod_plus', premium: 'prod_premium' });
  assert.equal(rule.limit({}), 16);
  assert.equal(rule.limit({ productID: 'prod_plus' }), 24);
  assert.equal(rule.limit({ productID: 'prod_premium' }), 32);
  assert.equal(rule.limit({ storageLimitGB: 500 }), 16, 'a customer server.json cannot raise its own limit');
  assert.equal(rule.limit({ staffClone: true, storageLimitGB: 41 }), 41);
  assert.equal(rule.limit({ staffClone: true }), 16, 'a clone without a recorded limit falls back to the plan-less limit');
  assert.equal(rule.over(16.01e9, {}), true);
  // The old mismatch: the previous default copy cap of 16 GiB (17.18e9 bytes) exceeds the 16 GB a planless server may use.
  assert.ok(16 * 1024 ** 3 / 1e9 > 16);
}));

test('disk is reserved across concurrent jobs: two scans that each fit alone cannot both take the margin; the reservation is released', inTemp(async () => {
  makeCustomerServer('5');
  makeCustomerServer('6');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const reserve = 64 * 1024 ** 2 + 1; // what a ~tiny source reserves: scan + 64 MiB minimum slack (+5% of the scan)
  // Room for the 5 GB margin plus roughly one and a half reservations.
  const free = 5e9 + reserve * 1.5;
  const { engine } = makeEngine({ deps: { statfs: () => ({ bavail: Math.floor(free / 4096), bsize: 4096 }), beforeStream: () => gate } });
  const a = engine.start({ serverId: '5' }, 't');
  const b = engine.start({ serverId: '6' }, 't');
  assert.equal(a.ok && b.ok, true);
  const slotsStarted = [a.job.slotId, b.job.slotId];
  // Wait until one job is parked at the gate and the other has been decided.
  const decided = async () => {
    for (let i = 0; i < 400; i++) {
      const jobs = slotsStarted.map((id) => engine.getJob(id));
      if (jobs.some((j) => j.status === 'failed') && jobs.some((j) => j.status === 'running' && j.phase === 'copying')) return jobs;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('jobs never reached a decision: ' + JSON.stringify(slotsStarted.map((id) => engine.getJob(id))));
  };
  const jobs = await decided();
  const failed = jobs.find((j) => j.status === 'failed');
  assert.equal(failed.error.code, 'insufficient_disk');
  assert.match(failed.error.reason, /other clone jobs still need/);
  assert.equal(fs.existsSync(`clone-staging/${failed.cloneId}`), false, 'its staging is gone');
  release();
  const winner = jobs.find((j) => j.status === 'running');
  assert.equal((await waitFor(engine, winner.cloneId)).status, 'done');
  assert.equal(engine.hasActiveJobs(), false);
  // Reservation released on both paths: the same two sources now clone one after the other.
  const retry = engine.start({ serverId: failed.sourceId }, 't');
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal((await waitFor(engine, String(retry.job.slotId))).status, 'done');
  assert.ok(fs.existsSync('servers/5/server.json') && fs.existsSync('servers/6/server.json'), 'sources untouched');
}));

test('a source file that grows after the scan stops the copy at its reservation; only feature staging is removed', inTemp(async () => {
  const sourceRoot = makeCustomerServer('5');
  const big = `${sourceRoot}/world/region/r.0.0.mca`;
  const sizeBefore = fs.statSync(big).size;
  const growBy = 50000;
  let grew = false;
  const { engine } = makeEngine({
    deps: {
      growthSlackBytes: 1000,
      beforeStream: (rel) => { if (rel === 'world/region/r.0.0.mca' && !grew) { grew = true; fs.appendFileSync(big, Buffer.alloc(growBy, 7)); } },
    },
  });
  engine.start({ serverId: '5' }, 't');
  const job = await waitFor(engine, '51000');
  assert.equal(grew, true);
  assert.equal(job.status, 'failed');
  assert.equal(job.error.code, 'source_grew');
  assert.match(job.error.reason, /grew while it was being copied/);
  assert.ok(job.progress.bytesCopied <= job.progress.bytesTotal + 1000 + 65536, 'stopped near the reservation, not at the grown size');
  assert.equal(fs.existsSync('servers/51000'), false);
  assert.equal(fs.existsSync('clone-staging/51000'), false);
  assert.equal(fs.statSync(big).size, sizeBefore + growBy, 'the source file is exactly as the writer left it');
  assert.equal(engine.hasActiveJobs(), false, 'reservation released');
  assert.equal(engine.start({ serverId: '5' }, 't').ok, true, 'the slot is reusable');
  await waitFor(engine, '51000').catch(() => {});

  // The clone limit is a hard cap even when the default slack would allow more.
  fs.rmSync('servers/51000', { recursive: true, force: true });
  fs.rmSync('logs/staffClones.json', { force: true });
  let grewAgain = false;
  const capped = makeEngine({
    config: { staffCloneMaxGB: '0.0003' }, // 300 000 bytes; the world is ~200 KB
    deps: { beforeStream: (rel) => { if (rel === 'world/region/r.0.0.mca' && !grewAgain) { grewAgain = true; fs.appendFileSync(big, Buffer.alloc(300000, 9)); } } },
  });
  capped.engine.start({ serverId: '5' }, 't');
  const second = await waitFor(capped.engine, '51000');
  assert.equal(second.error.code, 'source_grew');
  assert.ok(second.progress.bytesCopied <= 300000 + 65536);
  assert.equal(fs.existsSync('servers/51000'), false);
}));

test('refresh keeps a manually running clone attached; the persisted auto-start list never records it', inTemp(async () => {
  const mcSource = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
  const snapStart = mcSource.indexOf('function snapshotForRefresh(');
  const snapBody = mcSource.slice(snapStart, mcSource.indexOf('function restoreAfterRefresh', snapStart));
  fs.mkdirSync('servers/5'); fs.mkdirSync('servers/51000');
  const sandbox = {
    fs, archiveDownloadProgress: {}, downloadProgress: {}, readTerminal() {}, getTerminalTail: () => 'out',
    players: {}, pendingUuids: {}, serversOnThreads: [{ id: '51000', threads: '0,1' }],
    getState: (id) => (id === '51000' || id === '5' ? 'true' : 'false'),
  };
  vm.runInNewContext(`${snapBody}\nthis.snapshot = snapshotForRefresh;`, sandbox);
  const snapshot = sandbox.snapshot();
  assert.equal(JSON.stringify(snapshot.map((e) => e.id).sort()), JSON.stringify(['5', '51000']), 'an online clone IS snapshotted, so refresh reattaches it');
  assert.equal(snapshot.find((e) => e.id === '51000').threads, '0,1');

  // run.js, after a refresh: the persisted list of "servers to start on a cold boot" skips the clone.
  const runSource = fs.readFileSync(path.join(__dirname, '../run.js'), 'utf8');
  const from = runSource.indexOf('// A deliberately stopped server must not be restarted by stale retry metadata.');
  const block = runSource.slice(from, runSource.indexOf('// Save the updated state', from));
  fs.writeFileSync('servers/5/server.json', JSON.stringify({ name: 'customer' }));
  fs.writeFileSync('servers/51000/server.json', JSON.stringify({ staffClone: true, adminServer: true }));
  const data = { serverStates: [], serverStateDetails: {} };
  const rs = { refreshHandoff: true, data, fs, readJSON, isIsolatedSlot: slots.isIsolatedSlot, f: { getState: () => 'true' } };
  vm.runInNewContext(block, rs);
  assert.equal(JSON.stringify(data.serverStates), JSON.stringify(['5:true']));
  assert.equal(JSON.stringify(Object.keys(data.serverStateDetails)), JSON.stringify(['5']));
}));

test('staff clones are not customer capacity in /node or /agent/node/capacity; checker slots and customers still count', inTemp(async () => {
  makeCustomerServer('5');
  makeCustomerServer('6');
  fs.mkdirSync('servers/50000'); fs.writeFileSync('servers/50000/server.json', JSON.stringify({ modpackCheck: true, adminServer: true }));
  fs.mkdirSync('servers/7'); // reserved-but-empty folder: counted exactly as before
  const { engine } = makeEngine();
  engine.start({ serverId: '5' }, 't');
  await waitFor(engine, '51000');
  assert.equal(fs.readdirSync('servers').length, 5);
  assert.equal(slots.countCapacityServers(fs), 4);

  const logs = [];
  const registry = loadRegistry(engine, { getState: () => 'false' }, logs);
  const agent = loadAgent(engine, registry, logs, { getState: () => 'false' });
  const app = express();
  app.use('/agent', agent);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const body = await (await fetch(`http://127.0.0.1:${server.address().port}/agent/node/capacity`)).json();
    assert.equal(body.numServers, 4);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  assert.match(fs.readFileSync(path.join(__dirname, '../routes/node.js'), 'utf8'), /data\.numServers = countCapacityServers\(fs\);/);
}));

// ---------------------------------------------------------------------------
// Catalog + dispatch: the real agentActions.js registry, the real agent router
// (routes/agent.js) and the real MCP router (routes/mcp.js + the MCP SDK),
// exercised over HTTP the way a connector calls them - with no approval step.

function loadRegistry(engine, mc, logs) {
  const file = path.join(__dirname, '../scripts/agentActions.js');
  const sandbox = { module: { exports: {} }, console: { log: (line) => logs.push(line), error() {} }, require: (name) => {
    if (name === 'fs') return fs;
    if (name === './mc.js') return mc;
    if (name === '../scripts/utils.js') return { readJSON, writeJSON };
    if (name === './geyserProbe.js') return require('../scripts/geyserProbe.js');
    if (name === './staffCloneAction.js') return { createCloneAction };
    if (name === './staleStartKillAction.js') return require('../scripts/staleStartKillAction.js');
    if (name === './staffClone.js') return { getDefault: () => engine };
    if (name === './nodeRefreshAction.js') return { createRefreshAction: () => ({}) };
    if (name === './serverVersionAction.js') return { createVersionAction: () => ({}) };
    if (name === './serverStopAction.js') return { createStopAction: () => ({}) };
    if (name === './voiceChatPortAction.js') return { createVoicePortAction: () => ({}) };
    return {};
  } };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  return sandbox.module.exports;
}

function loadAgent(engine, registry, logs, mc) {
  const file = path.join(__dirname, '../routes/agent.js');
  const utils = { getConfig: () => ({ mode: 'provider', stripeKey: 'unused' }), readJSON };
  const sandbox = { module: { exports: {} }, Buffer, process, setTimeout, clearTimeout, console: { log: (line) => logs.push(line), error: (...a) => logs.push('ERR ' + a.map(String).join(' ')), warn() {} },
    require: (name) => {
      if (name === 'express') return express;
      if (['fs', 'path', 'zlib'].includes(name)) return require(name);
      if (name === 'stripe') return () => ({});
      if (name.endsWith('/stripeClient.js')) return { createStripe: () => ({}) };
      if (name.endsWith('/utils.js')) return utils;
      if (name.endsWith('/agentCatalog.js')) return catalog;
      if (name.endsWith('/agentActions.js')) return registry;
      if (name.endsWith('/staffClone.js')) return { getDefault: () => engine };
      if (name.endsWith('/staffCloneSlots.js')) return slots;
      if (name.endsWith('/mc.js')) return mc;
      if (name.endsWith('/pathtraversal.js')) return require('../scripts/security/pathtraversal.js');
      if (name.endsWith('/package.json')) return { version: 'test' };
      return {};
    } };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  return sandbox.module.exports;
}

function loadMcp(agent, registry, logs = []) {
  const file = path.join(__dirname, '../routes/mcp.js');
  const sandbox = { module: { exports: {} }, console: { log() {}, error: (...a) => logs.push('MCPERR ' + a.map((x) => (x && x.stack) || String(x)).join(' ')), warn() {} }, setTimeout, clearTimeout, URLSearchParams,
    crypto: crypto.webcrypto,
    require: (name) => {
      if (name === './agent.js') return agent;
      if (name.endsWith('/agentCatalog.js')) return catalog;
      if (name.endsWith('/agentActions.js')) return registry;
      if (name.endsWith('/package.json')) return { version: 'test' };
      return require(name);
    } };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  return sandbox.module.exports;
}

test('clone_server is discoverable and works end to end over MCP with no approval; reads and start_server work on the clone', inTemp(async () => {
  makeCustomerServer('5');
  const { engine } = makeEngine();
  const logs = [];
  const runs = [];
  const mc = { getState: () => 'false', run: (...args) => runs.push(args) };
  const registry = loadRegistry(engine, mc, logs);

  // Action catalog (what Vega's list_hosting_actions reads): lowRisk, label optional.
  const descriptor = registry.descriptors().find((a) => a.verb === 'server.clone');
  assert.ok(descriptor);
  assert.equal(descriptor.lowRisk, true);
  assert.equal(JSON.stringify(descriptor.params.map((p) => [p.key, p.required])), JSON.stringify([['serverId', true], ['label', false]]));
  assert.equal(JSON.stringify(registry.lowRiskActions().map((a) => a.verb).sort()), JSON.stringify(['server.clone', 'server.killStaleStarting', 'server.start']));
  for (const verb of ['server.restart', 'server.stop', 'server.restore', 'server.changeVersion', 'server.setVoiceChatPort', 'node.refreshCode']) {
    const d = registry.descriptors().find((a) => a.verb === verb);
    if (d) assert.equal(d.lowRisk, false, verb);
  }

  const agent = loadAgent(engine, registry, logs, mc);
  for (const name of ['list_server_clones', 'get_clone_progress']) {
    const tool = catalog.TOOLS_BY_NAME.get(name);
    assert.ok(tool, name);
    const route = tool.route.replace(/\{([^}]+)\}/g, ':$1');
    assert.ok(agent.stack.some((layer) => layer.route && layer.route.path === route && layer.route.methods.get), `${name} has a real route`);
  }
  assert.ok(catalog.descriptors().some((d) => d.name === 'get_clone_progress' && d.category === 'Clone'));

  const app = express();
  app.use(express.json());
  app.use('/mcp', loadMcp(agent, registry, logs));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let requestId = 0;
  const rpc = async (method, params) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const call = async (name, args) => {
    const reply = await rpc('tools/call', { name, arguments: args });
    return { isError: reply.result.isError, body: JSON.parse(reply.result.content[0].text) };
  };
  try {
    const list = await rpc('tools/list', {});
    const byName = Object.fromEntries(list.result.tools.map((t) => [t.name, t]));
    const cloneTool = byName.clone_server;
    assert.ok(cloneTool, 'clone_server is on the node MCP');
    assert.deepEqual(cloneTool.inputSchema.required, ['serverId']);
    assert.deepEqual(Object.keys(cloneTool.inputSchema.properties).sort(), ['label', 'serverId']);
    assert.equal(cloneTool.annotations.readOnlyHint, false);
    assert.equal(cloneTool.annotations.destructiveHint, false);
    assert.equal(cloneTool.annotations.idempotentHint, false);
    assert.match(cloneTool.description, /not a consistent snapshot|LIVE SOURCES ARE NOT SNAPSHOTS/);
    assert.equal(byName.list_server_clones.annotations.readOnlyHint, true);
    assert.equal(byName.get_clone_progress.annotations.readOnlyHint, true);
    assert.equal(byName.start_server.annotations.readOnlyHint, false);
    // No arbitrary paths, ports, shell input or delete tool anywhere in the clone surface.
    assert.deepEqual(Object.keys(byName.get_clone_progress.inputSchema.properties), ['id']);
    assert.ok(!list.result.tools.some((t) => /delete|remove|destroy/i.test(t.name)), 'no destructive tool is exposed');
    assert.ok(Object.values(cloneTool.inputSchema.properties).every((p) => p.type === 'string'), 'only a server id and a short label - no paths, ports or commands');

    // Direct call, no proposal: it runs and answers immediately.
    const cloned = await call('clone_server', { serverId: '5', label: 'ticket #600' });
    assert.equal(cloned.isError, false, JSON.stringify(cloned.body));
    assert.equal(cloned.body.ran, true);
    assert.equal(cloned.body.verb, 'server.clone');
    assert.equal(cloned.body.cloneId, '51000');
    assert.equal(cloned.body.sourceId, '5');
    assert.equal(cloned.body.liveSource, false);
    assert.ok(cloned.body.preflight.ok);
    assert.ok(logs.some((line) => /\[agent\] ACTION server\.clone by local via mcp args=\{"serverId":"5","label":"ticket #600"\}/.test(line)), 'audited like every write');

    let progress;
    for (let i = 0; i < 200; i++) {
      progress = await call('get_clone_progress', { id: '51000' });
      if (progress.body.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(progress.isError, false);
    assert.equal(progress.body.status, 'done');
    assert.equal(progress.body.result.state, 'stopped');
    assert.equal(progress.body.result.consistency, 'source-stopped-no-change-observed');
    assert.equal((await call('get_clone_progress', { id: '51999' })).isError, true, 'unknown clone id is a clear tool error');
    assert.equal((await call('get_clone_progress', { id: '../5' })).isError, true);

    const listed = await call('list_server_clones', {});
    assert.equal(listed.isError, false);
    const entry = listed.body.clones.find((c) => c.cloneId === '51000');
    assert.equal(entry.status, 'ready');
    assert.equal(entry.state, 'stopped');
    assert.equal(entry.clone.sourceId, '5');
    assert.equal(entry.clone.label, 'ticket #600');
    assert.equal(listed.body.free, 15);

    // The clone is a normal server to the ordinary read tools: files and config.
    const dir = await call('list_server_directory', { id: '51000', path: 'world' });
    assert.equal(dir.isError, false, JSON.stringify(dir.body) + logs.filter((l) => /ERR/.test(l)).join('\n'));
    assert.ok(dir.body.entries.some((e) => e.name === 'level.dat'));
    const text = await call('read_server_text_file', { id: '51000', path: 'server.properties' });
    assert.equal(text.isError, false, JSON.stringify(text.body) + logs.filter((l) => /ERR/.test(l)).join('\n'));
    assert.match(text.body.content, /level-name=world/);
    const config = await call('get_server_config', { id: '51000' });
    assert.equal(config.isError, false, JSON.stringify(config.body) + logs.filter((l) => /ERR/.test(l)).join('\n'));
    assert.equal(config.body.adminServer, true);
    assert.ok(!config.body.accountId, 'the clone carries no account');

    // ...and staff can start it with the existing low-risk tool; the source is never started.
    const started = await call('start_server', { serverId: '51000' });
    assert.equal(started.isError, false, JSON.stringify(started.body));
    assert.deepEqual(runs, [['51000', undefined, undefined, undefined, undefined, undefined, false]]);

    // Refusals come back as tool errors with the reason, and change nothing.
    for (const [args, pattern] of [[{ serverId: '51000' }, /staff clone slot/], [{ serverId: '999' }, /No server 999/], [{ serverId: '5', label: 'a;b' }, /label may only/], [{ serverId: '../5' }, /not a numeric/]]) {
      const refused = await call('clone_server', args);
      assert.equal(refused.isError, true, JSON.stringify(args));
      assert.equal(refused.body.reason, 'preflight_refused');
      assert.match(refused.body.error, pattern);
      assert.equal(refused.body.ran, false);
    }
    assert.equal((await call('clone_server', {})).isError, true);
    assert.equal(fs.readdirSync('servers').filter((n) => /^51/.test(n)).length, 1, 'only the one clone exists');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}));
