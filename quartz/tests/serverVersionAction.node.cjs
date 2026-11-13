const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createVersionAction } = require('../scripts/serverVersionAction.js');

test('approval-only version change preserves the world and rejects unsafe or stale requests', () => {
  const cwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-version-'));
  let state = 'false';
  const mc = { getState: () => state };
  const action = createVersionAction(mc);
  const args = { serverId: '2', version: '26.1.2', expectedSoftware: 'neoforge', expectedVersion: '1.21.1' };
  const config = { software: 'neoforge', version: '1.21.1', javaVersion: '21', name: 'test', accountId: 'owner', startupFlags: '-Xmx4G' };
  try {
    process.chdir(tmp);
    fs.mkdirSync('servers/2/world', { recursive: true });
    fs.mkdirSync('servers/2/libraries', { recursive: true });
    fs.mkdirSync('servers/2/server/.fabric', { recursive: true });
    fs.mkdirSync('servers/2/mods', { recursive: true });
    fs.mkdirSync('assets/jars', { recursive: true });
    fs.writeFileSync('servers/2/server.json', JSON.stringify(config));
    fs.writeFileSync('servers/2/server.jar', 'old runtime');
    fs.writeFileSync('servers/2/libraries/keep.txt', 'old loader');
    fs.writeFileSync('servers/2/world/level.dat', 'world bytes');
    fs.writeFileSync('servers/2/mods/example.jar', 'mod bytes');
    assert.equal(action.preflight(args).ok, false, 'missing JAR');
    fs.writeFileSync('assets/jars/neoforge-26.1.2-release.jar', 'installer');
    for (const serverId of ['../2', '2/../../other']) assert.equal(action.preflight({ ...args, serverId }).ok, false);
    for (const version of ['../../bad', '1.26.1', 'snapshot', '26.1.2;touch x']) assert.equal(action.preflight({ ...args, version }).ok, false);
    for (const current of ['true', 'starting', 'installing', 'stopping']) {
      state = current; assert.equal(action.preflight(args).ok, false);
    }
    state = 'false';
    assert.equal(action.preflight({ ...args, expectedVersion: '1.20.1' }).ok, false);
    assert.equal(action.preflight({ ...args, expectedSoftware: 'paper' }).ok, false);
    const before = fs.readFileSync('servers/2/server.json');
    const plan = action.preflight(args);
    assert.equal(plan.ok, true);
    assert.equal(plan.to.javaVersion, '25');
    assert.deepEqual(fs.readFileSync('servers/2/server.json'), before, 'preflight is read-only');
    assert.equal(fs.existsSync('version-changes'), false);

    // Simulate a disk failure before committing config; runtime files must roll back.
    const rename = fs.renameSync;
    fs.renameSync = (source, target) => {
      if (source.endsWith('.tmp')) throw new Error('simulated disk failure');
      return rename(source, target);
    };
    try { assert.throws(() => action.execute(args), /simulated disk failure/); }
    finally { fs.renameSync = rename; }
    assert.deepEqual(fs.readFileSync('servers/2/server.json'), before);
    assert.equal(fs.readFileSync('servers/2/libraries/keep.txt', 'utf8'), 'old loader');
    assert.equal(fs.readFileSync('servers/2/server.jar', 'utf8'), 'old runtime');

    const result = action.execute(args);
    assert.equal(result.started, false);
    assert.equal(result.done, true);
    const after = JSON.parse(fs.readFileSync('servers/2/server.json'));
    assert.deepEqual(after, { ...config, version: '26.1.2', javaVersion: '25' });
    assert.deepEqual(fs.readFileSync(`${result.archive}/server.json`), before);
    assert.equal(fs.readFileSync(`${result.archive}/libraries/keep.txt`, 'utf8'), 'old loader');
    assert.equal(fs.existsSync(`${result.archive}/server/.fabric`), true);
    assert.equal(fs.readFileSync('servers/2/world/level.dat', 'utf8'), 'world bytes');
    assert.equal(fs.readFileSync('servers/2/mods/example.jar', 'utf8'), 'mod bytes');
    assert.equal(fs.existsSync('servers/2/libraries'), false);
    assert.equal(action.preflight(args).ok, false, 'stale proposal cannot be replayed');
    assert.throws(() => action.execute(args), /changed since this proposal/);
    assert.equal(action.preflight({ ...args, expectedVersion: '26.1.2', version: '1.21.1' }).ok, false, 'world-format downgrade');
    fs.writeFileSync('servers/2/server.json', JSON.stringify(config));
    fs.mkdirSync('servers/2/world/dimensions/minecraft/overworld', { recursive: true });
    assert.match(action.preflight({ ...args, version: '1.21.10' }).reason, /26\+ world/);

    // Exercise actual registry/queue discovery without loading panel services.
    const registryFile = path.join(__dirname, '../scripts/agentActions.js');
    const sandbox = { module: { exports: {} }, console, require: name => {
      if (name === 'fs') return fs;
      if (name === './mc.js') return mc;
      if (name === './serverVersionAction.js') return { createVersionAction };
      if (name === './nodeRefreshAction.js') return require('../scripts/nodeRefreshAction.js');
      if (name === './serverStopAction.js') return require('../scripts/serverStopAction.js');
      if (name === './voiceChatPortAction.js') return require('../scripts/voiceChatPortAction.js');
      if (name === './geyserProbe.js') return require('../scripts/geyserProbe.js');
      if (name === './staffCloneAction.js') return { createCloneAction: () => ({}) };
      if (name === './staleStartKillAction.js') return require('../scripts/staleStartKillAction.js');
      return {};
    }};
    vm.runInNewContext(fs.readFileSync(registryFile, 'utf8'), sandbox);
    const registry = sandbox.module.exports;
    const descriptor = registry.descriptors().find(a => a.verb === 'server.changeVersion');
    assert.ok(descriptor);
    assert.equal(descriptor.lowRisk, false);
    assert.equal(descriptor.params.length, 4);
    assert.equal(registry.lowRiskActions().some(a => a.verb === 'server.changeVersion'), false);
  } finally {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
