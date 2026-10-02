const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// Per-server Geyser/Floodgate pin.
//
// Every Paper/Spigot start copies the node's newest Geyser and Floodgate over
// plugins/ (mc.js), and then copies assets/template/downloading/ over them
// again asynchronously. That keeps everyone current, but it also means a
// server whose Minecraft version has outrun stable Geyser (Paper 26.3 vs
// Geyser 2.11.3, ticket #602) cannot hold a compatible build: a jar dropped
// into plugins/ by hand is overwritten on the next start.
//
// A pin is server.json's `geyserPin`, written only by the approval-only
// server.pinGeyser action. Its jars live in assets/geyser-pins/ under
// their sha256, and each start re-verifies them. When a pin is present the
// node-latest and template copies are skipped for that server; when a pinned
// jar is missing or altered nothing is copied at all, so the server keeps
// whatever is already in plugins/ instead of silently reverting to the
// build known to fail.

const PIN_DIR = "assets/geyser-pins";
const DOWNLOAD_HOST = "https://download.geysermc.org";
const PROJECTS = { geyser: ["geyser", "geyserpreview"], floodgate: ["floodgate"] };
const VERSION = /^(?:\d+\.\d+\.\d+|pr\.\d+)$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SOFTWARE = new Set(["paper", "spigot"]);
const PLUGIN_FILES = {
  geyser: "cx_geyser-spigot_Geyser.jar",
  floodgate: "cx_floodgate-spigot_Floodgate.jar",
};

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function pinFileName(kind, sha256) {
  return `${kind}-spigot-${sha256}.jar`;
}

/** Validates one { project, version, build, sha256 } artifact spec. */
function validateArtifact(kind, spec) {
  if (!spec || typeof spec !== "object") return `${kind} artifact is required.`;
  if (!PROJECTS[kind].includes(spec.project)) return `${kind} project must be one of ${PROJECTS[kind].join(", ")}.`;
  if (typeof spec.version !== "string" || !VERSION.test(spec.version)) return `${kind} version must look like 2.11.3 or pr.6712.`;
  if (!/^\d+$/.test(String(spec.build))) return `${kind} build must be a build number.`;
  if (typeof spec.sha256 !== "string" || !SHA256.test(spec.sha256)) return `${kind} sha256 must be 64 lowercase hex characters.`;
  return null;
}

function downloadUrl(spec) {
  return `${DOWNLOAD_HOST}/v2/projects/${spec.project}/versions/${spec.version}/builds/${spec.build}/downloads/spigot`;
}

/**
 * What a start should do with Geyser/Floodgate for this server.
 *   { pinned: false }                            - no pin, normal behaviour
 *   { pinned: true, ok: true, jars, label }      - copy these verified jars
 *   { pinned: true, ok: false, reason }          - pin broken, copy nothing
 */
function resolvePin(server) {
  const pin = server && server.geyserPin;
  if (!pin) return { pinned: false };
  const jars = {};
  for (const kind of ["geyser", "floodgate"]) {
    const spec = pin[kind];
    const invalid = validateArtifact(kind, spec);
    if (invalid) return { pinned: true, ok: false, reason: invalid };
    const file = path.join(PIN_DIR, pinFileName(kind, spec.sha256));
    if (!fs.existsSync(file)) return { pinned: true, ok: false, reason: `pinned ${kind} jar ${file} is missing` };
    if (sha256File(file) !== spec.sha256) return { pinned: true, ok: false, reason: `pinned ${kind} jar ${file} failed its sha256 check` };
    jars[kind] = file;
  }
  return {
    pinned: true,
    ok: true,
    jars,
    label: `Geyser ${pin.geyser.project} ${pin.geyser.version} build ${pin.geyser.build}, Floodgate ${pin.floodgate.version} build ${pin.floodgate.build}`,
  };
}

/**
 * Applies a resolved pin to a server folder. Same condition as the unpinned
 * path: only installs when Geyser is already there or the server is new.
 * Returns the console line to show, or null.
 */
