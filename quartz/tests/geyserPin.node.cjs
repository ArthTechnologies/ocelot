const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const geyserPin = require('../scripts/geyserPin.js');

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const GEYSER = Buffer.from('geyser preview jar');
const FLOODGATE = Buffer.from('floodgate jar');

function inTmp(fn) {
  return async () => {
    const cwd = process.cwd();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-geyserpin-'));
    try { process.chdir(tmp); await fn(); }
    finally { process.chdir(cwd); fs.rmSync(tmp, { recursive: true, force: true }); }
  };
}

function args(overrides = {}) {
  return {
    serverId: '1011', expectedSoftware: 'paper', expectedVersion: '26.3',
    geyserProject: 'geyserpreview', geyserVersion: 'pr.6712', geyserBuild: '3057', geyserSha256: sha(GEYSER),
    floodgateProject: 'floodgate', floodgateVersion: '2.2.5', floodgateBuild: '141', floodgateSha256: sha(FLOODGATE),
    ...overrides,
  };
}

function fakeFetch(calls, bodies) {
  return async (url) => {
    calls.push(url);
    const body = url.includes('/floodgate/') ? bodies.floodgate : bodies.geyser;
    return { ok: true, status: 200, arrayBuffer: async () => body };
  };
}

test('pin action downloads only verified artifacts and refuses unsafe or stale requests', inTmp(async () => {
  let state = 'false';
  const mc = { getState: () => state };
  const calls = [];
  const bodies = { geyser: GEYSER, floodgate: FLOODGATE };
  const action = geyserPin.createPinAction(mc, fakeFetch(calls, bodies));
  const config = { software: 'paper', version: '26.3', name: 'test', accountId: 'owner' };
  fs.mkdirSync('servers/1011/plugins/Geyser-Spigot', { recursive: true });
  fs.writeFileSync('servers/1011/server.json', JSON.stringify(config));
  fs.writeFileSync('servers/1011/plugins/Geyser-Spigot/config.yml', 'config-version: 8\n');

  for (const serverId of ['../1011', '1011/../x', 'abc']) assert.equal(action.preflight(args({ serverId })).ok, false);
  for (const bad of [
    { geyserProject: 'evil' }, { floodgateProject: 'geyserpreview' }, { geyserVersion: '../../x' },
    { geyserBuild: '1;rm' }, { geyserSha256: 'abc' }, { expectedVersion: '26.2' }, { expectedSoftware: 'fabric' },
  ]) assert.equal(action.preflight(args(bad)).ok, false, JSON.stringify(bad));
  for (const current of ['true', 'starting', 'installing', 'stopping']) {
    state = current; assert.equal(action.preflight(args()).ok, false, current);
  }
  state = 'false';

  const before = fs.readFileSync('servers/1011/server.json');
  const plan = action.preflight(args());
  assert.equal(plan.ok, true);
  assert.match(plan.warnings[0], /preview/);
  assert.equal(plan.sources.geyser, 'https://download.geysermc.org/v2/projects/geyserpreview/versions/pr.6712/builds/3057/downloads/spigot');
  assert.deepEqual(fs.readFileSync('servers/1011/server.json'), before, 'preflight is read-only');
  assert.equal(calls.length, 0, 'preflight does not download');

  // A tampered download is refused and the config is not touched.
  bodies.geyser = Buffer.from('tampered');
  await assert.rejects(action.execute(args()), /sha256/);
  assert.deepEqual(fs.readFileSync('servers/1011/server.json'), before);
  bodies.geyser = GEYSER;

  // A start during the download aborts before the config is written.
  const racing = geyserPin.createPinAction(mc, async (url) => { state = 'starting'; return fakeFetch([], bodies)(url); });
  await assert.rejects(racing.execute(args()), /starting/);
  assert.deepEqual(fs.readFileSync('servers/1011/server.json'), before);
  state = 'false';

  const result = await action.execute(args());
  assert.equal(result.done, true);
  assert.equal(result.started, false);
  const after = JSON.parse(fs.readFileSync('servers/1011/server.json'));
  assert.equal(after.geyserPin.geyser.build, '3057');
  assert.equal(after.geyserPin.floodgate.sha256, sha(FLOODGATE));
  assert.deepEqual({ ...after, geyserPin: undefined }, { ...config, geyserPin: undefined }, 'only geyserPin changes');
  assert.equal(fs.readFileSync('servers/1011/plugins/Geyser-Spigot/config.yml', 'utf8'), 'config-version: 8\n');
  assert.ok(fs.existsSync(path.join(geyserPin.PIN_DIR, geyserPin.pinFileName('geyser', sha(GEYSER)))));

  // Unpin restores the unpinned config exactly.
  const unpin = geyserPin.createUnpinAction(mc);
  state = 'true'; assert.equal(unpin.preflight({ serverId: '1011' }).ok, false);
  state = 'false';
  unpin.execute({ serverId: '1011' });
  assert.deepEqual(JSON.parse(fs.readFileSync('servers/1011/server.json')), config);
  assert.equal(unpin.preflight({ serverId: '1011' }).ok, false, 'nothing left to unpin');
}));

