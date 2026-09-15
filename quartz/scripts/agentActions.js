const fs = require("fs");
const utils = require("../scripts/utils.js");
const readJSON = utils.readJSON;
const writeJSON = utils.writeJSON;
const mc = require("./mc.js");
const ftp = require("./ftp.js");

// The complete set of things an outside agent may ask this node to CHANGE.
//
// Everything else under /agent is a read, and that was a deliberate line:
// admin credentials prove who is asking, not that a write is safe to grant
// remotely. This module doesn't move that line so much as put a gate on it.
// Three properties make the difference:
//
//   1. It is a closed verb list, not a proxy. There is no "run this panel
//      route for me" - each verb below is a named, reviewed operation with a
//      fixed blast radius. Adding one is a code change someone reads.
//   2. Every verb has a preflight that runs first and separately. It reports
//      what the verb would do to this exact target right now, and refuses
//      ahead of time when the target doesn't exist or the operation makes no
//      sense in the current state. A caller can therefore show a human the
//      real consequence before anything happens - which is the whole design
//      of vega's approval queue on the other side.
//   3. Nothing here is autonomous. vega's MCP server cannot reach these
//      routes; it can only record a proposal for a human to approve, and the
//      approval is what calls this.
//
// Verbs are deliberately narrow and reversible-ish. Deleting a server,
// deleting a backup, or anything that destroys customer data on one HTTP call
// is not here and should not be added - those stay in the panel behind a
// human who is looking at the screen.

/** A verb's preflight refusing outright. */
function refuse(reason) {
  return { ok: false, reason };
}

function serverExists(id) {
  return fs.existsSync(`servers/${id}/server.json`);
}

/** Loader caches that survive a software switch and break the next install. */
const LOADER_ARTIFACT_DIRS = ["libraries", ".fabric", "versions"];

function loaderArtifactPaths(id) {
  const found = [];
  for (const base of [`servers/${id}`, `servers/${id}/server`]) {
    for (const dir of LOADER_ARTIFACT_DIRS) {
      const target = `${base}/${dir}`;
      if (fs.existsSync(target)) found.push(target);
    }
  }
  return found;
}

function findAccountFile(accountSelector) {
  const stem = String(accountSelector || "").trim();
  if (!stem) return null;
  const direct = `accounts/${stem}.json`;
  if (fs.existsSync(direct)) return direct;

  // Fall back to a scan by billing email or internal id, matching what the
  // read routes accept - a caller holding one shouldn't need to know which.
  if (!fs.existsSync("accounts")) return null;
  const wanted = stem.toLowerCase();
  for (const file of fs.readdirSync("accounts")) {
    if (!file.endsWith(".json")) continue;
    const data = readJSON(`accounts/${file}`);
    if (!data) continue;
    if (String(data.email || "").toLowerCase() === wanted) return `accounts/${file}`;
    if (String(data.accountId || "") === stem) return `accounts/${file}`;
  }
  return null;
}

