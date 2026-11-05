const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createStaleStartKillAction, probe, containerStartedAt } = require('../scripts/staleStartKillAction');
const DAY = 86400000;

test('stale-start kill refuses unsafe or uncertain cases and rechecks before kill', async t => {
  const oldCwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-kill-'));
  process.chdir(dir);
  t.after(() => { process.chdir(oldCwd); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync('servers/2/logs', { recursive: true });
  fs.writeFileSync('servers/2/server.json', JSON.stringify({ software: 'vanilla' }));
  fs.writeFileSync('servers/2/logs/latest.log', 'old');
  const now = Math.floor(Date.now() / 1000) * 1000;
  const setLog = time => fs.utimesSync('servers/2/logs/latest.log', time / 1000, time / 1000);
  setLog(now - DAY - 10000);
  let state = 'starting', started = now - DAY - 10000, probeResult = true, killed = 0;
  const mc = { getState: () => state, kill: () => killed++ };
  const action = createStaleStartKillAction(mc, { now: () => now, containerStartedAt: () => started, probe: async () => probeResult });
  assert.equal((await action.preflight({ serverId: '2' })).ok, true);
  for (const bad of ['true', 'false', 'installing', 'stopping', 'disconnected']) {
    state = bad; assert.equal((await action.preflight({ serverId: '2' })).ok, false, bad);
  }
  state = 'starting';
  assert.equal((await action.preflight({ serverId: '../2' })).ok, false);
  assert.equal((await action.preflight({ serverId: '999999' })).ok, false);
  setLog(now - DAY); assert.equal((await action.preflight({ serverId: '2' })).ok, false);
  setLog(now - DAY - 10000);
  started = now - DAY; assert.equal((await action.preflight({ serverId: '2' })).ok, false);
  started = now - DAY - 10000;
  probeResult = false; assert.equal((await action.preflight({ serverId: '2' })).ok, false);
  probeResult = true;
  fs.writeFileSync('servers/2/logs/2026-01-01.log.gz', 'new');
  assert.equal((await action.preflight({ serverId: '2' })).ok, false);
  fs.unlinkSync('servers/2/logs/2026-01-01.log.gz');
  fs.renameSync('servers/2/logs/latest.log', 'servers/2/logs/old');
  assert.equal((await action.preflight({ serverId: '2' })).ok, false);
  fs.symlinkSync('old', 'servers/2/logs/latest.log');
  assert.equal((await action.preflight({ serverId: '2' })).ok, false);
  fs.unlinkSync('servers/2/logs/latest.log');
  fs.renameSync('servers/2/logs/old', 'servers/2/logs/latest.log');
  assert.equal((await action.preflight({ serverId: '2' })).ok, true);
  state = 'true';
  await assert.rejects(action.execute({ serverId: '2' }));
  assert.equal(killed, 0);
  state = 'starting';
  const changing = createStaleStartKillAction(mc, { now: () => now, containerStartedAt: () => started, probe: async () => { setLog(now); return true; } });
  await assert.rejects(changing.execute({ serverId: '2' }));
  assert.equal(killed, 0);
  setLog(now - DAY - 10000);
  await action.execute({ serverId: '2' });
  assert.equal(killed, 1);
});

test('status probe refuses responses and timeouts, permits refused or reset connections', async () => {
  function connection(event, argument) {
    return () => {
      const socket = new EventEmitter();
      socket.setTimeout = () => {};
      socket.destroy = () => {};
      socket.write = () => {};
      process.nextTick(() => socket.emit(event, argument));
      return socket;
    };
  }
  assert.equal(await probe(10002, connection('data', Buffer.from([1]))), false);
  assert.equal(await probe(10002, connection('timeout')), false);
  assert.equal(await probe(10002, connection('error', { code: 'EACCES' })), false);
  assert.equal(await probe(10002, connection('error', { code: 'ECONNREFUSED' })), true);
  assert.equal(await probe(10002, connection('error', { code: 'ECONNRESET' })), true);
});


test('container inspection refuses a listening game port and uncertain socket evidence', () => {
  const header = 'sl local_address rem_address st';
  function runner(table) {
    return (_cmd, args) => {
      if (args[0] === 'ps') return 'abc123';
      if (args[0] === 'inspect') return JSON.stringify([{ State: { Running: true, StartedAt: '2026-01-01T00:00:00Z' } }]);
      return table;
    };
  }
  assert.ok(Number.isFinite(containerStartedAt(10002, runner(header))));
  assert.throws(() => containerStartedAt(10002, runner(header + '\n0: 00000000:2712 00000000:0000 0A')));
  assert.throws(() => containerStartedAt(10002, runner('unreadable')));
});
