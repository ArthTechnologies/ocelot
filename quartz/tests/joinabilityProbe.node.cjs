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

// Must match the module's own RAKNET_MAGIC exactly - bedrockPingProbe now
// validates this field, so a mock reply with arbitrary magic bytes would be
// rejected as TRANSPORT_ERROR instead of accepted as a genuine Pong.
const RAKNET_MAGIC = Buffer.from([
  0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe, 0xfd, 0xfd, 0xfd, 0xfd, 0x12, 0x34, 0x56, 0x78,
]);

function mockBedrockPongServer(serverIdString) {
  const socket = dgram.createSocket('udp4');
  socket.on('message', (msg, rinfo) => {
    const pingTime = msg.slice(1, 9);
    const pong = Buffer.concat([
      Buffer.from([0x1c]),
      pingTime,
      Buffer.alloc(8, 7), // serverGUID, arbitrary - client doesn't validate it
      RAKNET_MAGIC,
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
  assert.equal(facts.geyserInstalled.status, 'not_detected');
  // Scans run regardless of jar detection, so an untouched server with no
  // Geyser at all still gets a real (empty) answer, not a gated placeholder.
  assert.equal(facts.transportHints.status, 'no_geyser_config_found');
  assert.match(facts.caveat, /do not treat enforceWhitelist as/);
  assert.match(facts.caveat, /does NOT gate the Bedrock network/);
  assert.doesNotMatch(JSON.stringify(facts), /NEVER_EXPOSE/);
}));

test('geyserInstalled and scanGeyserConfigForTransportHints report presence without assuming a schema', () => fixture(() => {
  const root = path.resolve('servers/1');
  write('servers/1/server.properties', 'white-list=false\n');
  assert.equal(probe.geyserInstalled(root).status, 'not_detected');
  assert.equal(probe.scanGeyserConfigForTransportHints(root).status, 'no_geyser_config_found');

  write('servers/1/plugins/cx_geyser-spigot_Geyser.jar', '');
  assert.equal(probe.geyserInstalled(root).status, 'detected');
  write('servers/1/plugins/Geyser-Spigot/config.yml', 'bedrock:\n  port: 19132\nremote:\n  port: 25565\n');
  assert.equal(probe.scanGeyserConfigForTransportHints(root).status, 'no_keys_found');

  write('servers/1/plugins/Geyser-Spigot/config.yml', 'bedrock:\n  port: 19132\n  nethernet-signaling: builtin\n');
  const hints = probe.scanGeyserConfigForTransportHints(root);
  assert.equal(hints.status, 'keys_found');
  assert.equal(hints.lines.length, 1);
}));

test('geyserInstalled reports unreadable (not not_detected) when a jar path cannot be stat-ed for permission reasons', () => fixture(function () {
  if (process.getuid && process.getuid() === 0) {
    this.skip('running as root bypasses permission checks, so this case cannot be exercised here');
    return;
  }
  const root = path.resolve('servers/1');
  write('servers/1/plugins/cx_geyser-spigot_Geyser.jar', '');
  fs.chmodSync(path.join(root, 'plugins'), 0o000);
  try {
    assert.equal(probe.geyserInstalled(root).status, 'unreadable');
  } finally {
    fs.chmodSync(path.join(root, 'plugins'), 0o755);
  }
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

test('scanLatestLogForSignalingAnnouncement reports unreadable, and does not throw, when the log exists but cannot be read', () => fixture(function () {
  if (process.getuid && process.getuid() === 0) {
    this.skip('running as root bypasses permission checks, so this case cannot be exercised here');
    return;
  }
  const root = path.resolve('servers/1');
  write('servers/1/logs/latest.log', '[INFO] Geyser NetherNet signaling channel ready\n');
  const logFile = path.join(root, 'logs', 'latest.log');
  fs.chmodSync(logFile, 0o000);
  try {
    assert.doesNotThrow(() => {
      assert.equal(probe.scanLatestLogForSignalingAnnouncement(root).status, 'unreadable');
    });
  } finally {
    fs.chmodSync(logFile, 0o644);
  }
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

test('bedrockPingProbe ignores a well-formed Pong whose sender does not match the probed host:port, and reports NO_RESPONSE', async () => {
  // The probed port itself never replies; a different socket ("spoofer") on
  // a different port replies instead, simulating unrelated/forged traffic
  // landing on the probe's ephemeral receive socket.
  const target = dgram.createSocket('udp4');
  const spoofer = dgram.createSocket('udp4');
  await new Promise((resolve) => target.bind(0, '127.0.0.1', resolve));
  await new Promise((resolve) => spoofer.bind(0, '127.0.0.1', resolve));
  target.on('message', (msg, rinfo) => {
    const pong = Buffer.concat([
      Buffer.from([0x1c]),
      msg.slice(1, 9),
      Buffer.alloc(8, 7),
      RAKNET_MAGIC,
      Buffer.from([0, 0]),
    ]);
    spoofer.send(pong, rinfo.port, rinfo.address); // sent from spoofer's port, not target's
  });
  try {
    const port = target.address().port;
    const result = await probe.bedrockPingProbe('127.0.0.1', port);
    assert.equal(result.verdict, 'NO_RESPONSE');
  } finally {
    target.close();
    spoofer.close();
  }
});

test('bedrockPingProbe reports TRANSPORT_ERROR on a reply from the right sender with correct echoed timestamp but wrong RakNet magic', async () => {
  const server = dgram.createSocket('udp4');
  await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve));
  server.on('message', (msg, rinfo) => {
    const pong = Buffer.concat([
      Buffer.from([0x1c]),
      msg.slice(1, 9), // correct echoed timestamp
      Buffer.alloc(8, 7),
      Buffer.alloc(16, 0xaa), // wrong magic
      Buffer.from([0, 0]),
    ]);
    server.send(pong, rinfo.port, rinfo.address);
  });
  try {
    const port = server.address().port;
    const result = await probe.bedrockPingProbe('127.0.0.1', port);
    assert.equal(result.verdict, 'TRANSPORT_ERROR');
    assert.match(result.detail, /magic/);
  } finally {
    server.close();
  }
});

test('bedrockPingProbe ignores a reply from the right sender with correct magic but an unechoed timestamp, and reports NO_RESPONSE', async () => {
  const server = dgram.createSocket('udp4');
  await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve));
  server.on('message', (_msg, rinfo) => {
    const neverSentPingTime = Buffer.alloc(8, 0); // not one of this probe's own ping times
    const pong = Buffer.concat([
      Buffer.from([0x1c]),
      neverSentPingTime,
      Buffer.alloc(8, 7),
      RAKNET_MAGIC,
      Buffer.from([0, 0]),
    ]);
    server.send(pong, rinfo.port, rinfo.address);
  });
  try {
    const port = server.address().port;
    const result = await probe.bedrockPingProbe('127.0.0.1', port);
    assert.equal(result.verdict, 'NO_RESPONSE');
  } finally {
    server.close();
  }
});

test('bedrockPingProbe reports TRANSPORT_ERROR when the declared server-id length exceeds the bytes actually received', async () => {
  const server = dgram.createSocket('udp4');
  await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve));
  server.on('message', (msg, rinfo) => {
    const declaredLen = Buffer.alloc(2);
    declaredLen.writeUInt16BE(9999, 0); // far larger than the bytes that actually follow
    const pong = Buffer.concat([
      Buffer.from([0x1c]),
      msg.slice(1, 9),
      Buffer.alloc(8, 7),
      RAKNET_MAGIC,
      declaredLen,
      Buffer.from('short', 'utf8'),
    ]);
    server.send(pong, rinfo.port, rinfo.address);
  });
  try {
    const port = server.address().port;
    const result = await probe.bedrockPingProbe('127.0.0.1', port);
    assert.equal(result.verdict, 'TRANSPORT_ERROR');
    assert.match(result.detail, /declared server-id length/);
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
  assert.match(result.limitations[0], /\(stopped\)/);
}));

test('survey distinguishes "disconnected" from "false" and explicitly does not claim the server is stopped', () => fixture(async () => {
  write('servers/6/server.json', JSON.stringify({ software: 'paper', version: '1.20.1' }));
  write('servers/6/server.properties', 'white-list=false\n');
  const result = await probe.survey({ id: '6', getState: () => 'disconnected' });
  assert.equal(result.bedrock.unconnectedPing.verdict, 'SKIPPED');
  assert.match(result.limitations[0], /does NOT mean the server is stopped/);
}));

test('survey against a live mock Java server discloses node-local vantage and still attempts (but gets no reply on) Bedrock without a Geyser jar', () => fixture(async () => {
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
    // No Geyser jar is present AND nothing is listening on this port's UDP
    // side, but the probe must still be attempted (not SKIPPED) - the fact
    // that geyserInstalled found no jar is informational only. With no UDP
    // responder, the honest result after the retry budget is NO_RESPONSE.
    assert.equal(result.bedrock.unconnectedPing.verdict, 'NO_RESPONSE');
    assert.equal(result.configFacts.geyserInstalled.status, 'not_detected');
    assert.equal(result.configFacts.whiteList.value, false);
    assert.equal(result.configFacts.enforceWhitelist.value, true);
    assert(result.limitations.some((l) => /does NOT establish public\/external reachability/.test(l)));
    assert(result.limitations.some((l) => /does not implement the RakNet connection-negotiation/.test(l)));
    assert(result.limitations.some((l) => /regardless of configFacts\.geyserInstalled/.test(l)));
    assert.doesNotMatch(JSON.stringify(result), /NEVER_EXPOSE/);
  } finally {
    server.close();
  }
}));

test('survey attempts and reports SUCCESS on a live mock Bedrock responder even when no Geyser jar is detected on disk', () => fixture(async () => {
  // This is the direct regression test for review finding #1: geyserInstalled
  // reporting "not_detected" must never suppress the network probe, since a
  // manual Geyser install, native Bedrock support, or a proxy can all answer
  // on this port without leaving one of the known jar filenames behind.
  const id = '40455';
  const port = 10000 + parseInt(id, 10);
  write(`servers/${id}/server.json`, JSON.stringify({ software: 'paper', version: '1.20.1' }));
  write(`servers/${id}/server.properties`, 'white-list=false\n');
  const tcp = net.createServer((socket) => { socket.on('data', () => { /* no Java reply needed for this test */ }); });
  await new Promise((resolve, reject) => tcp.listen(port, '127.0.0.1', resolve).on('error', reject));
  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, rinfo) => {
    const serverIdString = 'MCPE;Test;713;1.20.1;0;20;1;level;Survival;1';
    const pong = Buffer.concat([
      Buffer.from([0x1c]),
      msg.slice(1, 9),
      Buffer.alloc(8, 7),
      RAKNET_MAGIC,
      (() => { const b = Buffer.alloc(2); b.writeUInt16BE(Buffer.byteLength(serverIdString), 0); return b; })(),
      Buffer.from(serverIdString, 'utf8'),
    ]);
    udp.send(pong, rinfo.port, rinfo.address);
  });
  await new Promise((resolve, reject) => { udp.bind(port, '127.0.0.1', resolve); udp.once('error', reject); });
  try {
    const result = await probe.survey({ id, getState: () => 'true' });
    assert.equal(result.configFacts.geyserInstalled.status, 'not_detected');
    assert.equal(result.bedrock.unconnectedPing.verdict, 'SUCCESS');
  } finally {
    tcp.close();
    udp.close();
  }
}));
