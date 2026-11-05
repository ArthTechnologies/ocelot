const fs = require('fs');
const net = require('net');
const { execFileSync } = require('child_process');
const DAY = 24 * 60 * 60 * 1000;

// A Docker port proxy can accept TCP even when Minecraft is not listening.
// Send a Minecraft status handshake. Any response, timeout or unexpected error
// is inconclusive or live; only a refused/reset/closed connection permits action.
function probe(port, connect = net.createConnection) {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = value => { if (!settled) { settled = true; socket.destroy(); resolve(value); } };
    socket.setTimeout(1500);
    socket.on('connect', () => {
      const host = Buffer.from('localhost');
      const handshake = Buffer.concat([Buffer.from([0, 0, host.length]), host, Buffer.from([port >> 8, port & 255, 1])]);
      socket.write(Buffer.concat([Buffer.from([handshake.length]), handshake, Buffer.from([1, 0])]));
    });
    socket.on('data', () => finish(false));
    socket.on('timeout', () => finish(false));
    socket.on('error', err => finish(err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET'));
    socket.on('close', () => finish(true));
  });
}

function containerStartedAt(port, run = execFileSync) {
  const ids = run('docker', ['ps', '--filter', `publish=${port}`, '--format', '{{.ID}}'], { encoding: 'utf8', timeout: 3000 }).trim().split(/\s+/).filter(Boolean);
  if (ids.length !== 1 || !/^[a-f0-9]+$/.test(ids[0])) throw new Error('Expected one running container');
  const info = JSON.parse(run('docker', ['inspect', ids[0]], { encoding: 'utf8', timeout: 3000 }));
  if (!Array.isArray(info) || info.length !== 1 || !info[0].State || !info[0].State.Running) throw new Error('Container not running');
  const startedAt = Date.parse(info[0].State.StartedAt);
  if (!Number.isFinite(startedAt)) throw new Error('Unknown container start time');
  // Inspect the container network namespace, not just the host Docker proxy.
  // A live listener is protected even when status queries are disabled.
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const text = run('docker', ['exec', ids[0], 'cat', table], { encoding: 'utf8', timeout: 3000 });
    const lines = text.trim().split(/\r?\n/);
    if (!lines[0] || !lines[0].includes('local_address')) throw new Error('Unreadable socket table');
    for (const line of lines.slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 4 || !/^[0-9A-Fa-f]+:[0-9A-Fa-f]{4}$/.test(fields[1])) throw new Error('Invalid socket table');
      if (fields[3] === '0A' && parseInt(fields[1].split(':')[1], 16) === port) throw new Error('Game port has a listener');
    }
  }
  return startedAt;
}

function createStaleStartKillAction(mc, dependencies = {}) {
  const checkPort = dependencies.probe || probe;
  const now = dependencies.now || Date.now;
  const getStartedAt = dependencies.containerStartedAt || containerStartedAt;
  function evidence(serverId) {
    const no = reason => ({ ok: false, reason });
    if (!/^\d+$/.test(String(serverId))) return no('A numeric serverId is required.');
    const port = 10000 + Number(serverId);
    if (!Number.isSafeInteger(port) || port > 65535) return no('Invalid server port.');
    if (mc.getState(serverId) !== 'starting') return no('Server is not starting.');
    const root = `servers/${serverId}`;
    try {
      const startedAt = getStartedAt(port);
      if (!Number.isFinite(startedAt) || now() - startedAt <= DAY) return no('The current container has not run for over 24 hours.');
      for (const p of [root, `${root}/server.json`]) {
        if (fs.lstatSync(p).isSymbolicLink()) return no('Linked server paths require manual review.');
      }
      const config = JSON.parse(fs.readFileSync(`${root}/server.json`, 'utf8'));
      const base = config.software === 'quilt' ? `${root}/server` : root;
      if (base !== root && fs.lstatSync(base).isSymbolicLink()) return no('Linked server paths require manual review.');
      const logs = `${base}/logs`;
      if (fs.lstatSync(logs).isSymbolicLink()) return no('Linked log paths require manual review.');
      const path = `${logs}/latest.log`;
      const stat = fs.lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) return no('Latest log is not a regular file.');
      const fd = fs.openSync(path, 'r'); fs.closeSync(fd);
      if (!Number.isFinite(stat.mtimeMs) || now() - stat.mtimeMs <= DAY) return no('Latest log is not over 24 hours old.');
      // A newer rotated log makes latest.log unreliable as last activity.
      for (const name of fs.readdirSync(logs)) {
        if (name === 'latest.log') continue;
        if (!/\.log(?:\.gz)?$/.test(name)) continue;
        const other = fs.lstatSync(`${logs}/${name}`);
        if (!other.isFile() || other.isSymbolicLink() || other.mtimeMs > stat.mtimeMs) return no('Other log evidence is newer or uncertain.');
      }
      return { ok: true, port, logModifiedAt: new Date(stat.mtimeMs).toISOString(), effect: `Force stop server ${serverId} using the panel kill lifecycle.` };
    } catch (_) { return no('Container, listener, configuration or log evidence is unavailable or unsafe.'); }
  }
  async function preflight({ serverId }) {
    const first = evidence(serverId);
    if (!first.ok) return first;
    if (!await checkPort(first.port)) return { ok: false, reason: 'The game port responds or its status is uncertain; manual review required.' };
    return evidence(serverId);
  }
  return {
    title: 'Kill a stale starting server',
    description: 'Force stop a server only when panel state is starting, its latest server log is over 24 hours old, the container has no game-port listener, and a local game-port probe finds no responsive service. Refuses uncertain evidence. This can interrupt a process that is still alive but not accepting connections; review the server before calling.',
    params: { serverId: 'Numeric server id.' }, lowRisk: true, mcpName: 'kill_stale_starting_server', preflight,
    async execute(args) {
      const checked = await preflight(args);
      if (!checked.ok) throw new Error(checked.reason);
      // No await between the final filesystem/state check and the existing kill.
      mc.kill(args.serverId);
      return { done: true, detail: `Server ${args.serverId} was sent the panel kill action; verify its state separately.` };
    },
  };
}
module.exports = { createStaleStartKillAction, probe, containerStartedAt };
