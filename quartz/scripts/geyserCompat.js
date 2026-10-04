// Whether the panel's Geyser build actually works on a given server version.
// GeyserMC publishes no list of supported Minecraft versions, so this is
// learned from real boots: while a Paper/Spigot server with Geyser starts, its
// console says either that Geyser started or that it failed to enable. The
// first verdict per boot is kept in logs/geyserCompat.json, keyed by software,
// version and Geyser build. The update modals read it through /info/geyser.

const fs = require("fs");

const READY = /Started Geyser on/i;
const NOT_READY = /Error occurred while (enabling|loading) Geyser|Could not load 'plugins[\\/]cx_geyser|Geyser[^\n]*(is not supported|does not support|doesn't support|unsupported)/i;

// "ready", "notready", or null when the text says nothing either way.
function classify(text) {
  if (READY.test(text)) return "ready";
  if (NOT_READY.test(text)) return "notready";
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
  }

  // Called with each chunk of console output during a boot.
  function observe(id, server, chunk) {
    if (decided.has(String(id))) return null;
    const software = String((server && server.software) || "").toLowerCase();
    if (software !== "paper" && software !== "spigot") return null;
    const outcome = classify(chunk);
    if (!outcome) return null;
    const build = currentBuild(jarDir);
    if (!build) return null;
    decided.add(String(id));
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
