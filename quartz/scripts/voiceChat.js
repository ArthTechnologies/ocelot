const fs = require("fs");
const path = require("path");

// Simple Voice Chat port handling, shared by mc.js (which rewrites the port on
// every start) and the server.setVoiceChatPort agent action (which corrects it
// on a stopped server through Vega).
//
// Voice chat only works on the one UDP port mc.js publishes for it in the
// `docker run` line: the game port + VOICE_PORT_OFFSET. Anything else in
// voicechat-server.properties - the mod's 24454 default, or a port a customer
// typed in - is unreachable from outside the container, so the mod starts
// cleanly and players just never connect. This used to only be handled for the
// Bukkit plugin (plugins/voicechat/...), and only when the jar's file name
// contained "Simple-Voice-Chat" - which neither Modrinth's own file names
// (voicechat-fabric-2.6.22+26.2.jar) nor the panel's installs
// (mr_9eGKb6K1_Simple_Voice_Chat.jar, after sanitizeFilenameComponent) do. The
// mod build on Fabric/Forge/NeoForge/Quilt writes config/voicechat/... instead
// and was never touched at all.

// Mirrors mc.js: a server's game port is GAME_PORT_BASE + its id. mc.js reads
// both constants from here so the published port and the configured port can't
// drift apart.
const GAME_PORT_BASE = 10000;
const VOICE_PORT_OFFSET = 33;
const GEYSER_VOICE_PORT_OFFSET = 66;

const CONFIG_NAME = "voicechat-server.properties";
// Upper bound on a config we'll read. The real file is ~2 KB; anything far
// bigger is not the file this module thinks it is.
const MAX_CONFIG_BYTES = 256 * 1024;

const MOD_LOADERS = new Set(["fabric", "quilt", "forge", "neoforge"]);

// The mod build and the plugin build keep their config in different places.
const LOCATIONS = {
  mod: { kind: "mod", jarDir: "mods", configRel: `config/voicechat/${CONFIG_NAME}` },
  plugin: { kind: "plugin", jarDir: "plugins", configRel: `plugins/voicechat/${CONFIG_NAME}` },
};

function gamePortFor(serverId) {
  return GAME_PORT_BASE + parseInt(serverId, 10);
}

function intendedVoicePort(serverId, geyser = false) {
  return gamePortFor(serverId) + (geyser ? GEYSER_VOICE_PORT_OFFSET : VOICE_PORT_OFFSET);
}

// Which install a server's software would load. A Paper server with a stale
// mod jar left over from a software switch (or the reverse) never loads it, so
// only the location that matches the software is ever touched.
function locationFor(software) {
  return MOD_LOADERS.has(String(software || "").toLowerCase()) ? LOCATIONS.mod : LOCATIONS.plugin;
}

// Quilt servers live one level down (mc.js runs them from servers/{id}/server).
function serverRoot(serverId, software) {
  const base = `servers/${serverId}`;
  return String(software || "").toLowerCase() === "quilt" ? `${base}/server` : base;
}

// Matches Modrinth/CurseForge file names (voicechat-fabric-2.6.22+26.2.jar,
// voicechat-bukkit-2.5.26.jar), the panel's own installs
// ({platform}_{projectId}_{name}.jar, where 9eGKb6K1 is the Modrinth project)
// and the old "Simple-Voice-Chat" check. Disabled jars (.jar.disabled) don't
// load, so they don't count.
function isVoiceChatJar(fileName) {
  if (!/\.jar$/i.test(fileName)) return false;
  // Manifest downloads discard the upstream name. This project's id is
  // listed at https://www.curseforge.com/minecraft/mc-mods/simple-voice-chat.
  if (/^cf_416089_CFMod\.jar$/i.test(fileName)) return true;
  const flat = fileName.toLowerCase().replace(/[^a-z0-9]/g, "");
  return flat.includes("voicechat") || flat.includes("9egkb6k1");
}

