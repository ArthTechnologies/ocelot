const fs = require('fs');
const DAY = 24 * 60 * 60 * 1000;

function createStaleStartKillAction(mc, dependencies = {}) {
  const now = dependencies.now || Date.now;
  function preflight({ serverId }) {
    const no = reason => ({ ok: false, reason });
    if (!/^\d+$/.test(String(serverId))) return no('A numeric serverId is required.');
    if (mc.getState(serverId) !== 'starting') return no('Server is not starting.');
    const root = `servers/${serverId}`;
    try {
      for (const p of [root, `${root}/server.json`]) {
        if (fs.lstatSync(p).isSymbolicLink()) return no('Linked server paths require manual review.');
      }
      const config = JSON.parse(fs.readFileSync(`${root}/server.json`, 'utf8'));
      const base = config.software === 'quilt' ? `${root}/server` : root;
      if (base !== root && fs.lstatSync(base).isSymbolicLink()) return no('Linked server paths require manual review.');
      const logs = `${base}/logs`;
      if (fs.lstatSync(logs).isSymbolicLink()) return no('Linked log paths require manual review.');
      const names = fs.readdirSync(logs).filter(name => /\.log(?:\.gz)?$/.test(name));
      if (!names.includes('latest.log')) return no('Latest log is missing.');
      let newest = -Infinity;
      for (const name of names) {
        const path = `${logs}/${name}`;
        const stat = fs.lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink() || !Number.isFinite(stat.mtimeMs)) return no('Log evidence is uncertain.');
        const fd = fs.openSync(path, 'r'); fs.closeSync(fd);
        newest = Math.max(newest, stat.mtimeMs);
      }
      if (now() - newest <= DAY) return no('The last server log is not over 24 hours old.');
      return { ok: true, logModifiedAt: new Date(newest).toISOString(), effect: `Force stop server ${serverId} using the panel kill lifecycle.` };
    } catch (_) { return no('Server configuration or log evidence is missing or unreadable.'); }
  }
  return {
    title: 'Kill a stale starting server',
    description: 'Force stop a server only when panel state is starting and its last server log is over 24 hours old. Refuses missing or unreadable evidence. A quiet live server can have an old log and may be interrupted.',
    params: { serverId: 'Numeric server id.' }, lowRisk: true, mcpName: 'kill_stale_starting_server', preflight,
    execute(args) {
      const checked = preflight(args);
      if (!checked.ok) throw new Error(checked.reason);
      mc.kill(args.serverId);
      return { done: true, detail: `Server ${args.serverId} was sent the panel kill action; verify its state separately.` };
    },
  };
}
module.exports = { createStaleStartKillAction };
