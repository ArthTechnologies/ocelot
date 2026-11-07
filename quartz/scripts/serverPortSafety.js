const path = require('path');
const { execFileSync } = require('child_process');

// Only clean up a container whose server bind mount proves it belongs to this
// slot. Port numbers can also be another server's +33/+66 allocation.
function stopOwnedOnGamePort(id, run = execFileSync, actualPort = 10000 + Number(id)) {
  if (!/^\d+$/.test(String(id))) throw new Error('Invalid server ID.');
  const gamePort = actualPort;
  if (!Number.isSafeInteger(gamePort) || gamePort > 65535) throw new Error('Invalid server game port.');
  const opts = { encoding: 'utf8', timeout: 10000 };
  const output = run('docker', ['ps', '-q', '--no-trunc', '--filter', `publish=${gamePort}`], opts).trim();
  const ids = output ? output.split(/\s+/) : [];
  if (!ids.every(value => /^[a-f0-9]{12,64}$/.test(value))) throw new Error('Unable to verify existing container IDs.');
  const expected = path.resolve('servers', String(id));
  for (const containerId of ids) {
    const info = JSON.parse(run('docker', ['inspect', containerId], opts));
    if (!Array.isArray(info) || info.length !== 1 || !Array.isArray(info[0].Mounts) ||
        !info[0].Mounts.some(m => m.Destination === '/server' && (m.Source === expected || m.Source === path.join(expected, 'server')))) {
      throw new Error(`Game port ${gamePort} belongs to another container; resolve the port conflict before starting.`);
    }
  }
  for (const containerId of ids) {
    try { run('docker', ['stop', '-t', '3', containerId], opts); }
    catch (_) { run('docker', ['kill', containerId], opts); }
  }
}
module.exports = { stopOwnedOnGamePort };
