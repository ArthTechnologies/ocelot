const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const DAY = 24 * 60 * 60 * 1000;

function readSocketTable(file) {
  const limit = 4 * 1024 * 1024, chunks = []; let total = 0, fd;
  try {
    fd = fs.openSync(file, 'r');
    while (true) {
      const buffer = Buffer.alloc(Math.min(65536, limit + 1 - total));
      const size = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!size) break;
      total += size;
      if (total > limit) throw new Error('Socket table exceeds limit.');
      chunks.push(buffer.subarray(0,size));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Read-only evidence for the narrow stopping case. Never kill by port: that
// can target a different container, and mc.kill() sets false even on errors.
function stoppingIsIdle(id, mc, dependencies) {
  const no = reason => ({ ok:false, reason });
  if (!/^(0|[1-9]\d{0,4})$/.test(id) || 10000 + Number(id) > 65535) return no('Server id cannot be safely checked.');
  try {
    const config = (dependencies.getConfig || (() => require('./utils').getConfig()))();
    if (config.dockerMode !== 'true') return no('Stopping recovery requires Docker mode.');
    if (typeof mc.hasTrackedServerRun !== 'function' || typeof mc.reconcileStaleStopping !== 'function' || typeof mc.restoreStaleStopping !== 'function') return no('Runtime activity cannot be verified.');
    if (mc.hasTrackedServerRun(id)) return no('Server launch, attach, download, or stop callback is still active or uncertain.');
    const port=10000 + Number(id), root=path.resolve('servers', id);
    const run=dependencies.docker || (args => execFileSync('docker', args, { encoding:'utf8', timeout:5000, maxBuffer:65536 }));
    for (const filter of [`volume=${root}`, `publish=${port}`]) {
      if (String(run(['ps','-q','--no-trunc','--filter',filter])).trim()) return no('A running container uses the server directory or game port.');
    }
    const read=dependencies.readSocketTable || readSocketTable;
    for (const name of ['tcp','tcp6','udp','udp6']) {
      const lines=String(read(`/proc/net/${name}`)).trim().split('\n');
      if (!lines[0] || !/local_address/.test(lines[0])) return no('Local network namespace port evidence is invalid.');
      for (const line of lines.slice(1)) {
        const fields=line.trim().split(/\s+/), match=/^[0-9A-Fa-f]+:([0-9A-Fa-f]{4})$/.exec(fields[1] || '');
        if (!match) return no('Local network namespace port evidence is invalid.');
        if (parseInt(match[1],16) === port) return no('A socket in the Quartz network namespace uses the server game port.');
      }
    }
    if (mc.hasTrackedServerRun(id)) return no('Server work began during the check.');
    return { ok:true };
  } catch (_) { return no('Docker, local port, or runtime evidence is unavailable.'); }
}

function createStaleStartKillAction(mc, dependencies = {}) {
  const now = dependencies.now || Date.now;
  function logEvidence(serverId) {
    const no = reason => ({ ok:false, reason });
    const root = `servers/${serverId}`;
    try {
      for (const p of [root, `${root}/server.json`]) if (fs.lstatSync(p).isSymbolicLink()) return no('Linked server paths require manual review.');
      const config = JSON.parse(fs.readFileSync(`${root}/server.json`, 'utf8'));
      const base = config.software === 'quilt' ? `${root}/server` : root;
      if (base !== root && fs.lstatSync(base).isSymbolicLink()) return no('Linked server paths require manual review.');
      const logs = `${base}/logs`;
      if (fs.lstatSync(logs).isSymbolicLink()) return no('Linked log paths require manual review.');
      const names = fs.readdirSync(logs).filter(name => /\.log(?:\.gz)?$/.test(name));
      if (!names.includes('latest.log')) return no('Latest log is missing.');
      let newest = -Infinity;
      for (const name of names) {
        const logfile = `${logs}/${name}`, stat = fs.lstatSync(logfile);
        if (!stat.isFile() || stat.isSymbolicLink() || !Number.isFinite(stat.mtimeMs)) return no('Log evidence is uncertain.');
        const fd = fs.openSync(logfile, 'r'); fs.closeSync(fd);
        newest = Math.max(newest, stat.mtimeMs);
      }
      if (now() - newest <= DAY) return no('The last server log is not over 24 hours old.');
      return { ok:true, logModifiedAt:new Date(newest).toISOString() };
    } catch (_) { return no('Server configuration or log evidence is missing or unreadable.'); }
  }
  function preflight({ serverId }) {
    const no = reason => ({ ok:false, reason });
    if (!/^\d+$/.test(String(serverId))) return no('A numeric serverId is required.');
    const state = mc.getState(serverId);
    if (state !== 'starting' && state !== 'stopping') return no('Server is not starting or stopping.');
    let evidence = logEvidence(serverId);
    if (!evidence.ok) return evidence;
    if (state === 'stopping') {
      const idle = stoppingIsIdle(String(serverId), mc, dependencies);
      if (!idle.ok) return idle;
      evidence = logEvidence(serverId);
      if (!evidence.ok) return evidence;
      if (mc.getState(serverId) !== 'stopping' || mc.hasTrackedServerRun(serverId)) return no('Server state or work changed during the check.');
    }
    return { ok:true, state, logModifiedAt:evidence.logModifiedAt, effect:state === 'starting'
      ? `Force stop server ${serverId} using the panel kill lifecycle.`
      : `Clear stale stopping state for server ${serverId} after verifying no tracked work, container or local game-port socket is active; no process is killed.` };
  }

  return {
    title: 'Recover a stale starting or stopping server',
    description: 'For starting, force stop only when the newest server log is over 24 hours old. For stopping, only reconcile state when the same log check passes and no tracked work, running container or local game-port socket is present. Refuses missing or uncertain evidence. A quiet live server can have an old log and a starting kill may interrupt it.',
    params: { serverId: 'Numeric server id.' }, lowRisk: true, mcpName: 'kill_stale_starting_server', preflight,
    execute(args) {
      const checked = preflight(args);
      if (!checked.ok) throw new Error(checked.reason);
      if (checked.state === 'starting') {
        mc.kill(args.serverId);
        return { done: true, detail: `Server ${args.serverId} was sent the panel kill action; verify its state separately.` };
      }
      if (!mc.reconcileStaleStopping(args.serverId)) throw new Error('State or tracked work changed before reconciliation.');
      const verified = stoppingIsIdle(String(args.serverId), mc, dependencies);
      const state = mc.getState(args.serverId);
      const logs = logEvidence(args.serverId);
      if (!verified.ok || !logs.ok || state !== 'false') {
        const restored = mc.restoreStaleStopping(args.serverId);
        return { done:false, stopped:false, state:mc.getState(args.serverId), restoredStopping:restored,
          detail:'State could not be verified; review the server and port before starting or refreshing.' };
      }
      return { done:true, stopped:null, state, processStatus:'not_observed', detail:`Panel state for server ${args.serverId} is false. No tracked work, matching running container, or game-port socket in Quartz's network namespace was detected. No process was killed; untracked processes elsewhere are not ruled out.` };
    },
  };
}
module.exports = { createStaleStartKillAction, stoppingIsIdle };
