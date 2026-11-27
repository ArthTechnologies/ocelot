// Whether the panel's Geyser build actually works on a given server version.
// GeyserMC publishes no list of supported Minecraft versions, so this is
// learned from real boots: while a Paper/Spigot server with Geyser starts, its
// console says either that Geyser started or that it failed to enable. The
// first verdict per boot is kept in logs/geyserCompat.json, keyed by software,
// version and Geyser build. The update modals read it through /info/geyser.

const fs = require("fs");

// The second form is Geyser's English initialization-complete message, not
// Paper's generic Done line. This is compatibility evidence, not a Bedrock
// connectivity check; Geyser can log a listener failure before finishing.
const READY = /Started Geyser on/i;
const GEYSER_DONE = /^\s*(?:\[[^\]\r\n]*\]\s*:?\s*)*\[Geyser-Spigot\]\s+Done\s+\(\d+(?:[.,]\d+)?\s*s\)!\s+Run \/geyser help for help!\s*$/i;
const NOT_READY = /Error occurred while (enabling|loading) Geyser|Could not load 'plugins[\\/]cx_geyser|Geyser[^\n]*(is not supported|does not support|doesn't support|unsupported)|\[Geyser-Spigot\]\s+Failed to start Geyser on/i;

// Examine lines in order; a failure on a line takes precedence over success.
function classify(text) {
  for (const line of String(text).split(/\r?\n/)) {
    if (NOT_READY.test(line)) return "notready";
    const prefix = line.slice(0, line.toLowerCase().indexOf("[geyser-spigot]"));
    const errorLevel = /(?:^|[\s\[/])(?:error|warn(?:ing)?|fatal)(?=[\s\]:/]|$)/i.test(prefix);
    if (READY.test(line) || (GEYSER_DONE.test(line) && !errorLevel)) return "ready";
  }
  return null;
}

// The stamped jar scraper.js keeps: geyser-spigot-<base64 "build:time">.jar
function currentBuild(jarDir = "assets/jars") {
  try {
    const jar = fs.readdirSync(jarDir).find((f) => f.startsWith("geyser-spigot-") && f.endsWith(".jar"));
    if (!jar) return null;
    const decoded = Buffer.from(jar.slice("geyser-spigot-".length, -".jar".length), "base64").toString("utf8");
    const build = decoded.split(":")[0];
    return /^\d+$/.test(build) ? build : null;
  } catch (e) {
    return null;
  }
}

function createGeyserCompat({ logPath = "logs/geyserCompat.json", jarDir = "assets/jars" } = {}) {
  const decided = new Set(); // server ids whose current boot already has a verdict
  const pending = new Map(); // unfinished console lines, bounded per server
  const dropping = new Set(); // oversized lines are ignored through their newline

  function read() {
    try {
      return JSON.parse(fs.readFileSync(logPath, "utf8"));
    } catch (e) {
      return {};
    }
  }

  function key(software, version) {
    return String(software).toLowerCase() + "-" + String(version).split("*")[0].trim();
  }

  // run() calls this when a server starts booting.
  function startBoot(id) {
    decided.delete(String(id));
    pending.delete(String(id));
    dropping.delete(String(id));
  }

  // Called with each chunk of console output during a boot.
  function observe(id, server, chunk) {
    if (decided.has(String(id))) return null;
    const software = String((server && server.software) || "").toLowerCase();
    if (software !== "paper" && software !== "spigot") return null;
    const serverId = String(id);
    let text = String(chunk);
    if (dropping.has(serverId)) {
      const end = text.indexOf("\n");
      if (end < 0) return null;
      text = text.slice(end + 1);
      dropping.delete(serverId);
    }
    text = (pending.get(serverId) || "") + text;
    const lines = text.split("\n");
    const tail = lines.pop();
    // Avoid accepting a truncated suffix of an unusually long line.
    if (tail.length > 8192) dropping.add(serverId);
    pending.set(serverId, tail.length <= 8192 ? tail : "");
    let outcome = null;
    for (const line of lines) {
      if (line.length > 8192) continue;
      outcome = classify(line);
      if (outcome) break;
    }
    // Preserve existing immediate handling for old success/failure messages.
    // The new Done form requires a complete line, not a matching prefix.
    if (!outcome && tail.length <= 8192) {
      if (NOT_READY.test(tail)) outcome = "notready";
      else if (READY.test(tail)) outcome = "ready";
    }
    if (!outcome) return null;
    const build = currentBuild(jarDir);
    if (!build) return null;
    decided.add(serverId);
    pending.delete(serverId);
    dropping.delete(serverId);
    const log = read();
    const k = key(software, server.version);
    log[k] = log[k] || {};
    log[k][build] = { status: outcome, at: new Date().toISOString() };
    fs.writeFileSync(logPath, JSON.stringify(log, null, 2));
    return outcome;
  }

  // What the update modal shows for moving to this version with today's build.
  function lookup(software, version) {
    const build = currentBuild(jarDir);
    const entry = build ? (read()[key(software, version)] || {})[build] : undefined;
    return { build, status: entry ? entry.status : "unknown" };
  }

  return { startBoot, observe, lookup };
}

module.exports = { classify, currentBuild, createGeyserCompat };
