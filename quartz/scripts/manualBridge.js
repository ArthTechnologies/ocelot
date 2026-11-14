// Geyser and Floodgate normally arrive as panel-managed jars named
// cx_<product>-<platform>_<Product>.jar, which mc.js refreshes from assets/jars
// on every start. A customer can also drop in the stock jars
// (Geyser-Spigot.jar, floodgate-spigot.jar, ...). Those still work, but
// nothing updates them, and the panel's plain cx_ checks don't see them.
// This module recognises them and converts one into the managed copy.
const fs = require("fs");
const path = require("path");

const STOCK = /^(geyser|floodgate)[-_ ]?(spigot|velocity)/i;

// { product: "geyser"|"floodgate", platform: "spigot"|"velocity", disabled }
// for a stock-named jar, null for anything else (including cx_ files).
function classify(file) {
  if (typeof file !== "string" || file.startsWith("cx_")) return null;
  const disabled = file.endsWith(".jar.disabled");
  if (!disabled && !file.endsWith(".jar")) return null;
  const match = file.match(STOCK);
  if (!match) return null;
  return { product: match[1].toLowerCase(), platform: match[2].toLowerCase(), disabled };
}

function managedName(product, platform) {
  const title = product === "geyser" ? "Geyser" : "Floodgate";
  return `cx_${product}-${platform}_${title}.jar`;
}

// The jar the panel itself would install for this product/platform.
function sourceJar(jarDir, product, platform) {
  if (product === "geyser" && platform === "spigot") {
    const stamped = fs.readdirSync(jarDir).find((f) => f.startsWith("geyser-spigot-") && f.endsWith(".jar"));
    return stamped ? path.join(jarDir, stamped) : null;
  }
  const file = platform === "spigot" ? "floodgate-spigot.jar" : managedName(product, platform);
  const full = path.join(jarDir, file);
  return fs.existsSync(full) ? full : null;
}

// Stock-named Geyser/Floodgate jars in a plugins folder.
function findManual(pluginsDir) {
  let files = [];
  try {
    files = fs.readdirSync(pluginsDir);
  } catch (_) {}
  return files.map((file) => ({ file, ...classify(file) })).filter((entry) => entry.product);
}

// Shared with checkServer and the read-only survey. The panel keeps its
// existing existsSync/findManual behavior; strict evidence reports failures.
function geyserDisplay(server, pluginsDir, strict = false) {
  const validPlugins = server.specialPlugins == null || typeof server.specialPlugins.includes === "function";
  const configured = validPlugins && server.specialPlugins != null && server.specialPlugins.includes("geyser");
  const names = ["cx_geyser-spigot_Geyser.jar", "cx_geyser-velocity_Geyser.jar"];
  const managed = names.some(name => fs.existsSync(path.join(pluginsDir, name)));
  const manual = findManual(pluginsDir).some(entry => entry.product === "geyser" && !entry.disabled);
  const enabled = !!(configured || managed || manual);
  if (!strict || enabled) return { enabled, managedOrManual: managed || manual, status: enabled ? "enabled" : "disabled" };
  if (!validPlugins) return { enabled: null, managedOrManual: false, status: "unknown" };
  try {
    fs.readdirSync(pluginsDir);
    for (const name of names) {
      try { fs.statSync(path.join(pluginsDir, name)); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  catch (error) {
    if (error.code !== "ENOENT") return { enabled: null, managedOrManual: false, status: "unknown" };
  }
  return { enabled: false, managedOrManual: false, status: "disabled" };
}

// Replaces the stock jar `file` (in pluginsDir) with the managed copy and
// removes the original. A disabled jar stays disabled under its new name.
function convert(pluginsDir, file, jarDir) {
  const info = classify(file);
  if (!info) return { error: "Not a manually installed Geyser or Floodgate jar." };
  const source = sourceJar(jarDir, info.product, info.platform);
  if (!source) return { error: "The current build isn't available on this node yet." };
  const target = managedName(info.product, info.platform) + (info.disabled ? ".disabled" : "");
  const tmp = path.join(pluginsDir, target + ".tmp");
  fs.copyFileSync(source, tmp);
  fs.renameSync(tmp, path.join(pluginsDir, target));
  fs.unlinkSync(path.join(pluginsDir, file));
  return { filename: target.replace(/\.disabled$/, ""), product: info.product, platform: info.platform };
}

module.exports = { classify, managedName, findManual, convert, geyserDisplay };
