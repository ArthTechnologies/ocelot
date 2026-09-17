const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { detectJavaVersion } = require("./serverJavaVersion.js");

const MODDED = new Set(["forge", "neoforge", "fabric", "quilt"]);
const SOFTWARE = new Set(["vanilla", "paper", ...MODDED]);
const VERSION = /^(?:1\.\d+(?:\.\d+)?|(?:2[6-9]|[3-9]\d)\.\d+(?:\.\d+)?)$/;

function createVersionAction(mc) {
  function plan({ serverId, version, expectedVersion, expectedSoftware }) {
    const no = (reason) => ({ ok: false, reason });
    if (!/^\d+$/.test(String(serverId))) return no("A numeric serverId is required.");
    if (typeof version !== "string" || !VERSION.test(version)) return no("Use a Minecraft release version, such as 1.21.1 or 26.1.2.");
    if (version.startsWith("1.") && Number(version.split(".")[1]) >= 26) return no("Year-based releases use 26.x, not the old incorrect 1.26.x labels.");
    const root = `servers/${serverId}`;
    const configPath = `${root}/server.json`;
    if (!fs.existsSync(configPath)) return no(`No server ${serverId} exists on this node.`);
    if (fs.lstatSync(root).isSymbolicLink() || fs.lstatSync(configPath).isSymbolicLink()) return no("Linked server paths require manual review.");
    const server = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (server.version !== expectedVersion || server.software !== expectedSoftware) return no("The server software or version changed since this proposal. Read its current config and create a new proposal.");
    if (!SOFTWARE.has(server.software)) return no("This action supports Minecraft release servers, not proxies or snapshots.");
    if (server.version === version) return no(`Server ${serverId} is already on ${version}.`);
    const state = mc.getState(serverId);
    if (state && state !== "false") return no(`Server ${serverId} is ${state}. Stop it before changing its version.`);
    const fromMajor = Number(String(server.version).split(".")[0]);
    const toMajor = Number(version.split(".")[0]);
    const hasNewWorld = fs.existsSync(`${root}/world/dimensions/minecraft/overworld`);
    if (toMajor < 26 && (fromMajor >= 26 || hasNewWorld)) return no("This would put a 26+ world on an older Minecraft format. Migrate and validate a copy of the world before requesting a downgrade.");
    const jars = fs.existsSync("assets/jars") ? fs.readdirSync("assets/jars").filter(name =>
      (name === `${server.software}-${version}.jar` || name.startsWith(`${server.software}-${version}-`) && name.endsWith(".jar")) &&
      fs.statSync(path.join("assets/jars", name)).isFile() && fs.statSync(path.join("assets/jars", name)).size > 0
    ) : [];
    if (jars.length === 0) return no(`No local ${server.software} installer/server JAR is available for Minecraft ${version}. Refresh the scraper first.`);
    const paths = [];
    if (MODDED.has(server.software)) {
      if (fs.existsSync(`${root}/server`) && fs.lstatSync(`${root}/server`).isSymbolicLink()) return no("Linked loader paths require manual review.");
      for (const base of [root, `${root}/server`]) {
        for (const name of ["libraries", ".fabric", "versions"]) {
          const file = `${base}/${name}`;
          if (fs.existsSync(file)) paths.push(file);
        }
      }
    }
    // Avoid reusing an old server JAR if installation cannot find the new one.
    if (fs.existsSync(`${root}/server.jar`)) paths.push(`${root}/server.jar`);
    const javaVersion = detectJavaVersion(version, server.software);
    return {
      ok: true, currentState: "stopped", reversible: true,
      from: { software: server.software, version: server.version, javaVersion: server.javaVersion || null },
      to: { software: server.software, version, javaVersion }, jars, paths,
      effect: `Changes server ${serverId} from ${server.software} ${server.version} to ${version}, sets Java ${javaVersion}, and archives its current configuration and ${paths.length} runtime paths for recovery. Leaves it stopped. World, mods, plugins and player data are untouched.`,
      warnings: ["This does not migrate or validate the world or installed mods. Back up the world before booting a different version; switching back after a world upgrade may not restore compatibility."]
    };
  }
  return {
    title: "Change a stopped server's Minecraft version",
    description: "Approval required through Vega. Changes Minecraft version within the current server software, selects the appropriate Java runtime, and archives the old server.json, server.jar and mod-loader caches. Requires a stopped server and an available local JAR. expectedSoftware and expectedVersion bind the proposal to the config that was inspected; execution checks them again. Refuses known 26+ world-format downgrades. Does not migrate worlds, change software, download mods, or start the server. After any required migration, use server.verifyBoot separately and inspect the result before resolving the ticket.",
    params: {
      serverId: "Numeric server id.",
      version: "Target Minecraft version, e.g. 26.1.2 (not the NeoForge build number).",
      expectedSoftware: "Current software from get_server_config, e.g. neoforge.",
      expectedVersion: "Current Minecraft version from get_server_config, e.g. 1.21.1."
    },
    preflight: plan,
    execute(args) {
      // Recheck immediately before synchronous mutations, including direct callers.
      const checked = plan(args);
      if (!checked.ok) throw new Error(checked.reason);
      const configPath = `servers/${args.serverId}/server.json`;
      const original = fs.readFileSync(configPath);
      const server = JSON.parse(original.toString("utf8"));
      const archive = `version-changes/${args.serverId}-${randomUUID()}`;
      fs.mkdirSync(archive, { recursive: true });
      fs.writeFileSync(`${archive}/server.json`, original, { flag: "wx" });
      const moved = [];
      const temporary = `${configPath}.${randomUUID()}.tmp`;
      try {
        for (const source of checked.paths) {
          const target = `${archive}/${path.relative(`servers/${args.serverId}`, source)}`;
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.renameSync(source, target);
          moved.push({ source, target });
        }
        fs.writeFileSync(`${archive}/change.json`, JSON.stringify({ from: checked.from, to: checked.to, moved }, null, 2));
        server.version = checked.to.version;
        server.javaVersion = checked.to.javaVersion;
        fs.writeFileSync(temporary, JSON.stringify(server, null, 2), { flag: "wx", mode: fs.statSync(configPath).mode });
        fs.renameSync(temporary, configPath);
      } catch (error) {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
        for (const { source, target } of moved.reverse()) fs.renameSync(target, source);
        throw error;
      }
      return { done: true, started: false, from: checked.from, to: checked.to, archive,
        detail: `Version changed to ${args.version}, Java ${checked.to.javaVersion}. Server remains stopped; migrate/validate the world before a separate boot check.` };
    }
  };
}

module.exports = { createVersionAction };
