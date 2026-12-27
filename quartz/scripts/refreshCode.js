// Keep the handoff until recovery reaches HTTP readiness. Failed startup
// must never treat the preserved containers as stale.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const handoffPath = path.resolve('assets/refresh-code.json');
function docker(args) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
}
function inspect(id) { return JSON.parse(docker(['inspect', id]))[0]; }
function load() {
  if (!fs.existsSync(handoffPath)) return null;
  const saved = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
  if (saved.version !== 1 || saved.root !== process.cwd() || !Array.isArray(saved.servers)) {
    throw new Error('Invalid refreshCode handoff; refusing destructive startup cleanup.');
  }
  return saved;
}
function validateServer(container, id) {
  const root = path.resolve('servers', String(id));
  if (!container.Mounts.some(m => m.Type === 'bind' && m.Source === root && m.Destination === '/server')) {
    throw new Error(`Container ownership mismatch for server ${id}`);
  }
  if (!container.Config.OpenStdin || container.Config.StdinOnce) {
    throw new Error(`Server ${id} needs one normal restart with the updated code before refreshCode can safely detach it.`);
  }
}
function preflight(mc, ftp, config, options = {}) {
  if (String(config.dockerMode) !== 'true') throw new Error('refreshCode requires Docker mode.');
  if (!process.send) throw new Error('Start Quartz with node run.js to enable supervised refreshCode.');
  const savedAt = new Date().toISOString();
  const runtime = mc.snapshotForRefresh(options);
  const ftpState = ftp.snapshotForRefresh();
  const ids = docker(['ps', '-q']).trim().split(/\s+/).filter(Boolean);
  const containers = ids.length ? JSON.parse(docker(['inspect', ...ids])) : [];
  const servers = runtime.map(server => {
    const candidates = containers.filter(c => c.Mounts.some(m => m.Type === 'bind' && m.Source === path.resolve('servers', String(server.id)) && m.Destination === '/server'));
    if (candidates.length !== 1) throw new Error(`Expected exactly one running container for server ${server.id}`);
    if (!candidates[0].State.Running) throw new Error(`Server ${server.id} stopped during preflight.`);
    validateServer(candidates[0], server.id);
    return { ...server, containerId: candidates[0].Id };
  });
  for (const container of containers) {
    const ownedMount = container.Mounts.find(m => m.Type === 'bind' && m.Destination === '/server' &&
      path.dirname(m.Source) === path.resolve('servers'));
    if (ownedMount && !servers.some(server => server.containerId === container.Id)) {
      throw new Error(`Untracked Minecraft container ${container.Id}; recover it before refreshing.`);
    }
  }
  const sftp = containers.find(c => c.Name === '/sftp_server');
  if (!sftp || !sftp.State.Running) throw new Error('FTP container is not running; refreshCode cancelled.');
  const saved = { version: 1, root: process.cwd(), savedAt, servers, ftp: { ...ftpState, containerId: sftp.Id } };
  return saved;
}
function prepare(mc, ftp, config) {
  const saved = preflight(mc, ftp, config);
  fs.writeFileSync(handoffPath + '.tmp', JSON.stringify(saved), { mode: 0o600 });
  fs.renameSync(handoffPath + '.tmp', handoffPath);
  return saved;
}
function restore(saved, mc, ftp) {
  // Validate every identity before attaching anything. Docker failure is fatal,
  // leaving the checkpoint intact and all workloads untouched.
  const live = saved.servers.map(server => ({ server, container: inspect(server.containerId) }));
  for (const { server, container } of live) validateServer(container, server.id);
  const sftp = inspect(saved.ftp.containerId);
  if (sftp.Name !== '/sftp_server' || !sftp.State.Running) throw new Error('Saved FTP container is unavailable; refusing to rebuild it during recovery.');
  ftp.restoreAfterRefresh(saved.ftp);
  for (const { server, container } of live) {
    if (container.State.Running) mc.restoreAfterRefresh(server, saved.savedAt);
  }
}
function complete() { fs.unlinkSync(handoffPath); }
module.exports = { load, preflight, prepare, restore, complete, validateServer };
