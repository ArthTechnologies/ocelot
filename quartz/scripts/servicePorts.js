const fs = require('fs');
const path = require('path');

function isGeyserJar(name) {
  if (typeof name !== 'string' || !/\.jar$/i.test(name)) return false;
  return /^geyser\.jar$/i.test(name) ||
    /^geyser[-_.](?:spigot|velocity|fabric|neoforge|bungeecord)(?:[-_.].*)?\.jar$/i.test(name) ||
    /^cx_geyser-(?:spigot|velocity)_geyser\.jar$/i.test(name) ||
    /^mr_wkkoqhrh_.+\.jar$/i.test(name);
}
function hasGeyser(root, software) {
  const dirs = ['fabric', 'quilt', 'forge', 'neoforge'].includes(String(software).toLowerCase()) ? ['mods'] : ['plugins'];
  for (const dir of dirs) {
    try {
      if (fs.readdirSync(path.join(root, dir)).some(isGeyserJar)) return true;
    } catch (_) {}
  }
  return false;
}
function actualGamePort(root, software, id, keepsOwnPorts, initialTemplateRoot) {
  const assigned = 10000 + Number(id);
  if (!Number.isInteger(assigned) || assigned < 1 || assigned > 65535) throw new Error('Invalid assigned game port.');
  const name = String(software || '').toLowerCase();
  // Waterfall owns its listeners in config.yml; Quartz does not restamp them.
  if (!keepsOwnPorts && name !== 'waterfall') return assigned;
  const file = name === 'velocity' ? 'velocity.toml' : name === 'waterfall' ? 'config.yml' : 'server.properties';
  let text;
  try { text = fs.readFileSync(path.join(name === 'waterfall' ? root : initialTemplateRoot || root, file), 'utf8'); }
  catch (_) {
    if (name === 'waterfall' && initialTemplateRoot) return 25577;
    throw new Error(`Cannot determine the ${initialTemplateRoot ? 'initial ' : ''}configured game port from ${file}.`);
  }
  if (name === 'waterfall') {
    const matches = [...text.matchAll(/^\s*host\s*:\s*["']?[^\n"']*:(\d+)["']?\s*(?:#.*)?$/gm)];
    const values = [...new Set(matches.map(match => Number(match[1])))];
    if (values.length !== 1 || values[0] < 1 || values[0] > 65535) throw new Error('Waterfall needs exactly one configured listener port for this migration.');
    return values[0];
  }
  const match = name === 'velocity' ? text.match(/^\s*bind\s*=\s*"[^"\n]*:(\d+)"\s*$/m) : text.match(/^\s*server-port\s*=\s*(\d+)\s*$/m);
  const port = match && Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Cannot determine this admin server's configured game port from ${file}.`);
  return port;
}
function voiceOffset(root, software) { return hasGeyser(root, software) ? 66 : 33; }
function geyserConfigRel(software) {
  switch (String(software).toLowerCase()) {
    case 'velocity': return 'plugins/Geyser-Velocity/config.yml';
    case 'waterfall': return 'plugins/Geyser-BungeeCord/config.yml';
    case 'fabric': case 'quilt': return 'config/Geyser-Fabric/config.yml';
    case 'neoforge': case 'forge': return 'config/Geyser-NeoForge/config.yml';
    default: return 'plugins/Geyser-Spigot/config.yml';
  }
}
module.exports = { hasGeyser, isGeyserJar, voiceOffset, geyserConfigRel, actualGamePort };