function findVoiceChatJars(root, location) {
  const dir = path.join(root, location.jarDir);
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return [];
    return fs.readdirSync(dir).filter(isVoiceChatJar).sort();
  } catch (e) {
    return [];
  }
}

// Resolves a config path under a server root without following links. The
// server folder is customer-writable over SFTP, so a symlinked voicechat
// folder or properties file could otherwise point a panel write at another
// server's files or the panel's own. Returns { ok, fullPath } or
// { ok: false, missing, reason }.
function resolveConfigPath(root, configRel) {
  const segments = configRel.split("/");
  let current = root;
  try {
    // Include the parent of Quilt's nested server root, not just the last
    // directory: a linked servers/{id} must never redirect a panel write.
    const relativeRoot = path.relative(process.cwd(), path.resolve(root));
    if (!relativeRoot || relativeRoot === ".." || relativeRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeRoot)) {
      return { ok: false, missing: false, reason: "Server root is outside the node directory." };
    }
    let prefix = process.cwd();
    for (const segment of relativeRoot.split(path.sep)) {
      prefix = path.join(prefix, segment);
      const stat = fs.lstatSync(prefix);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return { ok: false, missing: false, reason: `${prefix} is not a safe directory (symbolic link or non-directory).` };
    }
  } catch (e) {
    return { ok: false, missing: true, reason: `${root} does not exist.` };
  }
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (e) {
      return { ok: false, missing: true, reason: `${current} does not exist yet.` };
    }
    if (stat.isSymbolicLink()) return { ok: false, missing: false, reason: `${current} is a symbolic link.` };
    const last = i === segments.length - 1;
    if (last && !stat.isFile()) return { ok: false, missing: false, reason: `${current} is not a regular file.` };
    if (last && stat.nlink > 1) return { ok: false, missing: false, reason: `${current} has multiple hard links.` };
    if (!last && !stat.isDirectory()) return { ok: false, missing: false, reason: `${current} is not a directory.` };
    if (last && stat.size > MAX_CONFIG_BYTES) return { ok: false, missing: false, reason: `${current} is unexpectedly large.` };
  }
  return { ok: true, fullPath: current };
}

// Match the exact `port` key. Java properties allow "=", ":" or whitespace
// after the key; a voice_host using the old listener port is updated too.
const PORT_LINE = /^[ \t\f]*port(?:[ \t\f]*[=:][ \t\f]*|[ \t\f]+)(.*?)[ \t\f]*$/;

function readPorts(text) {
  const ports = [];
  for (const raw of text.split("\n")) {
    const match = raw.replace(/\r$/, "").match(PORT_LINE);
    if (match) ports.push(match[1]);
  }
  return ports;
}

// Rewrites every `port` line to `port`, keeping each line's own line ending,
// and appends one if the key is missing (the mod would otherwise fall back to
// its 24454 default). Other settings are retained, except a voice_host port
// matching the old listener follows the new listener.
function setPortInText(text, port) {
  const previous = readPorts(text);
  let changed = false;
  const lines = text.split("\n").map((raw) => {
    const cr = raw.endsWith("\r") ? "\r" : "";
    const line = cr ? raw.slice(0, -1) : raw;
    const host = line.match(/^([ \t]*voice_host[ \t]*=[ \t]*)(.*?)([ \t]*)$/);
    // A voice_host explicitly using the old configured port should follow
    // the listener after a move to another server ID as well as an offset change.
    const oldPort = previous.length === 1 && /^\d+$/.test(previous[0]) ? previous[0] : null;
    if (host && oldPort && Number(oldPort) !== Number(port) && host[2].endsWith(':' + oldPort)) {
      changed = true;
      return host[1] + host[2].slice(0, -oldPort.length) + port + host[3] + cr;
    }
    if (!PORT_LINE.test(line)) return raw;
    const next = `port=${port}`;
    if (line !== next) changed = true;
    return next + cr;
  });
  let result = lines.join("\n");
  if (previous.length === 0) {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    if (result.length > 0 && !result.endsWith("\n")) result += eol;
    result += `port=${port}${eol}`;
    changed = true;
  }
  return { text: result, previous, changed };
}

