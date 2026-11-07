const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const voiceChat = require('../scripts/voiceChat.js');
const { createVoicePortAction } = require('../scripts/voiceChatPortAction.js');
const { createStopAction } = require('../scripts/serverStopAction.js');

// A Simple Voice Chat 2.6.x config as the mod writes it: blank bind_address and
// voice_host, CRLF-free, comments that mention "port".
const CONFIG = [
  '# Simple Voice Chat server config v1.0.0',
  '',
  '# The port number to use for the voice chat communication.',
  '# Set this to -1 to use the same port number that is used by the Minecraft server.',
  'port=45999',
  '# Leave blank to use the server-ip property from the server.properties config file',
  'bind_address=',
  'max_voice_distance=48.0',
  'codec=VOIP',
  'mtu_size=1024',
  'voice_host=',
  'allow_recording=true',
  '',
].join('\n');

function inTempDir(fn) {
  return async () => {
    const cwd = process.cwd();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-voice-'));
    try {
      process.chdir(tmp);
      await fn(tmp);
    } finally {
      process.chdir(cwd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

function makeServer(id, software, { jarDir, jar, configRel, config = CONFIG } = {}) {
  const root = voiceChat.serverRoot(id, software);
  fs.mkdirSync(`${root}/plugins`, { recursive: true });
  fs.mkdirSync(`${root}/mods`, { recursive: true });
  fs.writeFileSync(`servers/${id}/server.json`, JSON.stringify({ software, version: '26.2', specialPlugins: [] }));
  if (jar) fs.writeFileSync(`${root}/${jarDir}/${jar}`, 'jar');
  if (configRel) {
    fs.mkdirSync(path.dirname(`${root}/${configRel}`), { recursive: true });
    fs.writeFileSync(`${root}/${configRel}`, config);
  }
  return root;
}

const MOD_CONFIG = 'config/voicechat/voicechat-server.properties';
const PLUGIN_CONFIG = 'plugins/voicechat/voicechat-server.properties';

test('voice port is computed per server from the same constants the docker run line publishes', () => {
  assert.equal(voiceChat.intendedVoicePort('1005'), 11038);
  assert.equal(voiceChat.intendedVoicePort(7), 10040);
  assert.equal(voiceChat.gamePortFor('1005'), 11005);
  const mcSource = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
  assert.match(mcSource, /const portOffset = voiceChat\.GAME_PORT_BASE;/);
  assert.match(mcSource, /-p \$\{port \+ 33\}:\$\{port \+ 33\}\/udp/);
  assert.match(mcSource, /-p \$\{port \+ 66\}:\$\{port \+ 66\}\/udp/);
});

test('detects the plugin and mod builds under the names they are actually installed as', () => {
  for (const name of ['voicechat-fabric-2.6.22+26.2.jar', 'voicechat-bukkit-2.5.26.jar', 'mr_9eGKb6K1_Simple_Voice_Chat.jar',
    'Simple-Voice-Chat.jar', 'voicechat-neoforge-1.21.1-2.5.30.jar', 'cf_416089_CFMod.jar']) {
    assert.equal(voiceChat.isVoiceChatJar(name), true, name);
  }
  for (const name of ['voicechat-fabric-2.6.22.jar.disabled', 'sodium-fabric.jar', 'voicechat-server.properties', 'BlueMap.jar', 'cf_416089_CFMod.jar.disabled', 'cf_999_CFMod.jar']) {
    assert.equal(voiceChat.isVoiceChatJar(name), false, name);
  }
  assert.equal(voiceChat.locationFor('fabric').configRel, MOD_CONFIG);
  for (const software of ['quilt', 'forge', 'NeoForge']) assert.equal(voiceChat.locationFor(software).kind, 'mod');
  for (const software of ['paper', 'spigot', 'velocity', undefined]) assert.equal(voiceChat.locationFor(software).configRel, PLUGIN_CONFIG);
  assert.equal(voiceChat.serverRoot('5', 'quilt'), 'servers/5/server');
});

test('only the port key changes; comments, other keys, blanks and line endings survive', () => {
  const result = voiceChat.setPortInText(CONFIG, 11038);
  assert.equal(result.changed, true);
  assert.deepEqual(result.previous, ['45999']);
  assert.equal(result.text, CONFIG.replace('port=45999', 'port=11038'));
  assert.equal(voiceChat.setPortInText(result.text, 11038).changed, false);

  const crlf = CONFIG.split('\n').join('\r\n');
  assert.equal(voiceChat.setPortInText(crlf, 11038).text, crlf.replace('port=45999', 'port=11038'));

  // Separators Java properties accept, and duplicates (last one wins in Java).
  assert.equal(voiceChat.setPortInText('  port : 1\nport=2\n', 5).text, 'port=5\nport=5\n');
  assert.deepEqual(voiceChat.readPorts('port 24454\nvoice_port=1\n#port=3\n'), ['24454']);

  // Missing key: appended, so the mod doesn't fall back to its 24454 default.
  assert.equal(voiceChat.setPortInText('bind_address=\nvoice_host=', 10040).text, 'bind_address=\nvoice_host=\nport=10040\n');
});

test('start-time sync rewrites the Fabric mod config and keeps the plugin path working', inTempDir(() => {
  const fabric = makeServer('1005', 'fabric', { jarDir: 'mods', jar: 'voicechat-fabric-2.6.22+26.2.jar', configRel: MOD_CONFIG });
  const result = voiceChat.syncVoicePort(fabric, 'fabric', voiceChat.intendedVoicePort('1005'));
  assert.equal(result.installed, true);
  assert.equal(result.configured, true);
  assert.equal(result.location, 'mod');
  assert.equal(fs.readFileSync(`${fabric}/${MOD_CONFIG}`, 'utf8'), CONFIG.replace('port=45999', 'port=11038'));

  const paper = makeServer('12', 'paper', { jarDir: 'plugins', jar: 'mr_9eGKb6K1_Simple_Voice_Chat.jar', configRel: PLUGIN_CONFIG });
  assert.equal(voiceChat.syncVoicePort(paper, 'paper', voiceChat.intendedVoicePort('12')).configured, true);
  assert.match(fs.readFileSync(`${paper}/${PLUGIN_CONFIG}`, 'utf8'), /^port=10045$/m);

  const quilt = makeServer('13', 'quilt', { jarDir: 'mods', jar: 'voicechat-quilt.jar', configRel: MOD_CONFIG });
  assert.equal(quilt, 'servers/13/server');
  voiceChat.syncVoicePort(quilt, 'quilt', 10046);
  assert.match(fs.readFileSync(`${quilt}/${MOD_CONFIG}`, 'utf8'), /^port=10046$/m);
}));

test('start-time sync leaves stale, missing and linked configs alone', inTempDir((tmp) => {
  // Fabric server with a plugin left over from an earlier Paper install: the
  // plugin never loads, so its config is not touched.
  const fabric = makeServer('20', 'fabric', { jarDir: 'plugins', jar: 'voicechat-bukkit.jar', configRel: PLUGIN_CONFIG });
  assert.equal(voiceChat.syncVoicePort(fabric, 'fabric', 10053).installed, false);
  assert.equal(fs.readFileSync(`${fabric}/${PLUGIN_CONFIG}`, 'utf8'), CONFIG);

  // Jar installed, config not generated yet: pending, nothing created.
  const fresh = makeServer('21', 'fabric', { jarDir: 'mods', jar: 'voicechat-fabric.jar' });
  const pending = voiceChat.syncVoicePort(fresh, 'fabric', 10054);
  assert.equal(pending.pending, true);
  assert.equal(fs.existsSync(`${fresh}/config`), false);

  // Symlinked config pointing outside the server: never followed.
  const outside = path.join(tmp, 'outside.properties');
  fs.writeFileSync(outside, CONFIG);
  const linked = makeServer('22', 'fabric', { jarDir: 'mods', jar: 'voicechat-fabric.jar' });
  fs.mkdirSync(`${linked}/config/voicechat`, { recursive: true });
  fs.symlinkSync(outside, `${linked}/${MOD_CONFIG}`);
  const skipped = voiceChat.syncVoicePort(linked, 'fabric', 10055);
  assert.equal(skipped.configured, false);
  assert.match(skipped.skipped, /symbolic link/);
  assert.equal(fs.readFileSync(outside, 'utf8'), CONFIG);

  // Symlinked directory along the way.
  const linkedDir = makeServer('23', 'fabric', { jarDir: 'mods', jar: 'voicechat-fabric.jar' });
  fs.mkdirSync(path.join(tmp, 'elsewhere/voicechat'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'elsewhere/voicechat/voicechat-server.properties'), CONFIG);
  fs.symlinkSync(path.join(tmp, 'elsewhere'), `${linkedDir}/config`);
  assert.match(voiceChat.syncVoicePort(linkedDir, 'fabric', 10056).skipped, /symbolic link/);
  assert.equal(fs.readFileSync(path.join(tmp, 'elsewhere/voicechat/voicechat-server.properties'), 'utf8'), CONFIG);
}));

test('first boot: the generated config is rewritten once it settles, and the watch is bounded', inTempDir(async () => {
  const root = makeServer('30', 'fabric', { jarDir: 'mods', jar: 'voicechat-fabric.jar' });
  let state = 'starting';
  const configured = await new Promise((resolve, reject) => {
    voiceChat.watchForGeneratedConfig('30', root, 'fabric', 10063, { pollMs: 10, getState: () => state, onConfigured: resolve });
    setTimeout(() => {
      fs.mkdirSync(`${root}/config/voicechat`, { recursive: true });
      fs.writeFileSync(`${root}/${MOD_CONFIG}`, CONFIG);
    }, 30);
    setTimeout(() => reject(new Error('watcher never configured the file')), 2000);
  });
  assert.equal(configured.changed, true);
  assert.deepEqual(configured.previous, ['45999']);
  assert.equal(fs.readFileSync(`${root}/${MOD_CONFIG}`, 'utf8'), CONFIG.replace('port=45999', 'port=10063'));

  // A server that stops before the mod writes its config ends the watch, and
  // a later file is left for the next start's pre-launch sync.
  const other = makeServer('31', 'fabric', { jarDir: 'mods', jar: 'voicechat-fabric.jar' });
  let called = false;
  const timer = voiceChat.watchForGeneratedConfig('31', other, 'fabric', 10064, { pollMs: 10, getState: () => state, onConfigured: () => { called = true; } });
  state = 'false';
  await new Promise((r) => setTimeout(r, 50));
  fs.mkdirSync(`${other}/config/voicechat`, { recursive: true });
  fs.writeFileSync(`${other}/${MOD_CONFIG}`, CONFIG);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(called, false);
  assert.equal(fs.readFileSync(`${other}/${MOD_CONFIG}`, 'utf8'), CONFIG);
  clearInterval(timer);
}));

test('mc.js configureVoiceChat tracks specialPlugins, watches first boots and never throws into run()', inTempDir(async () => {
  const source = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
  const start = source.indexOf('function configureVoiceChat(');
  const fn = source.slice(start, source.indexOf('// A server held for manual mods', start));
  const writes = [];
  const sandbox = {
    voiceChat, servicePorts: require('../scripts/servicePorts.js'), keepsOwnPorts: require('../scripts/staffCloneSlots.js').keepsOwnPorts, console: { log() {} }, terminalOutput: { 40: '' }, state: 'starting',
    utils: { writeJSON: (file, data) => writes.push([file, JSON.parse(JSON.stringify(data))]) },
  };
  sandbox.getState = () => sandbox.state;
  vm.runInNewContext(`${fn}\nthis.configureVoiceChat = configureVoiceChat;`, sandbox);

  const root = makeServer('40', 'fabric', { jarDir: 'mods', jar: 'voicechat-fabric.jar', configRel: MOD_CONFIG });
  const server = { specialPlugins: ['bluemap'] };
  sandbox.configureVoiceChat('40', root, 'fabric', 10040, server, {});
  assert.match(fs.readFileSync(`${root}/${MOD_CONFIG}`, 'utf8'), /^port=10073$/m);
  assert.deepEqual(server.specialPlugins, ['bluemap', 'voicechat']);
  assert.equal(writes.length, 1);

  fs.unlinkSync(`${root}/mods/voicechat-fabric.jar`);
  sandbox.configureVoiceChat('40', root, 'fabric', 10040, server, {});
  assert.deepEqual(server.specialPlugins, ['bluemap']);

  // First boot after install: watched, and the customer is told to restart.
  fs.writeFileSync(`${root}/mods/voicechat-fabric.jar`, 'jar');
  fs.rmSync(`${root}/config`, { recursive: true });
  sandbox.voiceChat = { ...voiceChat, watchForGeneratedConfig: (id, folder, software, port, opts) => {
    opts.onConfigured({ changed: true });
    sandbox.watched = { id, folder, software, port, timeoutMs: opts.timeoutMs };
  } };
  sandbox.configureVoiceChat('40', root, 'fabric', 10040, server, {});
  assert.deepEqual(sandbox.watched, { id: '40', folder: root, software: 'fabric', port: 10073, timeoutMs: 15 * 60 * 1000 });
  assert.match(sandbox.terminalOutput[40], /Simple Voice Chat has been set up on port 10073\. Restart the server/);

  // A broken voice chat install can't fail the start.
  sandbox.voiceChat = { ...voiceChat, syncVoicePort: () => { throw new Error('boom'); } };
  assert.doesNotThrow(() => sandbox.configureVoiceChat('40', root, 'fabric', 10040, server, {}));
}));

test('server.stop waits for the process to exit and never claims a stop it did not see', async () => {
  const cwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-stop-'));
  try {
    process.chdir(tmp);
    fs.mkdirSync('servers/1005', { recursive: true });
    fs.writeFileSync('servers/1005/server.json', '{}');
    const states = { 1005: 'true' };
    const calls = [];
    const mc = {
      getState: (id) => states[id],
      stop: (id, options) => { calls.push(['stop', id, options]); states[id] = 'stopping'; },
      kill: () => calls.push(['kill']),
      getLastExitInfo: () => ({ code: 0, signal: null }),
    };
    const action = createStopAction(mc, { timeoutMs: 200, pollMs: 10 });

    for (const serverId of ['../1005', '1005; rm -rf /', '9']) assert.equal(action.preflight({ serverId }).ok, false, serverId);
    for (const state of ['false', 'stopping', 'installing', 'disconnected']) {
      states[1005] = state;
      assert.equal(action.preflight({ serverId: '1005' }).ok, false, state);
    }
    states[1005] = 'true';
    assert.equal(action.preflight({ serverId: '1005' }).ok, true);
    assert.deepEqual(calls, [], 'preflight changes nothing');

    setTimeout(() => { states[1005] = 'false'; }, 40);
    const stopped = await action.execute({ serverId: '1005' });
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.done, true);
    assert.equal(stopped.state, 'false');
    assert.deepEqual(calls[0], ['stop', '1005', { gracefulOnly: true }]);

    states[1005] = 'true';
    const stuck = await action.execute({ serverId: '1005' });
    assert.equal(stuck.stopped, false);
    assert.equal(stuck.done, false);
    assert.equal(stuck.state, 'stopping');
    assert.ok(!calls.some(([name]) => name === 'kill'), 'never force-kills');
    assert.throws(() => action.execute({ serverId: '1005' }), /already stopping/);
  } finally {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server.setVoiceChatPort only rewrites the port of a stopped server and keeps the original', inTempDir(() => {
  let state = 'false';
  const action = createVoicePortAction({ getState: () => state });
  const root = makeServer('1005', 'fabric', { jarDir: 'mods', jar: 'voicechat-fabric-2.6.22+26.2.jar', configRel: MOD_CONFIG });
  fs.writeFileSync(`${root}/server.properties`, 'server-port=11005\n');
  const args = { serverId: '1005', expectedCurrentPort: '45999' };

  for (const current of ['true', 'starting', 'installing', 'stopping', 'disconnected', undefined, false]) {
    state = current;
    assert.match(action.preflight(args).reason, /Stop it/, current);
    assert.throws(() => action.execute(args), /Stop it/);
  }
  state = 'false';
  for (const serverId of ['../1005', '1005/..', 'abc', '99999999', '55503']) assert.equal(action.preflight({ ...args, serverId }).ok, false, serverId);
  assert.match(action.preflight({ ...args, expectedCurrentPort: '24454' }).reason, /now 45999/);

  const plan = action.preflight(args);
  assert.equal(plan.ok, true);
  assert.equal(plan.path, 'servers/1005/config/voicechat/voicechat-server.properties');
  assert.equal(plan.to, '11038');
  assert.equal(plan.gamePort, 11005);
  assert.equal(fs.existsSync('voice-config-changes'), false, 'preflight is read-only');
  assert.equal(fs.readFileSync(`${root}/${MOD_CONFIG}`, 'utf8'), CONFIG);

  const result = action.execute(args);
  assert.equal(result.done, true);
  assert.equal(result.started, false);
  assert.equal(fs.readFileSync(`${root}/${MOD_CONFIG}`, 'utf8'), CONFIG.replace('port=45999', 'port=11038'));
  assert.equal(fs.readFileSync(`${result.archive}/voicechat-server.properties`, 'utf8'), CONFIG);
  const change = JSON.parse(fs.readFileSync(`${result.archive}/change.json`, 'utf8'));
  assert.equal(change.from, '45999');
  assert.equal(change.to, '11038');
  assert.equal(fs.readFileSync(`${root}/server.properties`, 'utf8'), 'server-port=11005\n', 'Minecraft port untouched');

  // Replaying the approval, or re-proposing once it's correct, does nothing.
  assert.throws(() => action.execute(args), /now 11038/);
  assert.match(action.preflight({ ...args, expectedCurrentPort: '11038' }).reason, /already on port 11038/);
}));

test('server.setVoiceChatPort refuses missing, stale-location, linked and admin configs', inTempDir((tmp) => {
  const action = createVoicePortAction({ getState: () => 'false' });

  makeServer('50', 'fabric', { jarDir: 'mods', jar: 'voicechat-fabric.jar' });
  assert.match(action.preflight({ serverId: '50', expectedCurrentPort: 'none' }).reason, /has not been generated yet/);

  // Plugin config on a Fabric server is not what loads - refused, untouched.
  const stale = makeServer('51', 'fabric', { jarDir: 'plugins', jar: 'voicechat-bukkit.jar', configRel: PLUGIN_CONFIG });
  assert.match(action.preflight({ serverId: '51', expectedCurrentPort: '45999' }).reason, /No Simple Voice Chat mod jar/);
  assert.equal(fs.readFileSync(`${stale}/${PLUGIN_CONFIG}`, 'utf8'), CONFIG);

  const outside = path.join(tmp, 'panel-secret.properties');
  fs.writeFileSync(outside, 'port=1\n');
  const linked = makeServer('52', 'fabric', { jarDir: 'mods', jar: 'voicechat-fabric.jar' });
  fs.mkdirSync(`${linked}/config/voicechat`, { recursive: true });
  fs.symlinkSync(outside, `${linked}/${MOD_CONFIG}`);
  assert.match(action.preflight({ serverId: '52', expectedCurrentPort: '1' }).reason, /symbolic link/);
  assert.throws(() => action.execute({ serverId: '52', expectedCurrentPort: '1' }), /symbolic link/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'port=1\n');

  makeServer('53', 'paper', { jarDir: 'plugins', jar: 'voicechat-bukkit.jar', configRel: PLUGIN_CONFIG });
  fs.writeFileSync('servers/53/server.json', JSON.stringify({ software: 'paper', adminServer: true }));
  assert.match(action.preflight({ serverId: '53', expectedCurrentPort: '45999' }).reason, /Admin servers/);

  // Missing port key: "none" binds it, and the key is added.
  makeServer('54', 'paper', { jarDir: 'plugins', jar: 'voicechat-bukkit.jar', configRel: PLUGIN_CONFIG, config: 'bind_address=\nvoice_host=\n' });
  const added = action.execute({ serverId: '54', expectedCurrentPort: 'none' });
  assert.equal(added.from, 'none');
  assert.equal(fs.readFileSync(`servers/54/${PLUGIN_CONFIG}`, 'utf8'), 'bind_address=\nvoice_host=\nport=10087\n');
}));

test('stop and voice-port verbs are approval-only: listed for Vega, never direct MCP tools', () => {
  const registryFile = path.join(__dirname, '../scripts/agentActions.js');
  const sandbox = { module: { exports: {} }, console, require: (name) => {
    if (name === 'fs') return fs;
    if (name === './mc.js') return { getState: () => 'false' };
    if (['./serverStopAction.js', './voiceChatPortAction.js', './serverVersionAction.js', './nodeRefreshAction.js'].includes(name)) {
      return require(path.join(__dirname, '../scripts', name));
    }
    if (name === './geyserProbe.js') return require('../scripts/geyserProbe.js');
    if (name === './staleStartKillAction.js') return { createStaleStartKillAction: () => ({}) };
    if (name === './staffCloneAction.js') return { createCloneAction: () => ({}) };
    return {};
  } };
  vm.runInNewContext(fs.readFileSync(registryFile, 'utf8'), sandbox);
  const registry = sandbox.module.exports;
  for (const verb of ['server.stop', 'server.setVoiceChatPort', 'geyser.probe']) {
    const descriptor = registry.descriptors().find((a) => a.verb === verb);
    assert.ok(descriptor, verb);
    assert.equal(descriptor.lowRisk, false, verb);
    assert.equal(registry.get(verb).mcpName, undefined, verb);
  }
    // The registry runs in its own vm realm, so compare plain copies.
  const plain = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(registry.descriptors().find((a) => a.verb === 'server.setVoiceChatPort').params.map((p) => p.key)), ['serverId', 'expectedCurrentPort']);
  assert.deepEqual(plain(registry.lowRiskActions().map((a) => a.verb)), ['server.start']);
});

test('a graceful-only stop bypasses the real modded force-kill fallback', () => {
  const source = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
  const stopStart = source.indexOf('function stop(id, options)');
  const stopSource = source.slice(stopStart, source.indexOf('function stopAsync(', stopStart));
  const loopStart = source.indexOf('let count2 = 0;');
  const loopSource = source.slice(loopStart, source.indexOf('eventEmitter.on("writeCmd:"', loopStart));
  let tick;
  const killed = [];
  const sandbox = {
    id: '1005', states: { 1005: 'true' }, gracefulOnlyStops: new Set(),
    isHeldForManualMods: () => false, releaseManualModsHold() {},
    setInterval: (fn) => { tick = fn; return 1; }, clearInterval() {},
    ls: { stdin: { write() {} }, kill: () => killed.push('process') },
    killObstructingProcess: () => killed.push('container'), console: { log() {} },
  };
  vm.runInNewContext(`${stopSource}\nthis.stop = stop;\n${loopSource}`, sandbox);
  sandbox.stop('1005', { gracefulOnly: true });
  for (let i = 0; i < 125; i++) tick();
  assert.equal(sandbox.states[1005], 'stopping');
  assert.deepEqual(killed, []);

  // Calling the panel's existing stop without the option retains its policy.
  sandbox.stop('1005');
  tick();
  assert.equal(sandbox.states[1005], 'false');
  assert.deepEqual(killed, ['container', 'process']);
});

test('nested Quilt roots and hard-linked configs cannot redirect writes', inTempDir((tmp) => {
  const action = createVoicePortAction({ getState: () => 'false' });
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(`${outside}/server/config/voicechat`, { recursive: true });
  fs.mkdirSync(`${outside}/server/mods`, { recursive: true });
  fs.writeFileSync(`${outside}/server/${MOD_CONFIG}`, CONFIG);
  fs.writeFileSync(`${outside}/server/mods/voicechat-quilt.jar`, 'jar');
  fs.mkdirSync('servers', { recursive: true });
  fs.symlinkSync(outside, 'servers/60');
  assert.match(voiceChat.syncVoicePort('servers/60/server', 'quilt', 10093).skipped, /symbolic link/);
  assert.equal(fs.readFileSync(`${outside}/server/${MOD_CONFIG}`, 'utf8'), CONFIG);

  const root = makeServer('61', 'fabric', { jarDir: 'mods', jar: 'voicechat-fabric.jar' });
  fs.mkdirSync(`${root}/config/voicechat`, { recursive: true });
  fs.linkSync(`${outside}/server/${MOD_CONFIG}`, `${root}/${MOD_CONFIG}`);
  assert.match(action.preflight({ serverId: '61', expectedCurrentPort: '45999' }).reason, /hard links/);
  assert.equal(voiceChat.syncVoicePort(root, 'fabric', 10094).configured, false);
  assert.equal(fs.readFileSync(`${outside}/server/${MOD_CONFIG}`, 'utf8'), CONFIG);
}));

test('admin servers retain their voice config and have no generated-config watcher', inTempDir(() => {
  const source = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
  const start = source.indexOf('function configureVoiceChat(');
  const fn = source.slice(start, source.indexOf('// A server held for manual mods', start));
  const root = makeServer('62', 'fabric', { jarDir: 'mods', jar: 'voicechat-fabric.jar', configRel: MOD_CONFIG });
  const sandbox = { voiceChat, servicePorts: require('../scripts/servicePorts.js'), keepsOwnPorts: require('../scripts/staffCloneSlots.js').keepsOwnPorts, console, utils: { writeJSON: () => { throw new Error('unexpected config write'); } } };
  vm.runInNewContext(`${fn}\nthis.configureVoiceChat = configureVoiceChat;`, sandbox);
  sandbox.configureVoiceChat('62', root, 'fabric', 10062, { adminServer: true, specialPlugins: [] });
  assert.equal(fs.readFileSync(`${root}/${MOD_CONFIG}`, 'utf8'), CONFIG);
}));
