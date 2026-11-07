// Plan a minimal in-place edit to the Bedrock listener settings. Do not guess
// when YAML structure is unusual: callers can keep the original configuration.
function planGeyserPort(text, port, options = {}) {
  if (typeof text !== 'string' || !Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: 'Invalid configuration or port.' };
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(newline);
  const starts = [];
  for (let i = 0; i < lines.length; i++) if (/^bedrock\s*:\s*(?:#.*)?$/.test(lines[i])) starts.push(i);
  if (starts.length !== 1) return { ok: false, reason: 'Expected one top-level bedrock section.' };
  const start = starts[0]; let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i]) && !/^#/.test(lines[i])) { end = i; break; }
  }
  const entries = { port: [], 'clone-remote-port': [], transport: [], 'webrtc-port': [] };
  for (let i = start + 1; i < end; i++) {
    const m = lines[i].match(/^([ \t]+)(port|clone-remote-port|transport|webrtc-port)\s*:\s*([^#]*?)(\s*(?:#.*)?)$/);
    if (m && m[1].length === 2 && !m[1].includes('\t')) entries[m[2]].push({ index: i, value: m[3].trim(), comment: m[4] });
  }
  if (entries.port.length !== 1 || Object.values(entries).some(values => values.length > 1)) return { ok: false, reason: 'Bedrock port settings are missing or ambiguous.' };
  lines[entries.port[0].index] = `  port: ${port}${entries.port[0].comment}`;
  if (entries['clone-remote-port'].length) {
    const entry = entries['clone-remote-port'][0];
    lines[entry.index] = `  clone-remote-port: false${entry.comment}`;
  }
  const transport = options.transport || entries.transport[0]?.value.replace(/^["']|["']$/g, '').toLowerCase();
  if (transport === 'nethernet' && entries['webrtc-port'].length) {
    const entry = entries['webrtc-port'][0];
    lines[entry.index] = `  webrtc-port: ${port}${entry.comment}`;
  }
  if (transport === 'both') {
    const gamePort = options.gameUdpPort;
    if (!Number.isInteger(gamePort) || gamePort < 1 || gamePort > 65535 || gamePort === port) return { ok: false, reason: 'Simultaneous transport needs a distinct UDP gameplay port.' };
    let webRtcPort = gamePort;
    if (options.gameUdpInUse !== false) {
      if (options.fallbackUdpInUse !== false || !Number.isInteger(options.fallbackUdpPort) ||
          options.fallbackUdpPort < 1 || options.fallbackUdpPort > 65535 || options.fallbackUdpPort === port) {
        return { ok: false, reason: 'Both available alternative UDP ports are occupied or their availability is unknown.' };
      }
      webRtcPort = options.fallbackUdpPort;
    }
    const entry = entries['webrtc-port'][0];
    if (entry) lines[entry.index] = `  webrtc-port: ${webRtcPort}${entry.comment}`;
    else lines.splice(end, 0, `  webrtc-port: ${webRtcPort}`);
  }
  return { ok: true, text: lines.join(newline) };
}
function configuredWebrtcPort(text) {
  let bedrock = false, values = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^bedrock\s*:\s*(?:#.*)?$/.test(line)) { bedrock = true; continue; }
    if (bedrock && /^\S/.test(line) && !/^#/.test(line)) bedrock = false;
    const match = bedrock && line.match(/^  webrtc-port\s*:\s*(\d+)\s*(?:#.*)?$/);
    if (match) values.push(Number(match[1]));
  }
  return values.length === 1 ? values[0] : null;
}
function configuredGeyserPort(text) {
  if (typeof text !== 'string') return null;
  let inside = false, ports = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^bedrock\s*:\s*(?:#.*)?$/.test(line)) { inside = true; continue; }
    if (inside && /^\S/.test(line) && !/^#/.test(line)) inside = false;
    const match = inside && line.match(/^  port\s*:\s*(\d+)\s*(?:#.*)?$/);
    if (match) ports.push(Number(match[1]));
  }
  return ports.length === 1 && ports[0] > 0 && ports[0] <= 65535 ? ports[0] : null;
}
function externalSignaling(text, flags = '') {
  const override = String(flags).match(/(?:^|\s)-DgeyserSignalingMode=(nxs|hybrid|builtin)(?:\s|$)/i);
  if (override) return override[1].toLowerCase() === 'nxs';
  let bedrock = false, signaling = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^bedrock\s*:\s*(?:#.*)?$/.test(line)) { bedrock = true; continue; }
    if (bedrock && /^\S/.test(line) && !/^#/.test(line)) bedrock = false;
    if (!bedrock) continue;
    if (/^  signaling\s*:\s*(?:#.*)?$/.test(line)) { signaling = true; continue; }
    if (signaling && /^  \S/.test(line)) signaling = false;
    const match = signaling && line.match(/^    mode\s*:\s*["']?(nxs|hybrid|builtin)["']?\s*(?:#.*)?$/i);
    if (match) return match[1].toLowerCase() === 'nxs';
  }
  return false;
}
function hasCustomAdvertiseAddresses(text, flags = '') {
  if (/(?:^|\s)-DgeyserAdvertiseAddresses=\S+/.test(String(flags))) return true;
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(\s*)advertise-addresses\s*:\s*(.*?)\s*(?:#.*)?$/);
    if (!match) continue;
    if (match[2] && match[2] !== '[]' && match[2] !== 'null') return true;
    const indent = match[1].length;
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim() || /^\s*#/.test(lines[j])) continue;
      const leading = (lines[j].match(/^\s*/) || [''])[0].length;
      if (leading <= indent) break;
      if (/^\s*-\s*\S/.test(lines[j])) return true;
    }
  }
  return false;
}
module.exports = { planGeyserPort, configuredGeyserPort, configuredWebrtcPort, externalSignaling, hasCustomAdvertiseAddresses };