const ACTIONS = {
  // ---------------------------------------------------------------------
  // Server lifecycle
  // ---------------------------------------------------------------------
  "server.restart": {
    title: "Restart a server",
    description:
      "Stop a server and start it again. The ordinary first move for a server that is wedged, has a stale FTP mount, or picked up a config change that only applies at boot. Players online are disconnected.",
    params: { serverId: "The numeric server id." },
    preflight({ serverId }) {
      if (!serverExists(serverId)) return refuse(`No server ${serverId} exists on this node.`);
      const running = mc.getState(serverId);
      return {
        ok: true,
        currentState: running ? "running" : "stopped",
        effect: running
          ? `Server ${serverId} is running and will be stopped and started again. Anyone online is disconnected.`
          : `Server ${serverId} is not running, so this is just a start.`,
        reversible: true,
      };
    },
    execute({ serverId }) {
      return new Promise((resolve) => {
        mc.stopAsync(serverId, () => {
          mc.run(serverId, undefined, undefined, undefined, undefined, undefined, false);
          resolve({ done: true, detail: `Server ${serverId} was stopped and started again.` });
        });
      });
    },
  },

  "server.start": {
    title: "Start a server",
    description: "Start a stopped server.",
    params: { serverId: "The numeric server id." },
    preflight({ serverId }) {
      if (!serverExists(serverId)) return refuse(`No server ${serverId} exists on this node.`);
      if (mc.getState(serverId)) return refuse(`Server ${serverId} is already running.`);
      return { ok: true, currentState: "stopped", effect: `Server ${serverId} will start.`, reversible: true };
    },
    execute({ serverId }) {
      mc.run(serverId, undefined, undefined, undefined, undefined, undefined, false);
      return { done: true, detail: `Server ${serverId} was asked to start.` };
    },
  },

  "server.stop": {
    title: "Stop a server",
    description: "Stop a running server gracefully, giving it the chance to save its world.",
    params: { serverId: "The numeric server id." },
    preflight({ serverId }) {
      if (!serverExists(serverId)) return refuse(`No server ${serverId} exists on this node.`);
      if (!mc.getState(serverId)) return refuse(`Server ${serverId} is already stopped.`);
      return {
        ok: true,
        currentState: "running",
        effect: `Server ${serverId} will stop. Anyone online is disconnected.`,
        reversible: true,
      };
    },
    execute({ serverId }) {
      mc.stop(serverId);
      return { done: true, detail: `Server ${serverId} was asked to stop.` };
    },
  },

  // ---------------------------------------------------------------------
  // Repairs
  // ---------------------------------------------------------------------
  "server.clearLoaderArtifacts": {
    title: "Clear stale mod-loader install files",
    description:
      "Delete the libraries/, .fabric/ and versions/ caches under a server so the next start reinstalls its mod loader from scratch. This is the fix for a half-finished software or version switch, where the leftover cache makes the panel believe the new loader is already installed, the install step is skipped, and the server reports a bogus 'failed to install'. World data, plugins and mods are untouched.",
    params: { serverId: "The numeric server id." },
    preflight({ serverId }) {
      if (!serverExists(serverId)) return refuse(`No server ${serverId} exists on this node.`);
      const paths = loaderArtifactPaths(serverId);
      if (paths.length === 0) return refuse(`Server ${serverId} has no loader cache directories to clear.`);
      if (mc.getState(serverId)) {
        return refuse(`Server ${serverId} is running. Stop it first — deleting these directories under a live server corrupts the run.`);
      }
      return {
        ok: true,
        currentState: "stopped",
        effect: `Deletes ${paths.length} director${paths.length === 1 ? "y" : "ies"} (${paths.join(", ")}). They are rebuilt on the next start, which will take longer than usual.`,
        // Caches only - nothing here is customer data, so losing them costs
        // one slower boot rather than anything unrecoverable.
        reversible: true,
        paths,
      };
    },
    execute({ serverId }) {
      const paths = loaderArtifactPaths(serverId);
      for (const target of paths) fs.rmSync(target, { recursive: true, force: true });
      return { done: true, detail: `Cleared ${paths.length} loader cache director${paths.length === 1 ? "y" : "ies"}.`, paths };
    },
  },

  "server.remountFtp": {
    title: "Rebuild FTP mounts",
    description:
      "Rebuild this node's FTP mount table. Fixes the 'my files are empty over FTP' case, where a server folder was created after the last mount rebuild and the FTP container is holding a stale empty bind mount for it. Does not touch any server process or any file.",
    params: { serverId: "The numeric server id, used to check the mount is actually stale." },
    preflight({ serverId }) {
      if (!serverExists(serverId)) return refuse(`No server ${serverId} exists on this node.`);
      const mounted = ftp.isServerMounted(serverId);
      if (mounted) {
        return refuse(`Server ${serverId} is already mounted for FTP, so a rebuild would not change anything for it.`);
      }
      return {
        ok: true,
        currentState: "not mounted",
        effect: "Rebuilds the FTP mount table for every server on this node. Active FTP sessions are interrupted and can reconnect immediately. No server process and no file is touched.",
        reversible: true,
      };
    },
    async execute() {
      await ftp.startFtpServer();
      return { done: true, detail: "FTP mount table rebuilt." };
    },
  },

  // ---------------------------------------------------------------------
  // Account
  // ---------------------------------------------------------------------
  "account.resetPasswordAttempts": {
    title: "Give back password-reset attempts",
    description:
      "Set an account's used password-reset attempts back to zero. The self-service reset flow allows five, and a customer who has burned all five is locked out of it entirely with no way back except support. Grants nothing else — it does not change the password, clear the session token, or grant any access.",
    params: { account: "Account file stem ({provider}:{identifier}), billing email, or internal account id." },
    preflight({ account }) {
      const file = findAccountFile(account);
      if (!file) return refuse(`No account on this node matches "${account}".`);
      const data = readJSON(file);
      const attempts = data.resetAttempts || 0;
      if (attempts === 0) return refuse(`That account has not used any reset attempts, so there is nothing to give back.`);
      return {
        ok: true,
        currentState: `${attempts} of 5 attempts used`,
        effect: `Sets resetAttempts back to 0 for ${file.replace(/^accounts\//, "").replace(/\.json$/, "")}, letting them use the self-service password reset again.`,
        reversible: true,
      };
    },
    execute({ account }) {
      const file = findAccountFile(account);
      const data = readJSON(file);
      const before = data.resetAttempts || 0;
      data.resetAttempts = 0;
      writeJSON(file, data);
      return { done: true, detail: `resetAttempts went from ${before} to 0.` };
    },
  },
};

/** Descriptors for GET /agent/actions — the same shape /agent/catalog uses. */
function descriptors() {
  return Object.entries(ACTIONS).map(([verb, action]) => ({
    verb,
    title: action.title,
    description: action.description,
    params: Object.entries(action.params || {}).map(([key, description]) => ({ key, description, required: true })),
  }));
}

function get(verb) {
  return ACTIONS[verb] || null;
}

/** Missing required params, so a caller gets one clear answer rather than a crash. */
function missingParams(action, args) {
  return Object.keys(action.params || {}).filter((key) => {
    const value = args ? args[key] : undefined;
    return value === undefined || value === null || String(value).trim() === "";
  });
}

module.exports = { ACTIONS, descriptors, get, missingParams };
