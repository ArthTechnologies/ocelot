const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { stopOwnedOnGamePort } = require('../scripts/serverPortSafety');
const id = 'a'.repeat(64);
function fake(mount, calls) {
  return (_binary, args) => {
    calls.push(args);
    if (args[0] === 'ps') return id;
    if (args[0] === 'inspect') return JSON.stringify([{ Mounts: [{ Source: mount, Destination: '/server' }] }]);
    return '';
  };
}
test('stops only a container with the correct server mount', () => {
  const calls = [];
  stopOwnedOnGamePort('2', fake(path.resolve('servers/2'), calls));
  assert.equal(calls[2][0], 'stop');
  assert.equal(calls[2][3], id);
});
test('leaves a different server on the same game port untouched', () => {
  const calls = [];
  assert.throws(() => stopOwnedOnGamePort('2', fake(path.resolve('servers/35'), calls)), /another container/);
  assert.equal(calls.some(args => args[0] === 'stop' || args[0] === 'kill'), false);
});
