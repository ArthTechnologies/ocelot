const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { selectedPort, updateConfig, configuredPort } = require('../scripts/geyserPort');
const mc = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
const template = 'bedrock:\n  port: 11011 # listener\n  clone-remote-port: true\n  motd1: Mine\nremote:\n  port: 25565\n';

test('absent, zero and invalid settings keep the game port; 1 and 2 choose +33 and +66', () => {
  for (const value of [undefined, 0, -1, 3, '1', null]) assert.equal(selectedPort(11011, value), 11011);
  assert.equal(selectedPort(11011, 1), 11044);
  assert.equal(selectedPort(11011, 2), 11077);
});
test('opt-in changes Bedrock port and disables cloning without changing other settings', () => {
  const out = updateConfig(template, 11044, true);
  assert.equal(out, template.replace('port: 11011', 'port: 11044').replace('clone-remote-port: true', 'clone-remote-port: false'));
  assert.equal(configuredPort(out), 11044);
  assert.equal(updateConfig(template, 11011, false), template);
});
test('opt-in refuses a config without a Bedrock port; default preserves previous behavior', () => {
  assert.throws(() => updateConfig('remote:\n  port: 1234\n', 11044, true), /Bedrock port/);
  assert.equal(updateConfig('remote:\n  port: 1234\n', 11011, false), 'remote:\n  port: 1234\n');
});
test('Paper and Velocity write their config before launch, including each selected value', () => {
  const start = mc.indexOf('    function buildGeyserConfig(existingPath) {');
  const end = mc.indexOf('    //copy /assets/template/Geyser-Spigot.jar to folder/plugins', start);
  assert.ok(start > 0 && end > start && end < mc.indexOf('whenClearToBoot(id, heldForModpack', end));
  const script = mc.slice(start, end);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'geyser-optin-'));
  try {
    for (const software of ['paper', 'velocity']) for (const selection of [undefined, 0, 1, 2]) {
      const folder = path.join(root, software + String(selection));
      const dir = software === 'velocity' ? 'Geyser-Velocity' : 'Geyser-Spigot';
      fs.mkdirSync(path.join(folder, 'plugins', dir), {recursive: true});
      const file = path.join(folder, 'plugins', dir, 'config.yml');
      fs.writeFileSync(file, template);
      const fsStub = Object.create(fs);
      fsStub.readdirSync = target => target === 'assets/jars' ? [] : fs.readdirSync(target);
      fsStub.copyFile = (_src, _dst, cb) => cb(null);
      const ctx = { fs: fsStub, software, folder, port: 11011, server: {differentGeyserPort: selection}, isNew: false, keepsOwnPorts: () => false, geyserPort: require('../scripts/geyserPort'), Buffer, setTimeout: () => {}, terminalOutput: {}, id: 1011 };
      vm.runInNewContext(script + '\nthis.launchedPort = geyserPort.configuredPort(fs.readFileSync(' + JSON.stringify(file) + ', "utf8"));', ctx);
      assert.equal(ctx.launchedPort, selectedPort(11011, selection), software + ' ' + selection);
    }
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
test('Docker publishes both protocols on the two existing additional ports', () => {
  const line = mc.split('\n').find(line => line.includes('let prefix = `docker run'));
  for (const fragment of ['${port + 66}:${port + 66}/tcp', '${port + 66}:${port + 66}/udp', '${port + voiceChat.VOICE_PORT_OFFSET}:${port + voiceChat.VOICE_PORT_OFFSET}/tcp', '${port + voiceChat.VOICE_PORT_OFFSET}:${port + voiceChat.VOICE_PORT_OFFSET}/udp']) assert.ok(line.includes(fragment), fragment);
});
test('address reads the current config, not a pending selection', () => {
  const start = mc.indexOf('function readBedrockPort('), end = mc.indexOf('// Forge/NeoForge', start);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'geyser-address-'));
  const previous = process.cwd();
  try {
    process.chdir(root);
    fs.mkdirSync('servers/1011/plugins/Geyser-Spigot', {recursive: true});
    fs.writeFileSync('servers/1011/plugins/Geyser-Spigot/config.yml', template);
    const ctx = {fs, geyserPort: require('../scripts/geyserPort')};
    vm.runInNewContext(mc.slice(start, end) + '\nthis.read = readBedrockPort', ctx);
    assert.equal(ctx.read(1011, {software: 'paper', differentGeyserPort: 1}), 11011);
    fs.writeFileSync('servers/1011/plugins/Geyser-Spigot/config.yml', updateConfig(template, 11044, true));
    assert.equal(ctx.read(1011, {software: 'paper', differentGeyserPort: 1}), 11044);
    assert.equal(ctx.read(1011, {software: 'paper'}), null);
  } finally { process.chdir(previous); fs.rmSync(root, {recursive: true, force: true}); }
});