function applyPin(folder, resolved, isNew) {
  if (!resolved.ok) {
    return `[Arth]: Geyser is pinned for this server but the pin can't be used (${resolved.reason}). Existing plugin jars were left as they are.`;
  }
  if (!(fs.existsSync(`${folder}/plugins/${PLUGIN_FILES.geyser}`) || isNew)) return null;
  fs.mkdirSync(`${folder}/plugins`, { recursive: true });
  for (const kind of ["geyser", "floodgate"]) {
    fs.copyFileSync(resolved.jars[kind], `${folder}/plugins/${PLUGIN_FILES[kind]}`);
  }
  return `[Arth]: ${resolved.label} is pinned for this server`;
}

async function fetchVerified(spec, fetchImpl) {
  const response = await fetchImpl(downloadUrl(spec));
  if (!response.ok) throw new Error(`Download of ${spec.project} ${spec.version} build ${spec.build} failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = crypto.createHash("sha256").update(bytes).digest("hex");
  if (actual !== spec.sha256) throw new Error(`${spec.project} ${spec.version} build ${spec.build} sha256 is ${actual}, expected ${spec.sha256}`);
  return bytes;
}

/** Stores a verified jar under its hash; an existing verified copy is reused. */
async function storeArtifact(kind, spec, fetchImpl) {
  fs.mkdirSync(PIN_DIR, { recursive: true });
  const target = path.join(PIN_DIR, pinFileName(kind, spec.sha256));
  if (fs.existsSync(target) && sha256File(target) === spec.sha256) return target;
  const bytes = await fetchVerified(spec, fetchImpl);
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, bytes, { flag: "wx" });
  fs.renameSync(temporary, target);
  return target;
}

function writeServerJson(configPath, server) {
  const temporary = `${configPath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(server, null, 2), { flag: "wx", mode: fs.statSync(configPath).mode });
  fs.renameSync(temporary, configPath);
}

function artifactArgs(args, kind) {
  return {
    project: args[`${kind}Project`],
    version: args[`${kind}Version`],
    build: args[`${kind}Build`] === undefined ? undefined : String(args[`${kind}Build`]),
    sha256: typeof args[`${kind}Sha256`] === "string" ? args[`${kind}Sha256`].toLowerCase() : args[`${kind}Sha256`],
  };
}

function readServer(serverId) {
  if (!/^\d+$/.test(String(serverId))) return { error: "A numeric serverId is required." };
  const root = `servers/${serverId}`;
  const configPath = `${root}/server.json`;
  if (!fs.existsSync(configPath)) return { error: `No server ${serverId} exists on this node.` };
  if (fs.lstatSync(root).isSymbolicLink() || fs.lstatSync(configPath).isSymbolicLink()) return { error: "Linked server paths require manual review." };
  return { root, configPath, server: JSON.parse(fs.readFileSync(configPath, "utf8")) };
}

function createPinAction(mc, fetchImpl = (...a) => fetch(...a)) {
  function plan(args) {
    const no = (reason) => ({ ok: false, reason });
    const read = readServer(args.serverId);
    if (read.error) return no(read.error);
    const { server } = read;
    if (!SOFTWARE.has(server.software)) return no("Geyser pins apply to Paper/Spigot servers only.");
    if (server.software !== args.expectedSoftware || server.version !== args.expectedVersion) return no("The server software or version changed since this proposal. Read its current config and create a new proposal.");
    const state = mc.getState(args.serverId);
    if (state && state !== "false") return no(`Server ${args.serverId} is ${state}. Stop it before changing its Geyser pin.`);
    const geyser = artifactArgs(args, "geyser");
    const floodgate = artifactArgs(args, "floodgate");
    const invalid = validateArtifact("geyser", geyser) || validateArtifact("floodgate", floodgate);
    if (invalid) return no(invalid);
    const preview = geyser.project === "geyserpreview";
    return {
      ok: true, currentState: "stopped", reversible: true,
      from: server.geyserPin || null,
      to: { geyser, floodgate },
      sources: { geyser: downloadUrl(geyser), floodgate: downloadUrl(floodgate) },
      effect: `Pins server ${args.serverId} to Geyser ${geyser.project} ${geyser.version} build ${geyser.build} and Floodgate ${floodgate.version} build ${floodgate.build}. Both jars are downloaded from download.geysermc.org and must match the given sha256. From the next start the node's latest Geyser/Floodgate are no longer copied over this server's plugins; plugin configs and player data are untouched. Leaves it stopped. Undo with server.unpinGeyser.`,
      warnings: preview
        ? ["This is a Geyser preview (pull request) build. GeyserMC marks these experimental and not for production; the customer should agree to that first."]
        : [],
    };
  }
  return {
    title: "Pin a server's Geyser and Floodgate builds",
    description: "Approval required through Vega. For a Paper/Spigot server whose Minecraft version the node's latest Geyser doesn't support yet. Downloads the given Geyser (geyser or geyserpreview project) and Floodgate builds from download.geysermc.org, refuses unless each matches its sha256, stores them on the node, and records the pin in server.json so every start installs them instead of the node's latest. Requires a stopped server; expectedSoftware/expectedVersion bind the proposal to the config inspected. Does not touch plugin configs, worlds or player data, and does not start the server. Reverse with server.unpinGeyser.",
    params: {
      serverId: "Numeric server id.",
      expectedSoftware: "Current software from get_server_config, e.g. paper.",
      expectedVersion: "Current Minecraft version from get_server_config, e.g. 26.3.",
      geyserProject: "geyser for releases, geyserpreview for a pull-request preview build.",
      geyserVersion: "Geyser version on download.geysermc.org, e.g. 2.11.3 or pr.6712.",
      geyserBuild: "Geyser build number, e.g. 3057.",
      geyserSha256: "sha256 of the Spigot download, from the build's metadata.",
      floodgateProject: "floodgate.",
      floodgateVersion: "Floodgate version, e.g. 2.2.5.",
      floodgateBuild: "Floodgate build number, e.g. 141.",
      floodgateSha256: "sha256 of the Floodgate Spigot download.",
    },
    preflight: plan,
    async execute(args) {
      let checked = plan(args);
      if (!checked.ok) throw new Error(checked.reason);
      await storeArtifact("geyser", checked.to.geyser, fetchImpl);
      await storeArtifact("floodgate", checked.to.floodgate, fetchImpl);
      // Downloads take a while; the server may have been started meanwhile.
      checked = plan(args);
      if (!checked.ok) throw new Error(checked.reason);
      const { configPath, server } = readServer(args.serverId);
      server.geyserPin = { ...checked.to, pinnedAt: new Date().toISOString() };
      writeServerJson(configPath, server);
      return { done: true, started: false, from: checked.from, to: checked.to,
        detail: `Server ${args.serverId} is pinned to Geyser ${checked.to.geyser.version} build ${checked.to.geyser.build} and Floodgate build ${checked.to.floodgate.build}. It remains stopped; the pinned jars are installed on its next start.` };
    },
  };
}

function createUnpinAction(mc) {
  function plan({ serverId }) {
    const no = (reason) => ({ ok: false, reason });
    const read = readServer(serverId);
    if (read.error) return no(read.error);
    if (!read.server.geyserPin) return no(`Server ${serverId} has no Geyser pin.`);
    const state = mc.getState(serverId);
    if (state && state !== "false") return no(`Server ${serverId} is ${state}. Stop it before changing its Geyser pin.`);
    return {
      ok: true, currentState: "stopped", reversible: true, from: read.server.geyserPin,
      effect: `Removes server ${serverId}'s Geyser pin. Its next start installs the node's latest Geyser and Floodgate again. The pinned jars stay on the node. Leaves it stopped.`,
    };
  }
  return {
    title: "Remove a server's Geyser pin",
    description: "Approval required through Vega. Undoes server.pinGeyser: removes geyserPin from server.json so the next start installs the node's latest Geyser and Floodgate again. Requires a stopped server. Does not touch plugin configs or player data and does not start the server.",
    params: { serverId: "Numeric server id." },
    preflight: plan,
    execute(args) {
      const checked = plan(args);
      if (!checked.ok) throw new Error(checked.reason);
      const { configPath, server } = readServer(args.serverId);
      delete server.geyserPin;
      writeServerJson(configPath, server);
      return { done: true, started: false, from: checked.from,
        detail: `Server ${args.serverId} is no longer pinned; its next start installs the node's latest Geyser and Floodgate.` };
    },
  };
}

module.exports = { PIN_DIR, PLUGIN_FILES, resolvePin, applyPin, createPinAction, createUnpinAction, pinFileName };
