const { test } = require('node:test');
const assert = require('node:assert/strict');
const { planGeyserPort, externalSignaling, hasCustomAdvertiseAddresses } = require('../scripts/geyserPortConfig');

test('updates only Bedrock listener settings and preserves comments and remote port', () => {
  const input = 'bedrock:\r\n  port: 10100 # player port\r\n  clone-remote-port: true\r\n  motd1: hello\r\nremote:\r\n  port: 25565\r\n';
  const result = planGeyserPort(input, 10133);
  assert.equal(result.ok, true);
  assert.equal(result.text, input.replace('10100', '10133').replace('clone-remote-port: true', 'clone-remote-port: false'));
});
test('rejects missing or ambiguous listener sections and invalid ports', () => {
  for (const text of ['', 'bedrock:\n  port: 1\n  port: 2\n', 'bedrock:\n  port: 1\nbedrock:\n  port: 2\n', 'bedrock:\n  port: 1\n  clone-remote-port: true\n  clone-remote-port: false\n']) assert.equal(planGeyserPort(text, 10133).ok, false);
  assert.equal(planGeyserPort('bedrock:\n  port: 1\n', 65536).ok, false);
});

test('leaves nested and remote ports intact and is idempotent', () => {
  const input = 'bedrock:\n  port: 19132\n  settings:\n    port: 7\nremote:\n  port: 25565\n';
  const first = planGeyserPort(input, 10033);
  assert.equal(first.ok, true);
  assert.equal(first.text, input.replace('port: 19132', 'port: 10033'));
  assert.equal(planGeyserPort(first.text, 10033).text, first.text);
});

test('preserves simultaneous transport with a free game UDP port', () => {
  const input = 'bedrock:\n  port: 10100\n  transport: both\n  webrtc-port: 19133 # gameplay\nremote:\n  port: 25565\n';
  const result = planGeyserPort(input, 10133, { gameUdpPort: 10100, gameUdpInUse: false });
  assert.equal(result.ok, true);
  assert.equal(result.text, input.replace('port: 10100', 'port: 10133').replace('webrtc-port: 19133', 'webrtc-port: 10100'));
  assert.match(result.text, /transport: both/);
});
test('does not repurpose an occupied or unknown game UDP port', () => {
  const text = 'bedrock:\n  port: 10100\n  transport: both\n';
  assert.equal(planGeyserPort(text, 10133, { gameUdpPort: 10100, gameUdpInUse: true }).ok, false);
  assert.equal(planGeyserPort(text, 10133, { gameUdpPort: 10100 }).ok, false);
});
test('NetherNet follows the new port while retaining its transport', () => {
  const input = 'bedrock:\n  port: 10100\n  transport: nethernet\n  webrtc-port: 10100\n';
  const result = planGeyserPort(input, 10133);
  assert.equal(result.text, input.replace('port: 10100', 'port: 10133').replace('webrtc-port: 10100', 'webrtc-port: 10133'));
});

test('external signaling detection respects config and JVM override', () => {
  const text = 'bedrock:\n  port: 10100\n  signaling:\n    mode: nxs\n';
  assert.equal(externalSignaling(text), true);
  assert.equal(externalSignaling(text, '-DgeyserSignalingMode=builtin'), false);
  assert.equal(externalSignaling(text.replace('mode: nxs', 'mode: builtin')), false);
});

test('dual transport can use +66 UDP when game UDP is occupied and voice is absent', () => {
  const text = 'bedrock:\n  port: 10100\n  transport: both\n  webrtc-port: 0\n';
  const result = planGeyserPort(text, 10133, { gameUdpPort: 10100, gameUdpInUse: true, fallbackUdpPort: 10166, fallbackUdpInUse: false });
  assert.equal(result.ok, true);
  assert.match(result.text, /webrtc-port: 10166/);
  assert.equal(planGeyserPort(text, 10133, { gameUdpPort: 10100, gameUdpInUse: true, fallbackUdpPort: 10166, fallbackUdpInUse: true }).ok, false);
});

test('custom advertised address detection does not expose its value', () => {
  assert.equal(hasCustomAdvertiseAddresses('  advertise-addresses: []\n'), false);
  assert.equal(hasCustomAdvertiseAddresses('  advertise-addresses:\n    - example:1234\n'), true);
  assert.equal(hasCustomAdvertiseAddresses('', '-DgeyserAdvertiseAddresses=example:1234'), true);
});
