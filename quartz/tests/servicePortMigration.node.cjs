const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ports = require('../scripts/servicePorts');
const voice = require('../scripts/voiceChat');
const source = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
function temp(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-services-'));
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
function prefix(root, software) {
  const start = source.indexOf('    const makePrefix = () => {');
  const end = source.indexOf('\n    let prefix = makePrefix();', start);
  assert.ok(start > -1 && end > start);
  const ctx = { servicePorts: ports, voiceChat: voice, readGeyserWebrtcPort: () => null, keepsOwnPorts: () => false, server: {}, folder: root, software, port: 10100, probeName: '', allocatedRAM: 2, absolutePath: '/tmp', id: '100', threadsString: '1,2', javaVer: '25' };
  return vm.runInNewContext(source.slice(start, end) + '\nmakePrefix()', ctx);
}
test('adding or removing manually installed Geyser moves only voice UDP when needed', () => temp(root => {
  fs.mkdirSync(path.join(root, 'plugins'));
  fs.writeFileSync(path.join(root, 'plugins', 'voicechat-bukkit.jar'), '');
  assert.equal(ports.voiceOffset(root, 'paper'), 33);
  assert.doesNotMatch(prefix(root, 'paper'), /-p 10133:10133\/tcp/);
  fs.writeFileSync(path.join(root, 'plugins', 'Geyser-Spigot.jar'), '');
  assert.equal(ports.voiceOffset(root, 'paper'), 66);
  const withGeyser = prefix(root, 'paper');
  for (const mapping of ['10100:10100/tcp', '10100:10100/udp', '10133:10133/tcp', '10133:10133/udp', '10166:10166/tcp', '10166:10166/udp']) assert.ok(withGeyser.includes(mapping), mapping);
  fs.unlinkSync(path.join(root, 'plugins', 'Geyser-Spigot.jar'));
  assert.equal(ports.voiceOffset(root, 'paper'), 33);
  assert.doesNotMatch(prefix(root, 'paper'), /-p 10166:10166\/udp/);
}));
test('modded and proxy Geyser paths are detected and disabled jars are ignored', () => temp(root => {
  fs.mkdirSync(path.join(root, 'mods')); fs.mkdirSync(path.join(root, 'plugins'));
  fs.writeFileSync(path.join(root, 'mods', 'Geyser-Fabric.jar'), '');
  fs.writeFileSync(path.join(root, 'plugins', 'Geyser-Velocity.jar.disabled'), '');
  assert.equal(ports.hasGeyser(root, 'fabric'), true);
  assert.equal(ports.hasGeyser(root, 'velocity'), false);
  fs.writeFileSync(path.join(root, 'plugins', 'Geyser-Velocity.jar'), '');
  assert.equal(ports.hasGeyser(root, 'velocity'), true);
  assert.equal(ports.isGeyserJar('mr_wKkoqHrH_Geyser.jar'), true);
  assert.equal(ports.isGeyserJar('geysers-1.20.1.jar'), false);
  assert.equal(ports.isGeyserJar('geysermod-1.20.1.jar'), false);
  assert.equal(ports.geyserConfigRel('fabric'), 'config/Geyser-Fabric/config.yml');
  assert.equal(ports.geyserConfigRel('neoforge'), 'config/Geyser-NeoForge/config.yml');
  assert.equal(ports.geyserConfigRel('velocity'), 'plugins/Geyser-Velocity/config.yml');
  assert.equal(ports.geyserConfigRel('waterfall'), 'plugins/Geyser-BungeeCord/config.yml');
  assert.equal(ports.isGeyserJar('Geyser-BungeeCord.jar'), true);
}));
test('startup preserves both transports or reports game-UDP Query conflict', () => temp(root => {
  const start = source.indexOf('    function buildGeyserConfig(existingPath, existingText) {');
  const end = source.indexOf('\n    function writeGeyserConfig(', start);
  assert.ok(start > -1 && end > start);
  const file = path.join(root, 'geyser.yml');
  fs.writeFileSync(file, 'bedrock:\n  port: 10100\n  transport: both\n  webrtc-port: 12345\nremote:\n  port: 25565\n');
  fs.writeFileSync(path.join(root, 'server.properties'), 'enable-query=false\nquery.port=10100\n');
  const ctx = { fs, voiceChat: voice, software: 'paper', folder: root, port: 10100, startupFlags: '', require: name => require(path.join(__dirname, '../scripts', name)) };
  vm.runInNewContext(source.slice(start,end) + '\nthis.build = buildGeyserConfig;', ctx);
  assert.match(ctx.build(file), /webrtc-port: 10100/);
  fs.writeFileSync(path.join(root, 'server.properties'), 'enable-query=true\nquery.port=10133\n');
  assert.throws(() => ctx.build(file), /Query uses UDP game port \+33/);
  fs.writeFileSync(path.join(root, 'server.properties'), 'enable-query=false\nquery.port=10100\n');
  ctx.startupFlags = '-DgeyserUdpPort=10133 -DgeyserWebrtcPort=10100';
  assert.match(ctx.build(file), /webrtc-port: 10100/);
  ctx.startupFlags = '-DgeyserUdpPort=10100';
  assert.throws(() => ctx.build(file), /startup flag geyserUdpPort/);
  ctx.startupFlags = '';
  fs.writeFileSync(path.join(root, 'server.properties'), 'enable-query=true\nquery.port=10100\n');
  assert.match(ctx.build(file), /webrtc-port: 10166/);
  fs.mkdirSync(path.join(root, 'plugins'));
  fs.writeFileSync(path.join(root, 'plugins', 'voicechat-bukkit.jar'), '');
  assert.throws(() => ctx.build(file), /Geyser port migration failed.*Query/);
  fs.writeFileSync(path.join(root, 'server.properties'), 'enable-query=true\nquery.port=10166\n');
  assert.throws(() => ctx.build(file), /Query and voice chat/);
  assert.match(fs.readFileSync(file, 'utf8'), /port: 10100/);
}));
test('voice host follows the former managed port but custom endpoints are preserved', () => {
  const old = 'port=10133\nvoice_host=voice.example:10133\n';
  const changed = voice.setPortInText(old, 10166, 10133).text;
  assert.equal(changed, 'port=10166\nvoice_host=voice.example:10166\n');
  assert.equal(voice.setPortInText('port=10066\nvoice_host=voice.example:10066\n', 10166, 10133).text, 'port=10166\nvoice_host=voice.example:10166\n');
  assert.equal(voice.setPortInText('port=10133\nvoice_host=custom:1234\n', 10166, 10133).text,
    'port=10166\nvoice_host=custom:1234\n');
});
test('reported Bedrock port follows the existing config across restart migration', () => temp(root => {
  const previous = process.cwd();
  try {
    process.chdir(root);
    fs.mkdirSync('servers/2/plugins/Geyser-Spigot', { recursive: true });
    const file = 'servers/2/plugins/Geyser-Spigot/config.yml';
    fs.writeFileSync(file, 'bedrock:\n  port: 10002\nremote:\n  port: 25565\n');
    const start = source.indexOf('function readGeyserPort('), end = source.indexOf('// Forge/NeoForge', start);
    const context = { voiceChat: voice, servicePorts: ports, fs, require: name => require(path.join(__dirname, '../scripts', name)) };
    vm.runInNewContext(source.slice(start, end) + '\nthis.read = readGeyserPort;', context);
    assert.equal(context.read('2', 'paper'), 10002);
    fs.writeFileSync(file, 'bedrock:\n  port: 10035\nremote:\n  port: 25565\n');
    assert.equal(context.read('2', 'paper'), 10035);
    fs.unlinkSync(file);
    assert.equal(context.read('2', 'paper'), null);
  } finally { process.chdir(previous); }
}));
test('admin servers use their configured game port without changing it', () => temp(root => {
  fs.writeFileSync(path.join(root, 'server.properties'), 'server-port=23000\n');
  assert.equal(ports.actualGamePort(root, 'paper', 102, true), 23000);
  assert.equal(ports.actualGamePort(root, 'paper', 102, false), 10102);
  fs.mkdirSync(path.join(root, 'templates'));
  fs.writeFileSync(path.join(root, 'templates', 'server.properties'), 'server-port=25565\n');
  assert.equal(ports.actualGamePort(root, 'paper', 102, true, path.join(root, 'templates')), 25565);
  fs.writeFileSync(path.join(root, 'velocity.toml'), 'bind = "0.0.0.0:24000"\n');
  assert.equal(ports.actualGamePort(root, 'velocity', 102, true), 24000);
  fs.writeFileSync(path.join(root, 'config.yml'), 'listeners:\n- query_port: 25577\n  host: 0.0.0.0:25577\n');
  assert.equal(ports.actualGamePort(root, 'waterfall', 102, false), 25577);
  fs.unlinkSync(path.join(root, 'server.properties'));
  assert.throws(() => ports.actualGamePort(root, 'fabric', 102, true), /configured game port/);
}));
test('startup config writes preserve settings and refuse linked files and directories', () => temp(root => {
  const previous = process.cwd();
  try {
    process.chdir(root);
    fs.mkdirSync('servers/2/plugins/Geyser-Spigot', { recursive: true });
    const file = 'servers/2/plugins/Geyser-Spigot/config.yml';
    const original = 'bedrock:\n  port: 10002\nremote:\n  port: 25565\n';
    fs.writeFileSync(file, original);
    const start = source.indexOf('    function writeGeyserConfig(rel) {');
    const end = source.indexOf('\n\n    const geyserStampedJar', start);
    const context = { fs, Buffer, id: '2', folder: 'servers/2', software: 'paper',
      buildGeyserConfig: (_file, text) => text.replace('10002', '10035') };
    vm.runInNewContext(source.slice(start,end) + '\nthis.write = writeGeyserConfig;', context);
    context.write('plugins/Geyser-Spigot/config.yml');
    assert.equal(fs.readFileSync(file, 'utf8'), original.replace('10002', '10035'));
    fs.writeFileSync('outside', original); fs.unlinkSync(file); fs.symlinkSync(path.join(root, 'outside'), file);
    assert.throws(() => context.write('plugins/Geyser-Spigot/config.yml'));
    assert.equal(fs.readFileSync('outside', 'utf8'), original);
    fs.unlinkSync(file); fs.linkSync('outside', file);
    assert.throws(() => context.write('plugins/Geyser-Spigot/config.yml'), /unsafe/);
    assert.equal(fs.readFileSync('outside', 'utf8'), original);
  } finally { process.chdir(previous); }
}));
