// Manual server.json opt-in. Unrecognised values retain the existing port.
function selectedPort(gamePort, selection) {
  return gamePort + (selection === 1 || selection === 2 ? selection * 33 : 0);
}

function updateConfig(text, port, optIn) {
  let inBedrock = false;
  let found = false;
  const updated = text.replace(/[^\r\n]+/g, line => {
    if (/^bedrock\s*:\s*(?:#.*)?$/.test(line)) { inBedrock = true; return line; }
    if (/^\S/.test(line) && !/^#/.test(line)) inBedrock = false;
    if (inBedrock && /^\s+port\s*:/.test(line) && !found) {
      found = true;
      return line.replace(/^(\s*port\s*:\s*)[^#\s]+/, `$1${port}`);
    }
    if (inBedrock && optIn && /^\s+clone-remote-port\s*:/.test(line)) {
      return line.replace(/^(\s*clone-remote-port\s*:\s*)[^#\s]+/, '$1false');
    }
    return line;
  });
  if (!found && optIn) throw new Error('Geyser config has no Bedrock port');
  return updated;
}

function configuredPort(text) {
  const section = text.match(/^bedrock\s*:\s*(?:#.*)?\r?\n((?:[ \t]+[^\r\n]*\r?\n|\s*\r?\n|[ \t]*#[^\r\n]*\r?\n)*)/m);
  const match = section && section[1].match(/^\s+port\s*:\s*(\d+)\s*(?:#.*)?$/m);
  const port = match && Number(match[1]);
  return port >= 1 && port <= 65535 ? port : null;
}
module.exports = { selectedPort, updateConfig, configuredPort };