// Applied by mc.js before every launch. Rewrites the config the server's
// software actually loads when it already exists; when the jar is there but
// the config isn't (first boot after installing it), reports it as pending so
// the caller can watch for the file the mod generates. Never throws - a voice
// chat problem must not stop a server from starting.
function syncVoicePort(root, software, port) {
  const location = locationFor(software);
  const jars = findVoiceChatJars(root, location);
  const result = { installed: jars.length > 0, location: location.kind, configRel: location.configRel, jars, configured: false, pending: false };
  if (!result.installed) return result;
  const resolved = resolveConfigPath(root, location.configRel);
  if (!resolved.ok) {
    result.pending = resolved.missing;
    if (!resolved.missing) result.skipped = resolved.reason;
    return result;
  }
  try {
    const original = fs.readFileSync(resolved.fullPath, "utf8");
    const updated = setPortInText(original, port);
    // Written in place rather than through a temp file + rename, so the file
    // keeps the owner the container (uid 1000) needs to write it back.
    if (updated.changed) fs.writeFileSync(resolved.fullPath, updated.text, "utf8");
    result.configured = true;
    result.changed = updated.changed;
    result.previous = updated.previous;
  } catch (e) {
    result.skipped = e.message;
  }
  return result;
}

// First boot after installing voice chat: the mod writes its config while the
// server starts, after it has already read its (default) port. Watch for that
// file, rewrite it once it has stopped changing, and let the caller tell the
// customer a restart picks it up. Bounded: gives up when the server stops or
// after timeoutMs, and a second start replaces the first watch rather than
// stacking another (the old plugin watcher polled every 10ms forever when the
// config never appeared).
const watchers = new Map();

function stopWatching(serverId) {
  const timer = watchers.get(String(serverId));
  if (timer) clearInterval(timer);
  watchers.delete(String(serverId));
}

function watchForGeneratedConfig(serverId, root, software, port, options) {
  const opts = options || {};
  const pollMs = opts.pollMs || 1000;
  const timeoutMs = opts.timeoutMs || 15 * 60 * 1000;
  const getState = opts.getState || (() => "starting");
  const location = locationFor(software);
  const startedAt = Date.now();
  let lastSignature = null;

  stopWatching(serverId);
  const timer = setInterval(() => {
    if (getState() === "false" || Date.now() - startedAt > timeoutMs) {
      stopWatching(serverId);
      return;
    }
    const resolved = resolveConfigPath(root, location.configRel);
    if (!resolved.ok) {
      if (!resolved.missing) stopWatching(serverId);
      return;
    }
    let stat;
    try {
      stat = fs.statSync(resolved.fullPath);
    } catch (e) {
      return;
    }
    // Only rewrite a file that has stayed the same size and mtime across one
    // poll, so a config the mod is still writing isn't read half-done and
    // written back truncated.
    const signature = `${stat.size}:${stat.mtimeMs}`;
    if (stat.size === 0 || signature !== lastSignature) {
      lastSignature = signature;
      return;
    }
    stopWatching(serverId);
    const result = syncVoicePort(root, software, port);
    if (result.configured && opts.onConfigured) opts.onConfigured(result);
  }, pollMs);
  if (timer.unref) timer.unref();
  watchers.set(String(serverId), timer);
  return timer;
}

module.exports = {
  GAME_PORT_BASE,
  VOICE_PORT_OFFSET,
  GEYSER_VOICE_PORT_OFFSET,
  CONFIG_NAME,
  LOCATIONS,
  gamePortFor,
  intendedVoicePort,
  locationFor,
  serverRoot,
  isVoiceChatJar,
  findVoiceChatJars,
  resolveConfigPath,
  readPorts,
  setPortInText,
  syncVoicePort,
  watchForGeneratedConfig,
  stopWatching,
};