test('start-time pin resolution installs pinned jars and never falls back to node latest', inTmp(async () => {
  const folder = 'servers/7';
  fs.mkdirSync(`${folder}/plugins`, { recursive: true });
  fs.writeFileSync(`${folder}/plugins/cx_geyser-spigot_Geyser.jar`, 'customer current');
  fs.writeFileSync(`${folder}/plugins/cx_floodgate-spigot_Floodgate.jar`, 'customer current fg');

  assert.deepEqual(geyserPin.resolvePin({ software: 'paper' }), { pinned: false });

  const pin = {
    geyser: { project: 'geyserpreview', version: 'pr.6712', build: '3057', sha256: sha(GEYSER) },
    floodgate: { project: 'floodgate', version: '2.2.5', build: '141', sha256: sha(FLOODGATE) },
  };
  // Missing pinned jars: report, copy nothing.
  let resolved = geyserPin.resolvePin({ geyserPin: pin });
  assert.equal(resolved.pinned, true);
  assert.equal(resolved.ok, false);
  assert.match(geyserPin.applyPin(folder, resolved, false), /can't be used/);
  assert.equal(fs.readFileSync(`${folder}/plugins/cx_geyser-spigot_Geyser.jar`, 'utf8'), 'customer current');

  fs.mkdirSync(geyserPin.PIN_DIR, { recursive: true });
  fs.writeFileSync(path.join(geyserPin.PIN_DIR, geyserPin.pinFileName('geyser', sha(GEYSER))), GEYSER);
  fs.writeFileSync(path.join(geyserPin.PIN_DIR, geyserPin.pinFileName('floodgate', sha(FLOODGATE))), FLOODGATE);
  resolved = geyserPin.resolvePin({ geyserPin: pin });
  assert.equal(resolved.ok, true);
  assert.match(geyserPin.applyPin(folder, resolved, false), /pr\.6712 build 3057/);
  assert.deepEqual(fs.readFileSync(`${folder}/plugins/cx_geyser-spigot_Geyser.jar`), GEYSER);
  assert.deepEqual(fs.readFileSync(`${folder}/plugins/cx_floodgate-spigot_Floodgate.jar`), FLOODGATE);

  // An altered pinned jar is refused at start.
  fs.writeFileSync(path.join(geyserPin.PIN_DIR, geyserPin.pinFileName('geyser', sha(GEYSER))), 'swapped');
  assert.match(geyserPin.resolvePin({ geyserPin: pin }).reason, /sha256/);

  // A server without Geyser installed is not given it by a pin.
  fs.writeFileSync(path.join(geyserPin.PIN_DIR, geyserPin.pinFileName('geyser', sha(GEYSER))), GEYSER);
  fs.mkdirSync('servers/8/plugins', { recursive: true });
  assert.equal(geyserPin.applyPin('servers/8', geyserPin.resolvePin({ geyserPin: pin }), false), null);
  assert.equal(fs.existsSync('servers/8/plugins/cx_geyser-spigot_Geyser.jar'), false);
}));

test('mc.js skips node-latest and template Geyser copies for a pinned server', () => {
  const source = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
  const start = source.indexOf('const geyserPinned = geyserPin.resolvePin(server);');
  assert.ok(start > 0);
  const pinnedBranch = source.slice(start, source.indexOf('} else if (software == "paper" || software == "spigot") {', start));
  assert.match(pinnedBranch, /geyserPinned\.pinned/);
  assert.doesNotMatch(pinnedBranch, /geyserStampedJar|template\/downloading|floodgate-spigot\.jar/);
});

test('pin verbs are approval-only and discoverable', () => {
  const mc = { getState: () => 'false' };
  const registryFile = path.join(__dirname, '../scripts/agentActions.js');
  const sandbox = { module: { exports: {} }, console, require: name => {
    if (name === 'fs') return fs;
    if (name === './mc.js') return mc;
    if (name === './geyserPin.js') return geyserPin;
    if (name === './serverVersionAction.js') return require('../scripts/serverVersionAction.js');
    if (name === './nodeRefreshAction.js') return require('../scripts/nodeRefreshAction.js');
    return {};
  }};
  vm.runInNewContext(fs.readFileSync(registryFile, 'utf8'), sandbox);
  const registry = sandbox.module.exports;
  for (const verb of ['server.pinGeyser', 'server.unpinGeyser']) {
    const descriptor = registry.descriptors().find(a => a.verb === verb);
    assert.ok(descriptor, verb);
    assert.equal(descriptor.lowRisk, false);
    assert.equal(registry.lowRiskActions().some(a => a.verb === verb), false);
  }
  assert.equal(registry.descriptors().find(a => a.verb === 'server.pinGeyser').params.length, 11);
});
