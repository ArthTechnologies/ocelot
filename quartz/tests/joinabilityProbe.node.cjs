const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const dgram = require('node:dgram');
const probe = require('../scripts/joinabilityProbe.js');

function write(file, text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
function fixture(fn) {
  const old = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'joinability-'));
  process.chdir(tmp);
  return Promise.resolve().then(fn).finally(() => { process.chdir(old); fs.rmSync(tmp, { recursive: true, force: true }); });
}

// A minimal mock Java status-ping server: replies to any incoming bytes with
// one well-formed Status Response packet built from the module's own wire
// helpers, so the test exercises the real client-side parser end to end.
function mockJavaServer(statusJson) {
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      const response = probe.writePacket(0x00, probe.writeString(JSON.stringify(statusJson)));
      socket.end(response);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function mockBedrockPongServer(serverIdString) {
  const socket = dgram.createSocket('udp4');
  socket.on('message', (msg, rinfo) => {
    const pingTime = msg.slice(1, 9);
    const pong = Buffer.concat([
      Buffer.from([0x1c]),
      pingTime,
      Buffer.alloc(8, 7), // serverGUID, arbitrary
      Buffer.alloc(16, 9), // magic, arbitrary - client doesn't validate it
      (() => { const b = Buffer.alloc(2); b.writeUInt16BE(Buffer.byteLength(serverIdString), 0); return b; })(),
      Buffer.from(serverIdString, 'utf8'),
    ]);
    socket.send(pong, rinfo.port, rinfo.address);
  });
  return new Promise((resolve) => socket.bind(0, '127.0.0.1', () => resolve(socket)));
}

function silentUdpServer() {
  const socket = dgram.createSocket('udp4');
  socket.on('message', () => { /* deliberately never replies */ });
  return new Promise((resolve) => socket.bind(0, '127.0.0.1', () => resolve(socket)));
}

// ---------------------------------------------------------------------------
// readBoolProperty / configFacts
// ---------------------------------------------------------------------------

test('readBoolProperty reads configured true/false and distinguishes missing/not_found/ambiguous/invalid', () => fixture(() => {
  write('servers/1/server.properties', 'white-list=true\nenforce-whitelist=false\nonline-mode=maybe\n# white-list=false\n');
  const root = path.resolve('servers/1');
  assert.deepEqual(probe.readBoolProperty(root, 'white-list'), { status: 'configured', value: true });
  assert.deepEqual(probe.readBoolProperty(root, 'enforce-whitelist'), { status: 'configured', value: false });
  assert.equal(probe.readBoolProperty(root, 'online-mode').status, 'invalid');
  assert.equal(probe.readBoolProperty(root, 'pvp').status, 'not_found');
  assert.equal(probe.readBoolProperty(path.resolve('servers/999'), 'white-list').status, 'missing');
}));

test('readBoolProperty reports ambiguous on a duplicated key and unsafe on a symlinked properties file', () => fixture(() => {
  write('servers/1/server.properties', 'white-list=true\nwhite-list=false\n');
  assert.equal(probe.readBoolProperty(path.resolve('servers/1'), 'white-list').status, 'ambiguous');

  write('real/server.properties', 'white-list=true\n');
  fs.mkdirSync('servers/2', { recursive: true });
  fs.symlinkSync(path.resolve('real/server.properties'), path.resolve('servers/2/server.properties'));
  assert.equal(probe.readBoolProperty(path.resolve('servers/2'), 'white-list').status, 'unsafe');
}));

test('configFacts distinguishes white-list from enforce-whitelist and never conflates them', () => fixture(() => {
  write('servers/1/server.properties', 'white-list=false\nenforce-whitelist=true\nonline-mode=true\nrcon.password=NEVER_EXPOSE\n');
  const facts = probe.configFacts(path.resolve('servers/1'));
  assert.equal(facts.whiteList.value, false);
  assert.equal(facts.enforceWhitelist.value, true);
  assert.equal(facts.geyserInstalled, false);
  assert.equal(facts.transportHints.status, 'not_applicable');
  assert.match(facts.caveat, /do not treat enforceWhitelist as/);
  assert.doesNotMatch(JSON.stringify(facts), /NEVER_EXPOSE/);
}));

test('geyserInstalled and scanGeyserConfigForTransportHints report presence without assuming a schema', () => fixture(() => {
  const root = path.resolve('servers/1');
  write('servers/1/server.properties', 'white-list=false\n');
  assert.equal(probe.geyserInstalled(root), false);
  assert.equal(probe.scanGeyserConfigForTransportHints(root).status, 'no_geyser_config_found');

  write('servers/1/plugins/cx_geyser-spigot_Geyser.jar', '');
  assert.equal(probe.geyserInstalled(root), true);
  write('servers/1/plugins/Geyser-Spigot/config.yml', 'bedrock:\n  port: 19132\nremote:\n  port: 25565\n');
  assert.equal(probe.scanGeyserConfigForTransportHints(root).status, 'no_keys_found');

  write('servers/1/plugins/Geyser-Spigot/config.yml', 'bedrock:\n  port: 19132\n  nethernet-signaling: builtin\n');
  const hints = probe.scanGeyserConfigForTransportHints(root);
  assert.equal(hints.status, 'keys_found');
  assert.equal(hints.lines.length, 1);
}));

test('scanLatestLogForSignalingAnnouncement is a bounded log read, not a network probe', () => fixture(() => {
  const root = path.resolve('servers/1');
  assert.equal(probe.scanLatestLogForSignalingAnnouncement(root).status, 'missing');

  write('servers/1/logs/latest.log', '[INFO] Server started\n[INFO] nothing relevant here\n');
  const none = probe.scanLatestLogForSignalingAnnouncement(root);
  assert.equal(none.status, 'no_announcement_found');
  assert.match(none.note, /Does not prove signaling is absent/);

  write('servers/1/logs/latest.log', '[INFO] Geyser NetherNet signaling channel ready\n');
  assert.equal(probe.scanLatestLogForSignalingAnnouncement(root).status, 'announcement_found');
}));

// ---------------------------------------------------------------------------
// javaProbe (real TCP, loopback-only mock servers)
// ---------------------------------------------------------------------------

test('javaProbe reports SUCCESS and parses status fields from a real mock server', async () => {
  const server = await mockJavaServer({ version: { name: '1.20.1', protocol: 763 }, players: { online: 2, max: 20 }, description: 'A Server' });
  try {
    const port = server.address().port;
    const result = await probe.javaProbe('127.0.0.1', port);
    assert.equal(result.tcpConnect.verdict, 'SUCCESS');
    assert.equal(result.statusPing.verdict, 'SUCCESS');
    assert.equal(result.statusPing.detail.versionName, '1.20.1');
    assert.equal(result.statusPing.detail.protocolVersion, 763);
    assert.equal(result.statusPing.detail.playersOnline, 2);
  } finally {
    server.close();
  }
});

test('javaProbe reports REJECTED against a closed port (connection refused)', async () => {
  const server = net.createServer();
  const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  await new Promise((resolve) => server.close(resolve));
  const result = await probe.javaProbe('127.0.0.1', port);
  assert.equal(result.tcpConnect.verdict, 'REJECTED');
  assert.equal(result.statusPing.verdict, 'SKIPPED');
});

test('javaProbe reports NO_RESPONSE when connected but the server never replies (never sends a login packet to force one)', async () => {
  const server = net.createServer((socket) => { socket.on('data', () => { /* swallow, never reply */ }); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const result = await probe.javaProbe('127.0.0.1', port);
    assert.equal(result.tcpConnect.verdict, 'SUCCESS');
    assert.equal(result.statusPing.verdict, 'NO_RESPONSE');
  } finally {
    server.close();
  }
});

test('javaProbe reports TRANSPORT_ERROR on a malformed status payload', async () => {
  const server = net.createServer((socket) => { socket.once('data', () => socket.end(Buffer.from([0x02, 0x7f]))); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const result = await probe.javaProbe('127.0.0.1', port);
    assert.equal(result.statusPing.verdict, 'TRANSPORT_ERROR');
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// bedrockPingProbe (real UDP, loopback-only mock servers)
// ---------------------------------------------------------------------------

test('bedrockPingProbe reports SUCCESS and parses the server-id string from a real Unconnected Pong', async () => {
  const server = await mockBedrockPongServer('MCPE;Test Server;713;1.20.1;0;20;123456;Bedrock level;Survival;1');
  try {
    const port = server.address().port;
    const result = await probe.bedrockPingProbe('127.0.0.1', port);
    assert.equal(result.verdict, 'SUCCESS');
    assert.match(result.detail.serverIdString, /^MCPE;/);
  } finally {
    server.close();
  }
});

test('bedrockPingProbe reports NO_RESPONSE after its bounded retry budget when nothing replies (UDP silence is not treated as "closed")', async () => {
  const server = await silentUdpServer();
  try {
    const port = server.address().port;
    const result = await probe.bedrockPingProbe('127.0.0.1', port);
    assert.equal(result.verdict, 'NO_RESPONSE');
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// survey() orchestration
// ---------------------------------------------------------------------------

test('survey refuses a non-numeric id without touching the network', () => fixture(async () => {
  const result = await probe.survey({ id: '../etc', getState: () => 'true' });
  assert.equal(result.error, 'invalid_id');
}));

test('survey reports server_not_found for an id with no server.json', () => fixture(async () => {
  const result = await probe.survey({ id: '424242', getState: () => 'true' });
  assert.equal(result.error, 'server_not_found');
}));

test('survey SKIPs every network probe and explains why when the server is not running', () => fixture(async () => {
  write('servers/5/server.json', JSON.stringify({ software: 'paper', version: '1.20.1' }));
  write('servers/5/server.properties', 'white-list=false\n');
  const result = await probe.survey({ id: '5', getState: () => 'false' });
  assert.equal(result.java.tcpConnect.verdict, 'SKIPPED');
  assert.equal(result.java.statusPing.verdict, 'SKIPPED');
  assert.equal(result.bedrock.unconnectedPing.verdict, 'SKIPPED');
  assert.equal(result.vantage, 'node-local');
  assert.match(result.limitations[0], /not "true"/);
}));

test('survey against a live mock Java server discloses node-local vantage and skips Bedrock without a Geyser jar', () => fixture(async () => {
  const id = '40321';
  const port = 10000 + parseInt(id, 10); // must match voiceChat.gamePortFor(id)
  write(`servers/${id}/server.json`, JSON.stringify({ software: 'paper', version: '1.20.1' }));
  write(`servers/${id}/server.properties`, 'white-list=false\nenforce-whitelist=true\nonline-mode=true\nrcon.password=NEVER_EXPOSE\n');
  const server = net.createServer((socket) => {
    socket.once('data', () => socket.end(probe.writePacket(0x00, probe.writeString(JSON.stringify({ version: { name: '1.20.1', protocol: 763 }, players: { online: 0, max: 20 } })))));
  });
  await new Promise((resolve, reject) => server.listen(port, '127.0.0.1', resolve).on('error', reject));
  try {
    const result = await probe.survey({ id, getState: () => 'true' });
    assert.equal(result.vantage, 'node-local');
    assert.equal(result.java.tcpConnect.verdict, 'SUCCESS');
    assert.equal(result.java.statusPing.verdict, 'SUCCESS');
    assert.equal(result.bedrock.unconnectedPing.verdict, 'SKIPPED');
    assert.equal(result.configFacts.whiteList.value, false);
    assert.equal(result.configFacts.enforceWhitelist.value, true);
    assert(result.limitations.some((l) => /cannot establish public/.test(l)));
    assert(result.limitations.some((l) => /does not implement the RakNet connection-negotiation/.test(l)));
    assert.doesNotMatch(JSON.stringify(result), /NEVER_EXPOSE/);
  } finally {
    server.close();
  }
}));

test('survey against a live mock Bedrock responder reports SUCCESS only when a Geyser jar is actually present', () => fixture(async () => {
  const id = '40455';
  const port = 10000 + parseInt(id, 10);
  write(`servers/${id}/server.json`, JSON.stringify({ software: 'paper', version: '1.20.1' }));
  write(`servers/${id}/server.properties`, 'white-list=false\n');
  write(`servers/${id}/plugins/cx_geyser-spigot_Geyser.jar`, '');
  const tcp = net.createServer((socket) => { socket.on('data', () => { /* no Java reply needed for this test */ }); });
  await new Promise((resolve, reject) => tcp.listen(port, '127.0.0.1', resolve).on('error', reject));
  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, rinfo) => {
    const serverIdString = 'MCPE;Test;713;1.20.1;0;20;1;level;Survival;1';
    const pong = Buffer.concat([
      Buffer.from([0x1c]),
      msg.slice(1, 9),
      Buffer.alloc(8, 7),
      Buffer.alloc(16, 9),
      (() => { const b = Buffer.alloc(2); b.writeUInt16BE(Buffer.byteLength(serverIdString), 0); return b; })(),
      Buffer.from(serverIdString, 'utf8'),
    ]);
    udp.send(pong, rinfo.port, rinfo.address);
  });
  await new Promise((resolve, reject) => { udp.bind(port, '127.0.0.1', resolve); udp.once('error', reject); });
  try {
    const result = await probe.survey({ id, getState: () => 'true' });
    assert.equal(result.bedrock.unconnectedPing.verdict, 'SUCCESS');
  } finally {
    tcp.close();
    udp.close();
  }
}));
