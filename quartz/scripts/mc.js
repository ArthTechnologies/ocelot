var events = require("events");
var eventEmitter = new events.EventEmitter();
fs = require("fs");
let states = [];
// Approval-only graceful stops must not inherit the modded launcher's
// force-kill fallback. The panel's existing Stop button keeps its behavior.
const gracefulOnlyStops = new Set();
// Track each launch until its attach exits. A pending installer or deferred
// launch remains active so stale-stop reconciliation cannot race it.
const trackedServerRuns = new Map();
const pendingStopCallbacks = new Map();
function trackServerRun(id) {
  const key = String(id), token = {};
  if (!trackedServerRuns.has(key)) trackedServerRuns.set(key, new Set());
  trackedServerRuns.get(key).add(token); return token;
}
function finishServerRun(id, token) {
  const key=String(id), runs=trackedServerRuns.get(key);
  if (!runs) return; runs.delete(token); if (!runs.size) trackedServerRuns.delete(key);
}
function hasTrackedServerRun(id) {
  return trackedServerRuns.has(String(id)) || (pendingStopCallbacks.get(String(id)) || 0) > 0 ||
    isModpackDownloadActive(id) || getPendingManualMods(id).length > 0 ||
    getDownloadProgress(id).inFlight.length > 0 || getArchiveDownloadProgress(id).active;
}
function reconcileStaleStopping(id) {
  if (states[id] !== 'stopping' || hasTrackedServerRun(id)) return false;
  gracefulOnlyStops.delete(String(id)); states[id] = 'false'; return true;
}
function restoreStaleStopping(id) {
  if (states[id] !== 'false' || hasTrackedServerRun(id)) return false;
  states[id] = 'stopping'; return true;
}
// Generalizes the stopping reconciliation to starting/installing: only valid
// when no launch, download, stop callback or manual-mod hold tracks the server.
function reconcileStaleRuntime(id) {
  const state = states[id];
  if (!['starting', 'stopping', 'installing'].includes(state) || hasTrackedServerRun(id)) return null;
  gracefulOnlyStops.delete(String(id)); states[id] = 'false'; return state;
}
function restoreStaleRuntime(id, state) {
  if (states[id] !== 'false' || hasTrackedServerRun(id)) return false;
  states[id] = state; return true;
}
const files = require("./files.js");
const config = require("./utils.js").getConfig();
const utils = require("./utils.js");
const security = require("./security/rce.js");
const startFailure = require("./startFailure.js");
const commands = require("./commands.js");
const manualBridge = require("./manualBridge.js");

// Modpack/mod archive downloads use a URL the customer effectively chooses
// (a CurseForge/Modrinth version's file link, or a hand-typed modpackURL).
// Restricting the hosts that will actually be fetched keeps this from being
// usable as an SSRF vector against internal services.
const MODPACK_ALLOWED_HOSTS = ["cdn.modrinth.com", "forgecdn.net"];
const readJSON = require("./utils.js").readJSON;
const { time, Console } = require("console");
const { randomBytes } = require("crypto");
const { stat } = require("fs");
const writeJSON = require("./utils.js").writeJSON;
const geyserCompat = require("./geyserCompat.js").createGeyserCompat();
const bedrockDns = require("./bedrockDns.js").create({ config, security, readServer: id => readJSON(`servers/${id}/server.json`), isCurrent: id => states[id] === "starting" || states[id] === "true" });
const geyserPort = require("./geyserPort.js");
let terminalOutput = [];
let terminalInput = "";

let players = [];
// Name->uuid cache from "UUID of player" lines, keyed by server id. That line
// fires on every connection attempt - including ones the whitelist or ban
// list reject - so it can't be trusted as a join by itself; it's only used to
// supply the uuid once "joined the game" confirms the connection actually
// succeeded.
let pendingUuids = [];

const voiceChat = require("./voiceChat.js");
const { keepsOwnPorts } = require("./staffCloneSlots.js");
// Shared with voiceChat.js, which configures Simple Voice Chat for the UDP
// port the docker run line below publishes for it.
const portOffset = voiceChat.GAME_PORT_BASE;
const idOffset = parseInt(config.idOffset);

// Default JVM startup flags (Aikar's flags with -Xmx placeholder)
// Users can modify this to customize RAM allocation or other flags
const getDefaultStartupFlags = (allocatedRAM) => {
  return `-Xmx${allocatedRAM}G -XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200 -XX:+UnlockExperimentalVMOptions -XX:+DisableExplicitGC -XX:+AlwaysPreTouch -XX:G1NewSizePercent=30 -XX:G1MaxNewSizePercent=40 -XX:G1HeapRegionSize=8M -XX:G1ReservePercent=20 -XX:G1HeapWastePercent=5 -XX:G1MixedGCCountTarget=4 -XX:InitiatingHeapOccupancyPercent=15 -XX:G1MixedGCLiveThresholdPercent=90 -XX:G1RSetUpdatingPauseTimePercent=5 -XX:SurvivorRatio=32 -XX:+PerfDisableSharedMem -XX:MaxTenuringThreshold=1 -Daikars.new.flags=true -Dusing.aikars.flags=https://mcflags.emc.gs`;
};

let amountOfThreads = commands.getCpuThreadCount() || 16;

// exec has to be module-level: downloadModpack() and finishServerPackInstall()
// call it, and the only other declaration is block-scoped inside run(). It
// used not to be, so every server-pack and .mrpack install threw
// "exec is not defined" at its unzip step - inside a promise callback, where
// run.js's process-wide unhandledRejection handler logged it and carried on.
// The install never settled, temp/ sat empty forever, and the modpack checker
// eventually timed out blaming the download. See scripts/diagnostics.js.
const { exec, execSync } = require("child_process");
const diagnostics = require("./diagnostics.js");
const customerEvents = require("./customerEvents.js");


let threads = [];

for (let i = 0; i < amountOfThreads; i++) {
  threads.push(i);
}

console.log("threads: " + threads);
let serversOnThreads = [];

setInterval(() => {
  console.log(serversOnThreads);
}, 1000* 60 * 5);

function getServersOnThreads() {
  return serversOnThreads;
}
        
function proxiesToggle(id, toggle, secret) {
  if (toggle == true) {
    let paperGlobal = fs.readFileSync(
      `servers/${id}/config/paper-global.yml`,
      "utf8"
    );

    //set the line after 'velocity:' to 'enabled: true'
    let paperGlobalLines = paperGlobal.split("\n");
    let secretIndex = paperGlobalLines.findIndex((line) => {
      return line.includes("    secret:");
    });
    paperGlobalLines[secretIndex] = "    secret: " + secret;
    let index = paperGlobalLines.indexOf("  velocity:");
    paperGlobalLines[index + 1] = "    enabled: true";

    paperGlobal = paperGlobalLines.join("\n");

    fs.writeFileSync(`servers/${id}/config/paper-global.yml`, paperGlobal);

    let serverProperties = fs.readFileSync(
      `servers/${id}/server.properties`,
      "utf8"
    );

    serverProperties = serverProperties.replace(
      /online-mode=true/g,
      `online-mode=false`
    );

    fs.writeFileSync(`servers/${id}/server.properties`, serverProperties);
  } else {
    let paperGlobal = fs.readFileSync(
      `servers/${id}/config/paper-global.yml`,
      "utf8"
    );

    let index = paperGlobal.split("\n").indexOf("secret: ");
    let paperGlobalLines = paperGlobal.split("\n");

    paperGlobalLines[index] == "    secret: " + secret;

    //set the line after 'velocity:' to 'enabled: false'
    let index2 = paperGlobalLines.indexOf("  velocity:");
    paperGlobalLines[index2 + 1] = "    enabled: false";
    paperGlobal = paperGlobalLines.join("\n");

    fs.writeFileSync(`servers/${id}/config/paper-global.yml`, paperGlobal);

    let serverProperties = fs.readFileSync(
      `servers/${id}/server.properties`,
      "utf8"
    );

    serverProperties = serverProperties.replace(
      /online-mode=false/g,
      `online-mode=true`
    );

    fs.writeFileSync(`servers/${id}/server.properties`, serverProperties);
  }
}

function getState(id) {
  if (states[id] == undefined) {
    states[id] = "false";
  }
  return states[id];
}

// Diagnostics must not initialize an unknown server as stopped.
function peekState(id) {
  return states[id] === undefined ? null : states[id];
}

// How the server process's OS-level process last exited - code/signal off
// Node's child_process "exit" event, keyed by server id. A process that dies
// with signal SIGKILL (or the docker convention of exit code 137, i.e.
// 128+9) never gets a chance to log anything, including its own crash report -
// that silence is otherwise indistinguishable from a clean-looking stop, but
// it's the fingerprint of the OS/cgroup OOM killer. Read by the modpack
// checker to tell "this pack is broken" apart from "this pack needed more RAM
// than the check slot had."
const lastExitInfo = {};
function getLastExitInfo(id) {
  return lastExitInfo[id] || null;
}

// The last start that never reached "Online" ({ at, exitCode, message }),
// keyed by server id. Cleared once the server comes online. run.js's watchdog
// counts these as failures and persists them in data.json's
// serverStateDetails, and checkServer() hands them to the panel banner.
const lastStartFailure = {};
const latestLaunchTokens = new Map();
function getLastStartFailure(id) {
  return lastStartFailure[id] || null;
}
function recordStartFailure(id, exitCode, message) {
  // `kind` ("environment" or "server") lets the watchdog keep retrying a node
  // fault (Docker down, disk full) without using up the server's own budget.
  lastStartFailure[id] = { at: Date.now(), exitCode, message, kind: startFailure.classifyFailure(exitCode, message) };
}
const captureLaunchExit = startFailure.createStartFailureCapture({
  execFile: (cmd, args) => security.execFileAsync(cmd, args, { timeout: 15000 }),
});

// Shared by both launch paths' exit handlers. When the process exits while
// still "starting" (e.g. the JVM refused its flags and `docker attach` found
// the container already stopped), the panel only ever saw the attach error,
// so the container's own output and exit code are read back and shown. The
// exited container is then removed: nothing else ever did, and a server stuck
// in a restart loop left thousands of them behind.
function handleLaunchExit(id, containerId, wasStarting, code, token) {
  if (!containerId && !wasStarting) return;
  const fallback = String(terminalOutput[id] || "").slice(-4000);
  captureLaunchExit(containerId, fallback).then((result) => {
    if (!wasStarting || latestLaunchTokens.get(String(id)) !== token) return;
    const exitCode = result.exitCode !== null ? result.exitCode : code;
    recordStartFailure(id, exitCode, result.message);
    console.log("Server " + id + " failed to start (exit code " + exitCode + ")");
    // A newer run may already own the console; only annotate a stopped one.
    if (states[id] === "false") {
      terminalOutput[id] +=
        "\n[Arth Hosting] Your server failed to start (exit code " + exitCode + ")." +
        (result.logs ? " Output from the server process:\n" + result.logs : "") + "\n";
    }
  }).catch((err) => console.error("Could not read exit output for server " + id + ": " + err.message));
}

// Polls a server's state until it reaches "true" (online), stops again after
// having been seen starting/installing (a failed boot), or a timeout elapses.
// The general-purpose version of the same poll-until-online logic
// scripts/modpackChecker.js's waitForOnline() runs for its own reserved check
// slots - same shape of outcome, minus the check-slot-specific RAM framing
// (a real customer server has whatever RAM its own plan/override actually
// grants it, not a fixed small check budget, so an OOM-looking kill here is
// just reported as one rather than "not necessarily a problem with the pack").
//
// Does NOT start the server - call run() (or let the caller start it) first,
// then poll with this. Used by the "server.verifyBoot" agent action
// (scripts/agentActions.js) to answer "did this actually come up, and if
// not, why" without the caller hand-rolling its own poll loop.
function waitForBootOutcome(id, options) {
  const opts = options || {};
  const pollMs = opts.pollMs || 2000;
  const launchGraceMs = opts.launchGraceMs || 90 * 1000;
  const timeoutMs = opts.timeoutMs || 10 * 60 * 1000;

  return new Promise((resolve) => {
    const startedAt = Date.now();
    let sawLive = false;

    const timer = setInterval(() => {
      const state = getState(id);
      const elapsed = Date.now() - startedAt;

      if (state === "true") {
        clearInterval(timer);
        return resolve({
          status: "online",
          reason: "Server reached an online state.",
          elapsedMs: elapsed,
        });
      }

      if (state === "installing" || state === "starting") sawLive = true;

      // "false" only means a failed boot once it was actually seen live first -
      // the very first poll or two can land before run() has set a state at all.
      if (state === "false" && sawLive) {
        clearInterval(timer);
        const exitInfo = getLastExitInfo(id);
        const looksLikeOOM =
          !!exitInfo && (exitInfo.signal === "SIGKILL" || exitInfo.code === 137);
        return resolve({
          status: "crashed",
          reason: looksLikeOOM
            ? `Killed (${exitInfo.signal || "exit code " + exitInfo.code}) while starting - this looks like it ran out of memory rather than a config or mod problem.`
            : "Server stopped before coming online.",
          looksLikeOOM,
          lastExit: exitInfo,
          elapsedMs: elapsed,
        });
      }

      if (!sawLive && elapsed > launchGraceMs) {
        clearInterval(timer);
        return resolve({
          status: "never_started",
          reason: "The process never entered a starting state - it may have failed to launch at all.",
          elapsedMs: elapsed,
        });
      }

      if (elapsed > timeoutMs) {
        clearInterval(timer);
        return resolve({
          status: "timed_out",
          reason: `Didn't reach an online state within ${Math.round(timeoutMs / 60000)} minute(s) - it may still be installing or loading a large world/modpack rather than failing outright.`,
          elapsedMs: elapsed,
        });
      }
    }, pollMs);
  });
}

function checkServer(id) {
  if (states[id] == undefined) {
    states[id] = "false";
    console.log("setting status of " + id + " to false on line #2");
  }
  let server = readJSON("servers/" + id + "/server.json");
  //detect if geyser is installed, add to specialPlugins
  //(a manually installed stock jar counts too - the Bedrock address should
  //show either way; only the cx_ copy is auto-updated)
  if (manualBridge.geyserDisplay(server, `servers/${id}/plugins`).managedOrManual) {
    server.specialPlugins.push("geyser");
  }
  return {
    version: server.version,
    software: server.software,
    specialDatapacks: server.specialDatapacks,
    specialPlugins: server.specialPlugins,
    state: states[id],
    bedrockPort: readBedrockPort(id, server),
    // Only while stopped: the panel shows it as "Your server failed to start".
    lastStartFailure: states[id] === "false" ? displayedStartFailure(id) : null,
  };
}
function displayedStartFailure(id) {
  const current = getLastStartFailure(id);
  const persisted = persistedStartFailure(id);
  if (!current) return persisted;
  return Object.assign({}, current, persisted && persisted.gaveUp ? { gaveUp: persisted.gaveUp } : {});
}
// After a Quartz restart the in-memory record is gone; the watchdog keeps a
// copy (with gaveUp) in data.json so the banner survives it.
function persistedStartFailure(id) {
  const details = (readJSON("assets/data.json").serverStateDetails || {})[id];
  if (!details || !details.lastStartFailure) return null;
  return Object.assign({}, details.lastStartFailure, details.gaveUp ? { gaveUp: details.gaveUp } : {});
}
// A customer pressing Start (or Restart) is the manual intervention the
// watchdog waits for after giving up: start counting failures from zero again.
function resetWatchdogFailures(id) {
  const data = readJSON("assets/data.json");
  if (!data.serverStateDetails) data.serverStateDetails = {};
  const details = data.serverStateDetails[id] || (data.serverStateDetails[id] = {});
  details.failureCount = 0;
  details.shouldBeRunning = true;
  // Starting again is the customer's (or staff's) new intent.
  delete details.deliberateStopAt;
  delete details.stopReason;
  delete details.environmentFailures;
  delete details.nextRetryAt;
  // Do not count the previous attempt again on the next watchdog tick.
  const prior = getLastStartFailure(id) || details.lastStartFailure;
  if (prior && prior.at) details.lastCountedStartFailure = prior.at;
  delete details.gaveUp;
  writeJSON("assets/data.json", data);
}
// A deliberate stop (customer Stop/Kill, subscription expiry or pause, the
// Vega stop action) is the one record that says "do not bring this back".
// Every stop path only changes the in-memory state, so without this the
// watchdog saw a true->false drop and restarted the server ~6 minutes later,
// and a Quartz restart auto-started it from a stale shouldBeRunning flag.
// Call it explicitly from those paths only: restart, update, restore and
// Quartz's own shutdown also stop servers but must leave the intent alone.
function markDeliberateStop(id, reason) {
  const data = readJSON("assets/data.json");
  if (!data.serverStateDetails) data.serverStateDetails = {};
  const details = data.serverStateDetails[id] || (data.serverStateDetails[id] = {});
  details.shouldBeRunning = false;
  details.deliberateStopAt = Date.now();
  details.stopReason = reason || "customer";
  details.failureCount = 0;
  details.lastFailure = null;
  delete details.gaveUp;
  delete details.nextRetryAt;
  delete details.environmentFailures;
  writeJSON("assets/data.json", data);
}
function readBedrockPort(id, server) {
  if (server.differentGeyserPort !== 1 && server.differentGeyserPort !== 2) return null;
  const dir = server.software === "velocity" ? "Geyser-Velocity" : "Geyser-Spigot";
  try { return geyserPort.configuredPort(fs.readFileSync(`servers/${id}/plugins/${dir}/config.yml`, "utf8")); }
  catch (_) { return null; }
}
// Forge/NeoForge 1.17+ launch from an argfile inside
// libraries/net/{minecraftforge/forge,neoforged/neoforge}/<build>/unix_args.txt.
// True when `version` uses that layout — year-based versions (26.x, 27.x, …)
// always do, as do 1.17 and up.
function usesLoaderArgFile(version) {
  if (parseInt(version.split(".")[0]) >= 2 && !version.startsWith("1.")) {
    return true;
  }
  return parseInt(version.split(".")[1]) >= 17;
}

// Highest build number wins, comparing every number group in the folder name
// ("1.18.2-40.2.21" -> [1,18,2,40,2,21]) so a longer build sorts above a
// shorter one with the same prefix.
function compareLoaderBuilds(a, b) {
  const na = (a.match(/\d+/g) || []).map(Number);
  const nb = (b.match(/\d+/g) || []).map(Number);
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const diff = (na[i] || 0) - (nb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// Picks which build to launch out of libraries/…/forge. A server can end up
// with several here (a version or software switch leaves the old build behind),
// and this used to take readdirSync()[0] — an arbitrary directory-order pick
// that could launch a build the installer didn't just install.
//
// On the argfile layout only builds that actually have a unix_args.txt are
// eligible, since that's the file the exec line points at. If none qualify we
// still return the highest build rather than undefined, which would put the
// literal string "undefined" in the launch command.
function pickLoaderBuild(libDir, version) {
  let builds;
  try {
    builds = fs
      .readdirSync(libDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (e) {
    return undefined;
  }
  if (builds.length === 0) {
    return undefined;
  }

  const sorted = builds.slice().sort(compareLoaderBuilds);

  if (usesLoaderArgFile(version)) {
    const withArgFile = sorted.filter((build) =>
      fs.existsSync(libDir + "/" + build + "/unix_args.txt")
    );
    if (withArgFile.length > 0) {
      return withArgFile[withArgFile.length - 1];
    }
    console.log(
      "no build in " + libDir + " has a unix_args.txt — falling back to " +
        sorted[sorted.length - 1]
    );
  }

  return sorted[sorted.length - 1];
}

// Create with persistent stdin, then attach without forwarding host signals.
// No --logs here: this attaches right after `docker run` creates the
// container, so there's nothing to replay yet, and this Docker CLI doesn't
// support that flag on `attach` anyway (`docker attach --help` lists only
// --detach-keys/--no-stdin/--sig-proxy) - it used to fail every start with
// "unknown flag: --logs" (docker exit code 125) after `docker run` had
// already succeeded, leaving the container running but unattached and the
// panel reporting the server as stopped. restoreAfterRefresh below is the
// path that actually needs a log replay (reattaching after a refresh), and
// it already gets that from a separate `docker logs --follow --since`.
// The id is echoed to stderr (the [quartz-container] marker, stripped before
// display by startFailure.takeContainerId) so the exit handler can read that
// exact container's logs and remove it, never anyone else's.
function attachLaunch(command) {
  return `container=$(${command}) && echo "[quartz-container] $container" >&2 && exec docker attach --sig-proxy=false "$container"`;
}

// The storage a server may use, in decimal gigabytes (run() compares the
// folder size / 1e9 against it). Customer tiers are decided by plan product id;
// a staff clone (scripts/staffClone.js) carries the limit it was copied under in
// server.json's storageLimitGB, so a clone the feature accepts is never one
// that startup then calls oversized. Customer limits are unchanged.
function serverStorageLimitGB(server) {
  if (server && server.staffClone === true && Number.isFinite(server.storageLimitGB) && server.storageLimitGB > 0) {
    return server.storageLimitGB;
  }
  let limit = 16;
  if (config.plus == server.productID) {
    limit = 24;
  } else if (config.premium == server.productID) {
    limit = 32;
  }
  return limit;
}

// RAM (GB) a server's container gets: explicit override, else plan tier.
// Shared with setStartupFlags so -Xmx can't be saved above it.
function allocatedRamGB(server) {
  let allocatedRAM;
  // Explicit override, independent of the Stripe productID tiers below —
  // used by the modpack checker so its throwaway slot gets more headroom
  // than a basic customer server without touching billing config.
  if (server.ramOverrideGB) {
    allocatedRAM = server.ramOverrideGB;
  } else if (config.basic == server.productID) {
    allocatedRAM = 4;
  } else if (config.plus == server.productID) {
    allocatedRAM = 6;
  } else if (config.premium == server.productID) {
    allocatedRAM = 8;
  } else if (config.max == server.productID) {
    allocatedRAM = 12;
  }else {
    allocatedRAM = 4;
  }

  // Cap RAM to 1GB if testing mode is enabled
  if (config.testingMode === "true" || config.testingMode === true) {
    allocatedRAM = 1;
  }
  return allocatedRAM;
}

function isOverStorageLimit(bytes, server) {
  return bytes / 1000000000 > serverStorageLimitGB(server);
}

function run(
  id,
  software,
  version,
  addons,
  cmd,
  em,
  isNew,
  modpackURL,
  modpackID,
  modpackVersionID
) {
  if (getState(id) !== "false") return;
  const runtimeToken = trackServerRun(id);
  latestLaunchTokens.set(String(id), runtimeToken);
  try {
    const { exec, execSync, spawn } = require("child_process");
    //this looks for servers running on the same port that may obstruct startup
    killObstructingProcess(parseInt(id));

    if (fs.existsSync("servers/" + id + "/world/session.lock")) {
      fs.unlinkSync("servers/" + id + "/world/session.lock");
    }
    if (fs.existsSync("servers/" + id + "/world_nether/session.lock")) {
      fs.unlinkSync("servers/" + id + "/world_nether/session.lock");
    }
    if (fs.existsSync("servers/" + id + "/world_the_end/session.lock")) {
      fs.unlinkSync("servers/" + id + "/world_the_end/session.lock");
    }

    let server = readJSON("servers/" + id + "/server.json");
    gracefulOnlyStops.delete(String(id));
    geyserCompat.startBoot(id);
    bedrockDns.start(id);
    states[id] = "starting";
    players[id] = [];
    terminalOutput[id] = "";
    

    // A server that was created but never started still owes its new-server
    // setup. Creating it only saved the create-page choices; apply them now,
    // as the new install they were always meant to be, and clear the marker so
    // every later start is an ordinary one.
    if (server.pendingFirstRun && isNew !== true) {
      ({ software, version, addons, cmd, modpackURL, modpackID, modpackVersionID } =
        server.pendingFirstRun);
      isNew = true;
      delete server.pendingFirstRun;
      writeJSON("servers/" + id + "/server.json", server);
    }

    // i isNew is undefined, set it to true
    if (isNew == undefined) {
      isNew = true;
    }

    //make sure isNew is a boolean
    isNew = Boolean(isNew);

    if (isNew === false) {
      software = server.software;
      version = server.version;
      addons = server.addons;
    } else {
      if (fs.existsSync("assets/template/default-server-icon.png")) {
        fs.copyFileSync(
          "assets/template/default-server-icon.png",
          "servers/" + id + "/server-icon.png"
        );
      }
    }

    for (let i in cmd) {
      if (cmd[i] != undefined) {
        cmd[i] = cmd[i].toLowerCase();
      }
    }

    let folder = "servers/" + id;
    if (software == "quilt") {
      folder = "servers/" + id + "/server";
      if (!fs.existsSync(folder)) {
        try {
          fs.mkdirSync(folder);
        } catch {
          console.log("error creating server folder");
        }
      }
    }

        let count = 0;
        let readinessTail = "";
    //check if server is over storage limit
    const serverStorageLimit = serverStorageLimitGB(server);

    // Skip storage check for modpackChecker throwaway servers to avoid race conditions
    // during startup that cause false "server crashed" detections
    if (!server.modpackCheck) {
      // Check storage asynchronously without blocking
      (async () => {
        try {
          let size = await files.folderSizeRecursiveAsync(folder);
          //convert size to gb
          size = size / 1000000000;
          console.log("storage: " + size.toFixed(2)+ "/" + serverStorageLimit + "GB");
          if (isOverStorageLimit(size * 1000000000, server)) {
            states[id] = "false";
            console.log("setting status of " + id + " to false on line #12");
            // Stop the server if over limit
            throw new Error("Server is over storage limit.");
          }
        } catch (err) {
          console.error("Storage check failed for server " + id + ":", err);
        }
      })();
    }
    

    const allocatedRAM = allocatedRamGB(server);

    let startupFlags = server.startupFlags || getDefaultStartupFlags(allocatedRAM);
    // Defense in depth: setStartupFlags already rejects unsafe input before
    // it's written, but startupFlags ends up in a shell-invoked command line
    // below, so anything that reaches here outside the safe charset (e.g.
    // data written before that check existed) falls back to the default
    // rather than being trusted into the shell.
    if (!security.isSafeStartupFlags(startupFlags)) {
      console.log(`Server ${id} has unsafe startupFlags stored - ignoring and using defaults.`);
      startupFlags = getDefaultStartupFlags(allocatedRAM);
    }
    // Flags saved before setStartupFlags validated them (ticket #617: "-XmX4G")
    // make Java exit instantly on every start. Don't launch; say why.
    if (server.startupFlags) {
      const flagCheck = startFailure.validateStartupFlags(startupFlags);
      if (!flagCheck.ok) {
        const message = "Invalid startup flags: " + flagCheck.msg;
        terminalOutput[id] = "[Arth Hosting] Your server could not start. " + message +
          " Fix or clear them in Settings > Startup Flags.";
        recordStartFailure(id, null, message);
        console.log("Server " + id + " not started: invalid startup flags.");
        states[id] = "false";
        finishServerRun(id, runtimeToken);
        return;
      }
    }
    let args = [
      startupFlags + " -jar server.jar",
    ];
    //make a new folder called name using fs
    let s = "paper";
    let c = "servers";
    let installer = false;

    fs.writeFileSync(folder + "/eula.txt", "eula=true");

    //make software all lowercase
    software = software.toLowerCase();
    switch (software) {
      case "paper":
        s = "paper";
        c = "servers";
        break;
      case "velocity":
        s = "velocity";
        c = "proxies";
        break;
      case "quilt":
        s = "fabric";
        c = "modded";
        installer = true;
        break;
      case "vanilla":
        s = "vanilla";
        c = "vanilla";
        break;
      case "waterfall":
        s = "waterfall";
        c = "proxies";
        break;
      case "forge":
        s = "forge";
        c = "modded";
        installer = true;
        break;
      case "neoforge":
        s = "neoforge";
        c = "modded";
        installer = true;
        break;
      case "fabric":
        s = "fabric";
        c = "modded";

        break;
      case "snapshot":
        s = "snapshot";
        c = "vanilla";
        break;
      case "spigot":
        s = "spigot";
        c = "servers";
        break;
    }
    let javaVer = "8";
    //this selects the correct version of java for the minecraft version
    // Year-based versions (26.x, 27.x, …) always need Java 25
    if (parseInt(version.split(".")[0]) >= 2 && !version.startsWith("1.")) javaVer = "25";
    else if (parseInt(version.split(".")[1]) >= 20) javaVer = "21";
    else if (version.includes("1.19")) javaVer = "21";
    else if (version.includes("1.18")) javaVer = "17";
    else if (version.includes("1.17")) javaVer = "17";
    if (software == "velocity") javaVer = "17";

    if (software == "snapshot") {
      javaVer = "25";
    }

    if (server.javaVersion != undefined && !isNaN(server.javaVersion)) {
      javaVer = server.javaVersion;
    }

    let absolutePath = execSync("pwd").toString().trim();

    if (software == "quilt") {
      absolutePath = absolutePath + "/servers/" + id;
    }

    let port = portOffset + parseInt(id);
    //servers get four threads unless server.json asks for fewer - the modpack
    //checker pins its slots to one so several parallel checks don't
    //oversubscribe the box against the customers sharing it. Clamped to what
    //the machine actually has, otherwise a box with fewer than four threads
    //builds a cpuset string containing "undefined" and docker refuses to run.
    const requestedCores = parseInt(server.cpuCoresOverride);
    const coreCount = Math.max(
      1,
      Math.min(Number.isFinite(requestedCores) ? requestedCores : 4, threads.length)
    );
    //take the next `coreCount` threads off the front and put them back on the
    //end, so consecutive servers land on different cores
    const assigned = threads.splice(0, coreCount);
    threads.push(...assigned);

    let threadsString = assigned.join(",");

    //clear any existing items with the same id
    for (let i = 0; i < serversOnThreads.length; i++) {
      if (serversOnThreads[i].id == id) {
        serversOnThreads.splice(i, 1);
        break;
      }
    }


    serversOnThreads.push({id: id, threads: threadsString});


    //the .1 is to let java have some extra room to prevent crashes
    // Probe containers have an owned name so cleanup never kills by port.
    // The label records the probe job so a later recovery can prove ownership.
    const probeName = require("./geyserProbe.js").dockerRunArgs(server, id);
    let prefix = `docker run${probeName} -m ${allocatedRAM}.1g -di -v ${absolutePath}/servers/${id}:/server -w /server -p ${port}:${port}/tcp -p ${port}:${port}/udp -p ${port + 66}:${port + 66}/tcp -p ${port + 66}:${port + 66}/udp -p ${port + voiceChat.VOICE_PORT_OFFSET}:${port + voiceChat.VOICE_PORT_OFFSET}/udp -p ${port + voiceChat.VOICE_PORT_OFFSET}:${port + voiceChat.VOICE_PORT_OFFSET}/tcp --user 1000:1000 --cpuset-cpus="${threadsString}" eclipse-temurin:${javaVer} java`;
    console.log("prefix: " + prefix);

    let doneInstallingServer = false;

    if (!fs.existsSync(folder)) {
      try {
        fs.mkdirSync(folder);
      } catch {
        console.log("error creating server folder");
      }
      //fs.writeFileSync(folder + "/world.zip", worldFile);
    }
    if (!fs.existsSync(folder + "/plugins")) {
      fs.mkdirSync(folder + "/plugins");
    }
    if (!fs.existsSync(folder + "/mods/")) {
      fs.mkdirSync(folder + "/mods/");
    }
    if (!fs.existsSync(folder + "/.fileVersions")) {
      fs.mkdirSync(folder + "/.fileVersions");
    }
    let libraryline = "/libraries/net/minecraftforge/forge/";
    if (software == "neoforge") {
      libraryline = "/libraries/net/neoforged/neoforge/";
    }

    if (software != "quilt") {
      console.log("moving " + software + "-" + version + " to " + folder);
      // Try to find jar with any variant
      let jarPath = null;
      const jarDir = "assets/jars/";
      const jars = fs.readdirSync(jarDir);
      for (let jar of jars) {
        if (jar === software + "-" + version + ".jar") {
          jarPath = jarDir + jar;
          break;
        }
        if (jar.startsWith(software + "-" + version + "-") && jar.endsWith(".jar")) {
          jarPath = jarDir + jar;
          break;
        }
      }

      if (jarPath && fs.existsSync(jarPath)) {
        fs.copyFileSync(jarPath, folder + "/server.jar");
      }
    } else {
      fs.copyFileSync(
        "assets/jars/" + software + "-0.5.1.jar",
        "servers/" + id + "/server.jar"
      );
      args = [
        getDefaultStartupFlags(4) + " -jar server.jar install server " +
          version +
          " --download-server",
      ];
    }

    //run code for each item in addons
    //mkdir folder/world/datapacks
    // if world folder doesnt exist
    if (!fs.existsSync(folder + "/world/datapacks")) {
      if (!fs.existsSync(folder + "/world")) {
        fs.mkdirSync(folder + "/world");
      }
      fs.mkdirSync(folder + "/world/datapacks");
    }
    
    for (let i in addons) {
      let lowercase;
      let uppercase;
      let lrId;
      if (addons[i] == "terralith") {
         lowercase = "terralith";
         uppercase = "Terralith";
         lrId = "8oi3bsk5";
      }
      if (addons[i] == "incendium") {
         lowercase = "incendium";
         uppercase = "Incendium";
         lrId = "ZVzW5oNS";
      }
      if (addons[i] == "nullscape") {
         lowercase = "nullscape";
         uppercase = "Nullscape";
         lrId = "LPjGiSO4";
      }
      if (addons[i] == "structory") {
         lowercase = "structory";
         uppercase = "Structory";
         lrId = "aKCwCJlY";
      }

      // Try to find zip with any variant
      let zipPath = null;
      const jarDir = "assets/jars/";
      const jars = fs.readdirSync(jarDir);
      for (let jar of jars) {
        if (jar.startsWith(lowercase + "-" + version + "-") && jar.endsWith(".zip")) {
          zipPath = jarDir + jar;
          break;
        }
      }

      if (zipPath && fs.existsSync(zipPath)) {
        fs.copyFileSync(
          zipPath,
          folder + "/world/datapacks/lr_"+lrId+"_"+uppercase+".zip"
        );
      }

      
    }

    let data;
    if (software == "velocity") {
      if (isNew) {
        data = fs.readFileSync("assets/template/velocity.toml", "utf8");
      } else {
        data = fs.readFileSync("servers/" + id + "/velocity.toml", "utf8");
      }
      let result;
      if (keepsOwnPorts(server)) {
        result = data.replace(
          /player-info-forwarding-mode = "NONE"/g,
          `player-info-forwarding-mode = "modern"`
        );
      } else {
        result = data
          .replace(/bind = "0.0.0.0:25577"/g, `bind = "0.0.0.0:${port}"`)
          .replace(
            /player-info-forwarding-mode = "NONE"/g,
            `player-info-forwarding-mode = "modern"`
          );
      }

      fs.writeFileSync(folder + "/velocity.toml", result, "utf8");

      if (!fs.existsSync(folder + "/forwarding.secret")) {
        let secret = randomBytes(12).toString("hex");
        fs.writeFileSync(folder + "/forwarding.secret", secret, "utf8");
      }
    } else {
      if (isNew) {
        data = fs.readFileSync("assets/template/server.properties", "utf8");
        data = data.replace(/spawn-protection=16/g, `spawn-protection=0`);
        if (software == "paper") {
          let paperGlobal = fs.readFileSync(
            "assets/template/paper-global.yml",
            "utf8"
          );
          if (!fs.existsSync(folder + "/config")) {
            fs.mkdirSync(folder + "/config");
          }
          fs.writeFileSync(
            folder + "/config/paper-global.yml",
            paperGlobal,
            "utf8"
          );
        }
      } else {
        data = fs.readFileSync(folder + "/server.properties", "utf8");
      }
      let result = data;
      // A staff clone is flagged adminServer only to stay out of billing; its
      // ports are still restamped from its own id (see staffCloneSlots.js).
      if (!keepsOwnPorts(server)) {
        //find every server-port line (exact key match, so "management-server-port" etc are left alone)
        let lines = result.split("\n");
        let serverPortIndices = [];
        lines.forEach((line, idx) => {
          if (/^\s*server-port\s*=/.test(line)) {
            serverPortIndices.push(idx);
          }
        });

        //replace the first occurrence with the new port, and drop any duplicates
        if (serverPortIndices.length > 0) {
          lines[serverPortIndices[0]] = "server-port=" + port;
          for (let i = serverPortIndices.length - 1; i >= 1; i--) {
            lines.splice(serverPortIndices[i], 1);
          }
        }
        result = lines.join("\n");
      }

      fs.writeFileSync(folder + "/server.properties", result, "utf8");
    }

    //special plugin operations
    //if a plugin has a jar but not a folder, we know that
    //it hasnt been installed yet and the config needs to modified
    let plugins = fs.readdirSync(folder + "/plugins");

    if (server.javaVersion == undefined) {
      server.javaVersion = javaVer;
    }

    if (server.startupFlags == undefined) {
      server.startupFlags = getDefaultStartupFlags(allocatedRAM);
    }

    utils.writeJSON("servers/" + id + "/server.json", server);

    for (let i in plugins) {
      let isJar = plugins[i].includes(".jar");
      if (isJar) {
        if (plugins[i].includes("Dynmap")) {
          let interval1 = setInterval(() => {
            if (fs.existsSync(folder + "/plugins/dynmap/configuration.txt")) {
              let data = fs.readFileSync(
                folder + "/plugins/dynmap/configuration.txt",
                "utf8"
              );

              let lines = data.split("\n");

              let a = lines.findIndex((line) => {
                return line.includes("webserver-port");
              });

              lines[a] = "webserver-port: " + (port + 66);

              let b = lines.findIndex((line) => {
                return line.includes("deftemplatesuffix");
              });

              lines[b] = "deftemplatesuffix: vlowres";

              let c = lines.findIndex((line) => {
                return line.includes("image-format");
              });

              lines[c] = "image-format: jpg";

              fs.writeFileSync(
                folder + "/plugins/dynmap/configuration.txt",
                lines.join("\n"),

                "utf8"
              );

              if (!server.specialPlugins.includes("dynmap")) {
                server.specialPlugins.push("dynmap");
              }
              utils.writeJSON("servers/" + id + "/server.json", server);
              let interval2 = setInterval(() => {
                if (getState(id) == "true") {
                  writeTerminal(id, "dynmap fullrender world");
                  clearInterval(interval2);
                }
              }, 3000);
              clearInterval(interval1);
            }
          }, 10);
        } else {
          if (server.specialPlugins != undefined) {
            if (server.specialPlugins.includes("dynmap")) {
              server.specialPlugins.splice(
                server.specialPlugins.indexOf("dynmap"),
                1
              );
              utils.writeJSON("servers/" + id + "/server.json", server);
            }
          }
        }

        if (plugins[i].includes("BlueMap")) {
          //change accept-download to true in BlueMap/core.conf
          let interval1 = setInterval(() => {
            if (fs.existsSync(folder + "/plugins/BlueMap/core.conf")) {
              let data = fs.readFileSync(
                folder + "/plugins/BlueMap/core.conf",
                "utf8"

              );
             
              let lines = data.split("\n");
              let a = lines.findIndex((line) => {
                return line.includes("accept-download:");
              } 
);
              lines[a] = "accept-download: true";

              fs.writeFileSync(
                folder + "/plugins/BlueMap/core.conf",
                lines.join("\n"),

                "utf8"
              );

              //change the port in BlueMap/webserver.conf to port + 66
              if (fs.existsSync(folder + "/plugins/BlueMap/webserver.conf")) {
                let data2 = fs.readFileSync(
                  folder + "/plugins/BlueMap/webserver.conf",
                  "utf8"
                );
                let lines2 = data2.split("\n");
                let b = lines2.findIndex((line) => {
                  return line.includes("port:");
                });
                let configuredAlready = !lines2[b].includes("8100");
                lines2[b] = "port: " + (port + 66);
                fs.writeFileSync(
  
  
                  folder + "/plugins/BlueMap/webserver.conf",
                  lines2.join("\n"),
                  "utf8"
                );
                if (!server.specialPlugins.includes("bluemap")) { 
                  server.specialPlugins.push("bluemap");
                }
                utils.writeJSON("servers/" + id + "/server.json", server);
                if (!configuredAlready) {
                  writeTerminal(id, "say [Arth Panel] BlueMap has been configured. Please restart the server to start using it.");
                  
                }
                clearInterval(interval1);
              }
            }
          }, 10);
        } else {
          if (server.specialPlugins != undefined) {
          if (server.specialPlugins.includes("bluemap")) {
            server.specialPlugins.splice(
              server.specialPlugins.indexOf("bluemap"),
              1
            );
            utils.writeJSON("servers/" + id + "/server.json", server);
          }
        }
        }

        // Simple Voice Chat is handled once after this loop, for both its
        // plugin and its mod build - see configureVoiceChat below.

        if (plugins[i].includes("DiscordSRV")) {
          if (!server.specialPlugins.includes("discordsrv")) {
            server.specialPlugins.push("discordsrv");
          }
          utils.writeJSON("servers/" + id + "/server.json", server);
        } else {
          if (server.specialPlugins != undefined) {
          if (server.specialPlugins.includes("discordsrv")) {
            server.specialPlugins.splice(
              server.specialPlugins.indexOf("discordsrv"),
              1
            );
            utils.writeJSON("servers/" + id + "/server.json", server);
          }
        }
        }

        if (plugins[i].includes("Chunky")) {
          if (!server.specialPlugins.includes("chunky")) {
            server.specialPlugins.push("chunky");
          }
          utils.writeJSON("servers/" + id + "/server.json", server);
        } else {
          if (server.specialPlugins != undefined) {
          if (server.specialPlugins.includes("chunky")) {
            server.specialPlugins.splice(
              server.specialPlugins.indexOf("chunky"),
              1
            );
            utils.writeJSON("servers/" + id + "/server.json", server);
          }
        }
        }
      }
    }

    // A modpack being installed right now only puts its mods on disk after
    // this point, so a voice chat mod inside it can't be seen yet - watch for
    // its config anyway, since the first boot is when the mod generates it.
    configureVoiceChat(id, folder, software, port, server, {
      awaitingModpack: c == "modded" && isNew && modpackURL != undefined,
    });
    function buildGeyserConfig(existingPath) {
      //re-reads the existing config (if any) rather than the template, so a
      //re-applied port doesn't clobber other settings a user changed in it
      var configText = fs.existsSync(existingPath)
        ? fs.readFileSync(existingPath, "utf8")
        : fs.readFileSync("assets/template/geyserconfig.yml", "utf8");
      return geyserPort.updateConfig(configText, geyserPort.selectedPort(port, server.differentGeyserPort),
        server.differentGeyserPort === 1 || server.differentGeyserPort === 2);
    }

    const geyserStampedJar = fs.readdirSync("assets/jars").find(f => f.startsWith("geyser-spigot-") && f.endsWith(".jar"));

    if (software == "paper" || software == "spigot") {
      if (
        geyserStampedJar &&
        (fs.existsSync(folder + "/plugins/cx_geyser-spigot_Geyser.jar") ||
          isNew)
      ) {
        fs.copyFileSync(
          "assets/jars/" + geyserStampedJar,
          folder + "/plugins/cx_geyser-spigot_Geyser.jar"
        );
        fs.copyFileSync(
          "assets/jars/floodgate-spigot.jar",
          folder + "/plugins/cx_floodgate-spigot_Floodgate.jar"
        );
        try {
          const tag = geyserStampedJar.replace("geyser-spigot-", "").replace(".jar", "");
          const decoded = Buffer.from(tag, "base64").toString("utf8");
          const colonIdx = decoded.indexOf(":");
          const buildNumber = decoded.slice(0, colonIdx);
          const timestamp = decoded.slice(colonIdx + 1);
          const date = new Date(timestamp);
          const dateStr = date.toLocaleString("en-US", { month: "long", day: "numeric" });
          setTimeout(() => {
            terminalOutput[id] += `\n[Arth]: Geyser build ${buildNumber} from ${dateStr} is installed`;
          }, 2000);
        } catch (_) {}
      }
      //create /plugins/Geyser-Spigot/
      if (!fs.existsSync(folder + "/plugins/Geyser-Spigot")) {
        fs.mkdirSync(folder + "/plugins/Geyser-Spigot");
      }
      if (!keepsOwnPorts(server) || server.differentGeyserPort === 1 || server.differentGeyserPort === 2) {
        fs.writeFileSync(
          folder + "/plugins/Geyser-Spigot/config.yml",
          buildGeyserConfig(folder + "/plugins/Geyser-Spigot/config.yml")
        );
      }

      fs.copyFile(
        "assets/template/downloading/cx_geyser-spigot_Geyser.jar",
        folder + "/plugins/cx_geyser-spigot_Geyser.jar",
        (err) => {}
      );

      fs.copyFile(
        "assets/template/downloading/cx_floodgate-spigot_Floodgate.jar",
        folder + "/plugins/cx_floodgate-spigot_Floodgate.jar",
        (err) => {}
      );
    } else if (software == "velocity") {
      if (
        fs.existsSync("assets/jars/cx_geyser-velocity_Geyser.jar") &&
        (fs.existsSync(folder + "/plugins/cx_geyser-velocity_Geyser.jar") ||
          isNew)
      ) {
        if (!isNew) {
          fs.unlinkSync(folder + "/plugins/cx_geyser-velocity_Geyser.jar");
          fs.unlinkSync(
            folder + "/plugins/cx_floodgate-velocity_Floodgate.jar"
          );
        }
        fs.copyFileSync(
          "assets/jars/cx_geyser-velocity_Geyser.jar",
          folder + "/plugins/cx_geyser-velocity_Geyser.jar"
        );
        fs.copyFileSync(
          "assets/jars/cx_floodgate-velocity_Floodgate.jar",
          folder + "/plugins/cx_floodgate-velocity_Floodgate.jar"
        );
      }
      //create /plugins/Geyser-Spigot/
      if (!fs.existsSync(folder + "/plugins/Geyser-Velocity")) {
        fs.mkdirSync(folder + "/plugins/Geyser-Velocity");
      }
      if (!keepsOwnPorts(server) || server.differentGeyserPort === 1 || server.differentGeyserPort === 2) {
        fs.writeFileSync(
          folder + "/plugins/Geyser-Velocity/config.yml",
          buildGeyserConfig(folder + "/plugins/Geyser-Velocity/config.yml")
        );
      }
      fs.copyFile(
        "assets/template/downloading/cx_geyser-velocity_Geyser.jar",
        folder + "/plugins/cx_geyser-velocity_Geyser.jar",
        (err) => {}
      );

      fs.copyFile(
        "assets/template/downloading/cx_floodgate-velocity_Floodgate.jar",
        folder + "/plugins/cx_floodgate-velocity_Floodgate.jar",
        (err) => {}
      );
    }


    //copy /assets/template/Geyser-Spigot.jar to folder/plugins

    let ls;
    let interval = 0;
    // Only a run() that kicks off its own download gates on one. A restart, or
    // the modpack checker (which downloads separately and then calls us with
    // no URL), must never inherit a stale hold from an earlier install.
    let heldForModpack = false;
    if (c == "modded" && isNew) {
      if (modpackURL != undefined) {
        downloadModpack(id, modpackURL, modpackID, modpackVersionID);
        heldForModpack = true;
      }
    }
    if (installer) {
      // Run the installer whenever it's a brand-new server OR the expected
      // loader libraries aren't on disk yet (e.g. after a software/version
      // switch) — isNew alone isn't a reliable signal that libraries exist.
      let librariesAlreadyInstalled = fs.existsSync(folder + libraryline);
      if (isNew || !librariesAlreadyInstalled) {
        interval = 500;
        states[id] = "installing";
        //previous terminals should be cleared
        //so give extra feedback the server is installing
        terminalOutput[id] =
          "[System] Installing " +
          software.charAt(0).toUpperCase() +
          software.slice(1) +
          "...";

        if (software == "forge") {
          const forgeInstaller = spawn(
            prefix + " -jar server.jar --installServer",
            { cwd: folder, stdio: ["pipe", "pipe", "pipe"], shell: true, timeout: 600000 }
          );

          forgeInstaller.stdout.on("data", (data) => {
            // Prevent stdout from growing unbounded (100MB limit)
            if (terminalOutput[id].length < 100 * 1024 * 1024) {
              terminalOutput[id] += "\n[Forge Installer] " + data.toString();
            }
            // Installer output belongs in the server's own console, not the
            // panel's — it's already captured in terminalOutput above.
          });

          forgeInstaller.stderr.on("data", (data) => {
            // Prevent stderr from growing unbounded (100MB limit)
            if (terminalOutput[id].length < 100 * 1024 * 1024) {
              terminalOutput[id] += "\n[Forge Error] " + data.toString();
            }
          });

          forgeInstaller.on("exit", (code) => {
            console.log("Forge installer exited with code: " + code);
            terminalOutput[id] += "\n[Forge Installer] Process exited with code: " + code;
            // Don't mark as done yet - wait for libraries to actually exist
            // Poll for libraries since installer may exit before downloads complete
            let libraryCheckCount = 0;
            const maxLibraryChecks = 240;
            const libraryCheckInterval = setInterval(() => {
              libraryCheckCount++;
              if (fs.existsSync(folder + libraryline)) {
                clearInterval(libraryCheckInterval);
                customerEvents.recordForServer(id, "server.install", { software, version: String(version), ok: true, exitCode: Number(code) });
                doneInstallingServer = true;
              } else if (libraryCheckCount > maxLibraryChecks) {
                clearInterval(libraryCheckInterval);
                customerEvents.recordForServer(id, "server.install", { software, version: String(version), ok: false, exitCode: Number(code), reason: "libraries missing" });
                states[id] = "false";
                terminalOutput[id] += "\n[Error]: Forge libraries failed to download.";
              }
            }, 500);
          });
        } else {
          //quilt
          exec(
            prefix + " " + args,
            { cwd: "servers/" + id, stdio: "inherit" },
            (error, stdout, stderr) => {
              // Only the fact of a failure reaches the panel; the installer's
              // own output stays in the server console.
              if (error) console.log("Quilt installer failed for " + id + ": " + error.message);
              customerEvents.recordForServer(id, "server.install", { software, version: String(version), ok: !error });
              doneInstallingServer = true;
            }
          );
        }
      } else {
        // librariesAlreadyInstalled is guaranteed true here (see condition above)
        doneInstallingServer = true;
      }
      let timeToLoad = true;

      //wait for forge to install
      setInterval(() => {
        if (doneInstallingServer && timeToLoad) {
          timeToLoad = false;
          // The loader is installed, but a modpack install may still be
          // fetching mods — and if the pack contains any CurseForge won't
          // serve, this parks the server here until the user uploads them.
          whenClearToBoot(id, heldForModpack, () => {
          states[id] = "starting";
          terminalOutput[id] = "";

          let startupFlags = server.startupFlags || getDefaultStartupFlags(allocatedRAM);
    // Defense in depth: setStartupFlags already rejects unsafe input before
    // it's written, but startupFlags ends up in a shell-invoked command line
    // below, so anything that reaches here outside the safe charset (e.g.
    // data written before that check existed) falls back to the default
    // rather than being trusted into the shell.
    if (!security.isSafeStartupFlags(startupFlags)) {
      console.log(`Server ${id} has unsafe startupFlags stored - ignoring and using defaults.`);
      startupFlags = getDefaultStartupFlags(allocatedRAM);
    }
          let args = startupFlags;
          //-Dlog4j.configurationFile=consoleconfig.xml
          //get the forge version from the name of the folder inside /libraries/net/minecraftforge/forge/

          let execLine = "";
          let cwd = folder;

          if (software == "forge" || software == "neoforge") {
            let forgeVersion;

            if (fs.existsSync(folder +libraryline)) {
              forgeVersion = pickLoaderBuild(folder + libraryline, version);
            }

            execLine =
              prefix +
              ` @user_jvm_args.txt @${libraryline.substring(1)}${forgeVersion}/unix_args.txt "$@"`;

            // Allocate RAM to user_jvm_args.txt, or create it if missing (Forge only)
            const userJvmArgsPath = folder + "/user_jvm_args.txt";
            if (fs.existsSync(userJvmArgsPath)) {
              let data = fs.readFileSync(userJvmArgsPath, "utf8");
              let lines = data.split("\n");
              let a = lines.findIndex((line) => line.includes("-Xmx"));
              if (a !== -1) {
                lines[a] = "-Xmx" + allocatedRAM + "G";
              } else {
                lines.push("-Xmx" + allocatedRAM + "G");
              }
              fs.writeFileSync(userJvmArgsPath, lines.join("\n"), "utf8");
            } else if (software === "forge" || software === "neoforge") {
              // Create default user_jvm_args.txt if it doesn't exist
              const defaultArgs = [
                `-Xmx${allocatedRAM}G`,
                "-XX:+UseG1GC",
                "-XX:MaxGCPauseMillis=130",
                "-XX:InitiatingHeapOccupancyPercent=35",
                "-XX:+PerfDisableSharedMem",
                "-XX:G1NewCollectionThreads=4",
                "-XX:G1MaxNewGenPercent=30",
              ].join("\n");
              fs.writeFileSync(userJvmArgsPath, defaultArgs, "utf8");
            }
              
            if (software == "forge") {
              if (parseInt(version.split(".")[1]) >= 21) {
                execLine = prefix + ` -jar forge-${forgeVersion}-shim.jar`;
              }
  
              if (version.includes("1.16")) {
                execLine = prefix + ` -jar forge-${forgeVersion}.jar`;
              }
  
              if (version.includes("1.12")) {
                execLine = prefix + ` ${args} -jar forge-${forgeVersion}.jar`;
              }
  
              if (parseInt(version.split(".")[1]) <= 8) {
                let jarname = "";
                fs.readdirSync(folder).forEach((file) => {
                  if (file.includes("-universal.jar")) {
                    jarname = file;
                  }
                });
                execLine = prefix + ` -jar ${jarname}`;
              }
            } else {
              execLine = prefix + ` @user_jvm_args.txt @libraries/net/neoforged/neoforge/${forgeVersion}/unix_args.txt "$@"`;
            }

   
          } else {
       
            execLine = prefix + ` @user_jvm_args.txt @libraries/net/neoforged/neoforge/21.1.122/unix_args.txt "$@"`;
            //?
          }
          console.log("exec line: "+execLine);
          let timestamp = new Date().toLocaleTimeString();
          console.log(timestamp + " :t starting server " + id + " with:\n" + execLine);
          let containerId = null;
          let wentOnline = false;
          let exitWasStarting = false;
          let exitCode = null;
          const stderrReader = startFailure.createContainerOutputReader(
            value => { containerId = value; },
            text => { if (terminalOutput[id].length < 100 * 1024 * 1024) terminalOutput[id] += "\n" + text; }
          );
          ls = spawn(
            attachLaunch(execLine),
            { cwd: cwd, stdio: ["pipe", "pipe", "pipe"], shell: true },
            (error, stdout, stderr) => {
              if (states[id] != "false") terminalOutput[id] = stdout;
              states[id] = "false";
              console.log("setting status of " + id + " to false on line #3");
            }
          );

          ls.stdout.on("data", (data) => {
            count++;
            // stdout chunks are arbitrary; scan every chunk without inserting
            // the display buffer's newlines or dropping the first two chunks.
            const readinessText = readinessTail + data.toString();
            readinessTail = readinessText.slice(-5);
            geyserCompat.observe(id, server, data.toString());
            bedrockDns.observe(id, data.toString());
            if (count >= 3) {
              terminalOutput[id] += "\n" + data.toString();
              if (terminalOutput[id].length > 100 * 1024 * 1024) {
                terminalOutput[id] = "[...pruned first 50MB of logs...]\n" + terminalOutput[id].slice(50 * 1024 * 1024);
              }
            }
            if (
              (readinessText.includes("Done (") || terminalOutput[id].includes("Done (")) &&
              states[id] != "stopping"
            ) {
              //replace states[id] with true
              states[id] = "true";
              wentOnline = true;
              delete lastStartFailure[id];
            } else if (
              terminalOutput[id].includes(
                "Failed to start the minecraft server"
              )
            ) {
              states[id] = "false";
              console.log("Server " + id + " failed to start.");

              killObstructingProcess(parseInt(id));
              ls.kill();
            }
          });
          ls.stderr.on("data", data => {
  stderrReader.write(data);

    if (terminalOutput[id].includes("to the Docker daemon")) {
      terminalOutput[id] = "[Crash]: Docker is not properly setup. Contact an admin.";
      states[id] = "false";
    }
});
          let count2 = 0;
          let intervalID = setInterval(() => {
            if (states[id] == "stopping") {
              // Fires every 200ms while stopping — logging here floods the panel.
              if (count2 < 5 * 24) {
                ls.stdin.write("stop\n");
                count2++;
              } else if (!gracefulOnlyStops.has(String(id))) {
                states[id] = "false";
                console.log("setting status of " + id + " to false on line #5");

                killObstructingProcess(parseInt(id));
                ls.kill();
                clearInterval(intervalID);
              }
            }
          }, 200);
          eventEmitter.on("writeCmd:" + id, function () {
            ls.stdin.write(terminalInput + "\n");
          });
          ls.on("close", () => {
            stderrReader.end();
            handleLaunchExit(id, containerId, exitWasStarting, exitCode, runtimeToken);
          });
          ls.on("exit", (code, signal) => {
            finishServerRun(id, runtimeToken);
            exitWasStarting = !wentOnline && (states[id] === "starting" || (states[id] === "false" && code !== 0));
            exitCode = code;
            states[id] = "false";
            lastExitInfo[id] = { code, signal, at: Date.now() };
            console.log("setting status of " + id + " to false on line #7");
            clearInterval(intervalID);
          });
          }); //whenClearToBoot
        }
      }, interval);
    } else {
      // Fabric packs have no installer step to hide the download behind, so
      // without this the server would boot against a half-populated mods
      // folder. Starts synchronously when nothing is being downloaded.
      whenClearToBoot(id, heldForModpack, () => {
      let count = 0;
      let readinessTail = "";
      let timestamp = new Date().toLocaleTimeString();
      console.log(timestamp + " :t starting server " + id + " with:\n" + prefix + " " + args);
      let containerId = null;
      let wentOnline = false;
      let exitWasStarting = false;
      let exitCode = null;
      const stderrReader = startFailure.createContainerOutputReader(
        value => { containerId = value; },
        text => { if (terminalOutput[id].length < 100 * 1024 * 1024) terminalOutput[id] += "\n" + text; }
      );
      ls = spawn(
        attachLaunch(prefix + " " + args),
        { cwd: folder, stdio: ["pipe", "pipe", "pipe"], shell: true },
        (error, stdout, stderr) => {
          if (states[id] != "false") terminalOutput[id] = stdout;
          states[id] = "false";
          if (error) console.log("Server " + id + " exited: " + error.message);
        }
      );
      ls.stdout.on("data", (data) => {
        count++;
        // Keep readiness detection independent from console display chunks.
        const readinessText = readinessTail + data.toString();
        readinessTail = readinessText.slice(-5);
        geyserCompat.observe(id, server, data.toString());
            bedrockDns.observe(id, data.toString());
        if (count >= 3) {
          terminalOutput[id] += "\n" + data.toString();
          if (terminalOutput[id].length > 100 * 1024 * 1024) {
            terminalOutput[id] = "[...pruned first 50MB of logs...]\n" + terminalOutput[id].slice(50 * 1024 * 1024);
          }
        }
        if ((readinessText.includes("Done (") || terminalOutput[id].includes("Done (")) && states[id] != "stopping") {
          //replace states[id] with true
          states[id] = "true";
          wentOnline = true;
          delete lastStartFailure[id];
        } else if (
          terminalOutput[id].includes("Failed to start the minecraft server")
        ) {
          states[id] = "false";
          console.log("Server " + id + " failed to start.");

          killObstructingProcess(parseInt(id));
          ls.kill();
        }
      });
ls.stderr.on("data", data => {
  stderrReader.write(data);
    if (terminalOutput[id].includes("to the Docker daemon")) {
      terminalOutput[id] = "[Crash]: Docker is not properly setup. Contact an admin.";
      states[id] = "false";
      console.log("Server " + id + " could not start: Docker is not set up correctly.");
    }
  // This handler fires per stderr chunk, so nothing unconditional goes here.
});

      let count2 = 0;
      let intervalID = setInterval(() => {
        if (states[id] == "stopping") {
          // Fires every 200ms while stopping — logging here floods the panel.
          if (count2 < 5 * 24) {
            ls.stdin.write("stop\n");
            count2++;
          }
        }
      }, 200);
      eventEmitter.on("writeCmd:" + id, function () {
        ls.stdin.write(terminalInput + "\n");
      });
      ls.on("close", () => {
        stderrReader.end();
        handleLaunchExit(id, containerId, exitWasStarting, exitCode, runtimeToken);
      });
      ls.on("exit", (code, signal) => {
        finishServerRun(id, runtimeToken);
                  // terminalOutput[id] already up to date via stdout append
        exitWasStarting = !wentOnline && (states[id] === "starting" || (states[id] === "false" && code !== 0));
        exitCode = code;
        states[id] = "false";
        lastExitInfo[id] = { code, signal, at: Date.now() };
        console.log("Server " + id + " stopped (exit code " + code + ")");
        // The last 2000 chars go to logs/crash.txt below when this wasn't a
        // clean stop — no need to mirror server output into the panel console.

        if (!fs.existsSync("logs/crash.txt")) {
          fs.writeFileSync("logs/crash.txt", "");
        }
        if (
          !terminalOutput[id].includes("stop") &&
          !terminalOutput[id].includes("Stopping server") &&
          !terminalOutput[id].includes("Stopping the server") &&
          !terminalOutput[id].includes("Server stopped")
        ) {
          fs.appendFileSync(
            "logs/crash.txt", Date.now().toString() + "\n" +
            terminalOutput[id].slice(-2000) + "\n"
          );
        }
        clearInterval(intervalID);
      });
      }); //whenClearToBoot
    }

    //for every item in the cmd array, run the command
    //`ls` is only set here when the spawn happened synchronously above - the
    //installer path (and now a held modpack install) assigns it later, so this
    //has always been a no-op for those and must not throw for them either
    for (let i in cmd) {
      if (ls && cmd[i] != undefined && cmd[i] != "op") {
        ls.stdin.write(cmd[i] + "\n");
      }
    }




  } catch (e) {
    console.log(e.message);
    terminalOutput[id] =
      "Server failed to start. Here is the error message:\n\n"+e.message+"\n"+e.stack;
    for (let i in e.message.split("\n")) {
      let item = e.message.split("\n")[i];
      if (item.includes("no such file or directory, open")) terminalOutput[id] = "[Error]: Missing file "+ item.split("y, open ")[1];
    }
    states[id] = "false";
  }
}
// Points Simple Voice Chat (plugin or mod build) at the UDP port the docker run
// line publishes for it. Runs before launch, so an existing config is correct
// before the JVM reads it; on the first boot after installing voice chat the
// mod only writes its config mid-startup, so that case is watched for and the
// customer is told a restart picks it up. Runs in run()'s try block, but a
// voice chat problem must never stop a server from starting, hence the catch.
function configureVoiceChat(id, folder, software, port, server, options) {
  if (keepsOwnPorts(server)) {
    voiceChat.stopWatching(id);
    return;
  }
  const voicePort = port + voiceChat.VOICE_PORT_OFFSET;
  try {
    const result = voiceChat.syncVoicePort(folder, software, voicePort);
    if (result.skipped) {
      console.log(`Server ${id}: left voice chat config alone - ${result.skipped}`);
    }

    if (Array.isArray(server.specialPlugins)) {
      const listed = server.specialPlugins.includes("voicechat");
      if (result.installed && !listed) server.specialPlugins.push("voicechat");
      if (!result.installed && listed) server.specialPlugins.splice(server.specialPlugins.indexOf("voicechat"), 1);
      if (result.installed !== listed) utils.writeJSON("servers/" + id + "/server.json", server);
    }

    if (result.pending || (!result.installed && options && options.awaitingModpack)) {
      voiceChat.watchForGeneratedConfig(id, folder, software, voicePort, {
        getState: () => getState(id),
        timeoutMs: result.pending ? 15 * 60 * 1000 : 45 * 60 * 1000,
        onConfigured: (configured) => {
          if (!configured.changed) return;
          terminalOutput[id] +=
            `\n[Arth]: Simple Voice Chat has been set up on port ${voicePort}. Restart the server to start using it.`;
        },
      });
    } else {
      voiceChat.stopWatching(id);
    }
  } catch (e) {
    console.log(`Server ${id}: could not configure voice chat - ${e.message}`);
  }
}

// A server held for manual mods has no process to send `stop` to, so its state
// would never settle back to "false" on its own. Dropping the hold is the stop.
function isHeldForManualMods(id) {
  return getPendingManualMods(id).length > 0;
}

function stop(id, options) {
  if (options && options.gracefulOnly) gracefulOnlyStops.add(String(id));
  else gracefulOnlyStops.delete(String(id));
  if (isHeldForManualMods(id)) {
    releaseManualModsHold(id);
    states[id] = "false";
    return;
  }
  states[id] = "stopping";
}

function stopAsync(id, callback) {
  gracefulOnlyStops.delete(String(id));
  if (states[id] == "false") {
    callback();
  } else if (isHeldForManualMods(id)) {
    releaseManualModsHold(id);
    states[id] = "false";
    callback();
  } else {
    states[id] = "stopping";
    const key = String(id);
    pendingStopCallbacks.set(key, (pendingStopCallbacks.get(key) || 0) + 1);
    const intervalId = setInterval(() => {
      if (states[id] === "false") {
        clearInterval(intervalId); // Clear the interval once the condition is met
        const remaining = (pendingStopCallbacks.get(key) || 1) - 1;
        if (remaining) pendingStopCallbacks.set(key, remaining); else pendingStopCallbacks.delete(key);
        callback();
      }
    }, 200);
  }
}

function killAsync(id, callback) {
  gracefulOnlyStops.delete(String(id));
  if (states[id] == "false") {
    callback();
  } else {
    releaseManualModsHold(id);
    killObstructingProcess(parseInt(id));
    states[id] = "false";
    callback();
  }
}

function kill(id) {
  gracefulOnlyStops.delete(String(id));
  releaseManualModsHold(id);
  killObstructingProcess(parseInt(id));
  states[id] = "false";
}

// Last `chars` of a server's console output, without touching the incremental
// read index readTerminal() maintains for connected clients. Used by the
// modpack checker to record why a start failed.
function getTerminalTail(id, chars = 4000) {
  const output = terminalOutput[id];
  if (typeof output !== "string") return "";
  return output.length > chars ? output.slice(output.length - chars) : output;
}
// Global state to track terminal processing index
if (typeof globalTerminalState === 'undefined') {
  var globalTerminalState = {};
}

function readTerminal(id) {
  let server = readJSON("servers/" + id + "/server.json");
  let fullOutput = terminalOutput[id];
  
  // Initialize processing state
  if (!globalTerminalState[id]) {
    globalTerminalState[id] = { index: 0 };
  }
  let state = globalTerminalState[id];
  if (fullOutput === undefined) {
    fullOutput = "";
  }
  // Process only new content
  let newOutput = fullOutput.slice(state.index);
  state.index = fullOutput.length;
  
  // Process each line individually
  let lines = newOutput.split('\n');
  for (let line of lines) {
    // Java player connection attempt - resolves the uuid, but fires whether
    // or not the whitelist/ban list goes on to let them in, so it only
    // primes the cache below rather than marking them online directly.
    if (line.includes("UUID of player")) {
      let match = line.match(/UUID of player (\w+) is ([a-f0-9-]+)/);
      if (match) {
        let name = match[1];
        let uuid = match[2];

        pendingUuids[id] = pendingUuids[id] || {};
        pendingUuids[id][name] = uuid;
      }
    }

    // Java player join - the actual game-state event, symmetric with "left
    // the game" below. A rejected connection never reaches this line, so it
    // can't get stuck online with no matching leave to remove it.
    if (line.includes(" joined the game")) {
      let match = line.match(/: (\S+) joined the game$/);
      if (match) {
        let name = match[1];
        let uuid = pendingUuids[id] && pendingUuids[id][name];
        if (uuid) {
          players[id] = players[id] || [];
          if (!players[id].some(p => p.uuid === uuid)) {
            players[id].push({ name, uuid });
          }
        }
      }
    }

    // Bedrock player join
    if (line.includes(" joined (UUID: ")) {
      let match = line.match(/(.*) joined \(UUID: ([a-f0-9-]+)\)/);
      if (match) {
        let fullName = match[1];
        let name = '.' + fullName.split('.').pop();
        let uuid = match[2];
        
        players[id] = players[id] || [];
        if (!players[id].some(p => p.uuid === uuid)) {
          players[id].push({ name, uuid });
        }
      }
    }
    
    // Player leave (both Java/Bedrock)
    if (line.includes(" left the game")) {
      let match = line.match(/: (\S+) left the game$/);
      if (match) {
        let name = match[1];
        console.log("Player left: " + name);
        players[id] = players[id] || [];
        players[id] = players[id].filter(p => p.name !== name);
      }
    }
  }
  
  // Return simplified output
  return files.simplifyTerminal(fullOutput, server.software);
}


function writeTerminal(id, cmd) {
  terminalInput = cmd;
  let timestamp = new Date().toLocaleTimeString();
  console.log("[" + timestamp + "] writing to terminal: " + cmd);
  eventEmitter.emit("writeCmd:" + id);
}
// Runs `worker` over `items` with at most `limit` in flight at once. `limit`
// defaults to Infinity (start everything at once) so normal customer installs
// keep their existing behavior — only callers that pass a real cap (the
// modpack checker) are throttled. Workers here never reject, so this only
// needs to track completion, not success/failure.
function runLimited(items, limit, worker) {
  return new Promise((resolve) => {
    if (items.length === 0) return resolve();
    let index = 0;
    let inFlight = 0;
    let completed = 0;

    function startNext() {
      while (inFlight < limit && index < items.length) {
        const item = items[index++];
        inFlight++;
        worker(item).then(() => {
          inFlight--;
          completed++;
          if (completed === items.length) resolve();
          else startNext();
        });
      }
    }

    startNext();
  });
}

// Looks up the real download URL for one CurseForge mod file, with a couple
// retries. A 429/5xx here is CurseForge asking us to back off, not the mod
// being unavailable - blindly treating it the same as a clean "no data"
// response (an author who disabled third-party downloads) turns transient
// rate-limit noise into a permanent "mod failed" result, which is exactly
// what made the modpack checker's throttled, multi-minute download runs
// (see MOD_DOWNLOAD_CONCURRENCY in modpackChecker.js) shed far more mods
// than a customer's install, which fires every lookup at once and clears in
// a couple of seconds. Only the transient cases are retried; a real "no
// data" 200 is never retried since asking again won't change the answer.
// Turns a curl outcome into the kind of sentence a human reading the admin
// dashboard actually wants, instead of a bare status code.
function describeCurseForgeFailure(status, error) {
  if (error) return `Request failed (${error.message})`;
  if (status === 429) return "Rate limited by CurseForge";
  // CurseForge's own documented behavior for this endpoint: a 403 here means
  // the author turned off third-party download hosting for this file, not
  // that our key is bad (a bad key would 403 every mod, not a handful).
  if (status === 403) return "Author disabled third-party downloads (403)";
  if (status === 404) return "File not found on CurseForge";
  if (status >= 500 && status < 600) return `CurseForge server error (HTTP ${status})`;
  if (status === 200) return "Author disabled third-party downloads";
  return `HTTP ${status === null || Number.isNaN(status) ? "unknown" : status}`;
}

function fetchCurseForgeDownloadUrl(projectID, fileID, apiKey, attempt = 1) {
  const MAX_ATTEMPTS = 3;
  const BACKOFF_MS = [1500, 4000];
  const STATUS_MARKER = "HTTPSTATUS:";

  return new Promise((resolve) => {
    const handle = (error, stdout) => {
        stdout = stdout || "";
        const markerIndex = stdout.lastIndexOf(STATUS_MARKER);
        const status = markerIndex !== -1 ? parseInt(stdout.slice(markerIndex + STATUS_MARKER.length)) : null;
        const body = markerIndex !== -1 ? stdout.slice(0, markerIndex) : stdout;

        let url = null;
        try {
          url = JSON.parse(body).data || null;
        } catch (e) {
          // Not JSON (an HTML error page, a truncated body, ...) - url stays null.
        }

        if (url) return resolve({ url, reason: null });

        const transient = !!error || status === 429 || (status >= 500 && status < 600);
        if (transient && attempt < MAX_ATTEMPTS) {
          const delay = BACKOFF_MS[attempt - 1] || 4000;
          console.log(
            `CurseForge download-url lookup for mod ${projectID} file ${fileID} got ` +
              `${error ? "an exec error (" + error.message + ")" : "HTTP " + status} - ` +
              `retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_ATTEMPTS}).`
          );
          setTimeout(() => {
            fetchCurseForgeDownloadUrl(projectID, fileID, apiKey, attempt + 1).then(resolve);
          }, delay);
          return;
        }

        const reason = describeCurseForgeFailure(status, error);
        console.log(
          `CurseForge has no usable download for mod ${projectID} file ${fileID}: ` +
            `${reason} - ${(body || "(empty body)").slice(0, 200).trim()}`
        );
        resolve({ url: null, reason });
    };

    security
      .execFileAsync("curl", [
        "-s",
        "-w",
        `\n${STATUS_MARKER}%{http_code}`,
        "-X",
        "GET",
        `https://api.curseforge.com/v1/mods/${projectID}/files/${fileID}/download-url`,
        "-H",
        `x-api-key: ${apiKey}`,
      ])
      .then(
        ({ stdout }) => handle(null, stdout),
        (error) => handle(error, error.stdout)
      );
  });
}

// Downloads one mod file with a couple of retries. A valid download URL
// doesn't guarantee the transfer itself succeeds - a CDN edge hiccup or a
// dropped connection leaves an empty/missing file with no explanation, which
// is exactly what showed up as "File never landed on disk" with zero detail
// once the lookup-step retry above started actually distinguishing real
// blocks (403s) from transient ones. `files.downloadAsync` (used elsewhere
// for one-off downloads) doesn't check the result or report why, so this
// runs its own curl instead of reusing it, keeping that shared helper's
// behavior untouched for its other callers.
function downloadModFileWithRetry(destPath, url, attempt = 1) {
  const MAX_ATTEMPTS = 3;
  const BACKOFF_MS = [1500, 4000];

  return new Promise((resolve) => {
    // --fail matters as much as the retry: without it curl treats a CDN's
    // 403/429/5xx body as a "successful" download and writes it to
    // destPath, so a rate-limited request would otherwise look identical to
    // a real mod jar to the size>0 check below.
    security.curlDownloadFile(url, destPath, { maxTimeSec: 60 }).then(
      () => downloadModFileWithRetryFinish(null),
      (error) => downloadModFileWithRetryFinish(error)
    );

    function downloadModFileWithRetryFinish(error) {
      // curl writes straight to destPath with no atomic temp+rename, so a
      // timeout or dropped connection mid-transfer can leave a truncated but
      // non-empty file behind. Checking size alone would accept that as a
      // real download and skip the retry below - error must rule it out too.
      let ok = false;
      try {
        ok = !error && fs.existsSync(destPath) && fs.statSync(destPath).size > 0;
      } catch (e) {}

      if (ok) return resolve({ ok: true, reason: null });

      if (attempt < MAX_ATTEMPTS) {
        const delay = BACKOFF_MS[attempt - 1] || 4000;
        console.log(
          `Downloading ${destPath} failed` +
            (error ? ` (${error.message})` : " (empty file)") +
            ` - retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_ATTEMPTS}).`
        );
        setTimeout(() => {
          downloadModFileWithRetry(destPath, url, attempt + 1).then(resolve);
        }, delay);
        return;
      }

      resolve({
        ok: false,
        reason: error
          ? `Download failed after ${MAX_ATTEMPTS} attempts (${error.message})`
          : `Download produced an empty file after ${MAX_ATTEMPTS} attempts`,
      });
    }
  });
}

// Response headers worth keeping from a curl -D dump - enough to see the
// redirect chain, what the CDN actually served, and any rate limiting,
// without carrying cookies or anything request-specific.
const INTERESTING_RESPONSE_HEADERS = [
  "content-length",
  "content-type",
  "location",
  "server",
  "via",
  "age",
  "date",
  "etag",
  "last-modified",
  "accept-ranges",
  "cache-control",
  "x-cache",
  "cf-cache-status",
  "cf-ray",
  "x-amz-cf-pop",
  "x-served-by",
  "retry-after",
  "x-ratelimit-remaining",
];

// curl -D with -L writes one header block per hop (redirects first), so the
// first content-length in the file is usually a redirect's 0, not the file's.
function parseCurlHeaderDump(text) {
  if (!text) return null;
  const hops = [];
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^HTTP\/\S+\s+\d{3}/.test(line)) {
      current = { status: parseInt(line.split(/\s+/)[1], 10), headers: {} };
      hops.push(current);
    } else if (current && line.includes(":")) {
      const idx = line.indexOf(":");
      const key = line.slice(0, idx).trim().toLowerCase();
      if (INTERESTING_RESPONSE_HEADERS.includes(key)) current.headers[key] = line.slice(idx + 1).trim();
    }
  }
  return hops;
}

function finalContentLength(hops) {
  const ok = (hops || []).filter((h) => h.status >= 200 && h.status < 300 && h.headers["content-length"]);
  return ok.length ? parseInt(ok[ok.length - 1].headers["content-length"], 10) : null;
}

function topEntries(dir, max = 25) {
  try {
    const all = fs.readdirSync(dir);
    return { count: all.length, names: all.slice(0, max) };
  } catch (e) {
    return { count: null, error: e.code || e.message };
  }
}

function countFilesBounded(dir, limit = 5000) {
  let count = 0;
  const stack = [dir];
  while (stack.length && count < limit) {
    const d = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) stack.push(d + "/" + entry.name);
      else count++;
      if (count >= limit) break;
    }
  }
  return { count, capped: count >= limit };
}

// exec() with the step recorded to this server's install trace (command,
// duration, exit code/signal, output tails), and its callback guarded: a throw
// in there used to vanish into run.js's process-wide handlers and leave the
// install unsettled forever. Now it's traced, and onThrow settles the install
// so whoever is waiting finds out immediately instead of timing out.
function tracedExec(id, step, command, options, callback, onThrow) {
  const startedAt = Date.now();
  diagnostics.traceInstall(id, step + ".start", { command });
  return exec(command, options, (error, stdout, stderr) => {
    diagnostics.traceInstall(id, step + ".end", {
      durationMs: Date.now() - startedAt,
      ok: !error,
      exitCode: error ? (error.code !== undefined ? error.code : null) : 0,
      signal: error && error.signal ? error.signal : null,
      killed: !!(error && error.killed),
      errorMessage: error ? diagnostics.tail(error.message, 1000) : null,
      stdoutTail: diagnostics.tail(stdout, 1500),
      stderrTail: diagnostics.tail(stderr, 1500),
    });
    try {
      callback(error, stdout, stderr);
    } catch (e) {
      diagnostics.traceInstall(id, step + ".callbackThrew", {
        message: e.message,
        stack: diagnostics.tail(e.stack, 2000),
      });
      console.log(`Modpack install step ${step} threw for server ${id}: ${e.message}`);
      if (onThrow) onThrow(e);
    }
  });
}

// Copies everything inside `src` into `dest`, merging into existing folders -
// what `cp -r src/* dest/` did, minus the shell. The source here is a folder
// named by whoever built the modpack zip ("Cursed Walking - 1.20.1 -
// v3.3(patch) Server Pack"), and interpolating that into a shell string both
// broke on ordinary punctuation (/bin/sh: Syntax error: "(" unexpected - the
// copy failed and the pack booted with an empty mods/ folder) and would have
// run anything a hostile pack put in a folder name. Like the glob, dotfiles at
// the top level are skipped.
function copyDirContents(src, dest) {
  let copied = 0;
  for (const name of fs.readdirSync(src)) {
    if (name.startsWith(".")) continue;
    fs.cpSync(src + "/" + name, dest + "/" + name, { recursive: true, force: true });
    copied++;
  }
  return copied;
}

// Same treatment as downloadModFileWithRetry, but for the modpack archive
// itself (.zip/.mrpack) rather than a single mod jar. Unlike per-mod
// downloads, this one previously went through files.downloadAsync, which has
// no --fail, no timeout, no retry, and discards curl's exit code entirely -
// so a transient CDN blip (rate limit, reset connection) silently produced a
// corrupt/partial archive that got unzipped anyway, surfacing later as "no
// mods extracted" with no indication the download itself was the problem.
// The timeout is longer than the per-mod one since these archives (server
// packs especially) can run into the hundreds of MB.
function downloadModpackArchiveWithRetry(id, destPath, url, attempt = 1, extraHeaderArgs = []) {
  const MAX_ATTEMPTS = 3;
  const BACKOFF_MS = [2000, 6000];
  // Some server packs (Better MC-style megapacks especially) run close to
  // 1GB - 300s wasn't enough to finish one at typical transfer rates, so
  // every attempt hit the cap and restarted from scratch, guaranteeing failure.
  const MAX_TIME_SEC = 480;
  const POLL_MS = 750;

  if (!security.isAllowedURL(url, MODPACK_ALLOWED_HOSTS)) {
    return Promise.resolve({
      ok: false,
      reason: `Refused to download modpack archive from disallowed host: ${url}`,
    });
  }

  return new Promise((resolve) => {
    // curl writes response headers here as they arrive, well before the body
    // finishes - that's where Content-Length comes from for the progress bar.
    const headerPath = destPath + ".headers";
    archiveDownloadProgress[id] = {
      active: true,
      url,
      bytesDownloaded: 0,
      totalBytes: null,
      startedAt: Date.now(),
    };
    const attemptStartedAt = Date.now();
    diagnostics.traceInstall(id, "archive.attempt.start", {
      attempt,
      url,
      maxTimeSec: MAX_TIME_SEC,
      // Names only - the values carry the CurseForge API key.
      requestHeaders: extraHeaderArgs
        .filter((arg, i) => extraHeaderArgs[i - 1] === "-H")
        .map((h) => h.split(":")[0]),
    });

    const poll = setInterval(() => {
      const progress = archiveDownloadProgress[id];
      if (!progress) return;
      try {
        progress.bytesDownloaded = fs.statSync(destPath).size;
      } catch (e) {}
      if (!progress.totalBytes) {
        // The first content-length in this file is a redirect hop's (0) -
        // take the 2xx response's instead. See parseCurlHeaderDump.
        try {
          const length = finalContentLength(parseCurlHeaderDump(fs.readFileSync(headerPath, "utf8")));
          if (length) progress.totalBytes = length;
        } catch (e) {}
      }
    }, POLL_MS);

    security
      .curlDownloadFile(url, destPath, {
        maxTimeSec: MAX_TIME_SEC,
        extraArgs: ["-D", headerPath, ...extraHeaderArgs],
      })
      .then(
        () => downloadModpackArchiveFinish(null),
        (error) => downloadModpackArchiveFinish(error)
      );

    function downloadModpackArchiveFinish(error) {
      clearInterval(poll);
      if (archiveDownloadProgress[id]) archiveDownloadProgress[id].active = false;
      let headerDump = null;
      try {
        headerDump = fs.readFileSync(headerPath, "utf8");
      } catch (e) {}
      try {
        fs.unlinkSync(headerPath);
      } catch (e) {}
      let finalSize = null;
      try {
        finalSize = fs.statSync(destPath).size;
      } catch (e) {}
      // The 750ms poll can stop one tick short of the real final size.
      if (archiveDownloadProgress[id] && finalSize !== null) archiveDownloadProgress[id].bytesDownloaded = finalSize;
      const hops = parseCurlHeaderDump(headerDump);
      const contentLength = finalContentLength(hops);
      const elapsedMs = Date.now() - attemptStartedAt;
      diagnostics.traceInstall(id, "archive.attempt.end", {
        attempt,
        durationMs: elapsedMs,
        curlOk: !error,
        exitCode: error ? (error.code !== undefined ? error.code : null) : 0,
        signal: error && error.signal ? error.signal : null,
        errorMessage: error ? diagnostics.tail(error.message, 1000) : null,
        stderrTail: error && error.stderr ? diagnostics.tail(error.stderr, 1500) : null,
        fileSize: finalSize,
        contentLength,
        sizeMatchesContentLength: contentLength !== null && finalSize !== null ? contentLength === finalSize : null,
        avgBytesPerSec: finalSize ? Math.round(finalSize / Math.max(1, elapsedMs / 1000)) : null,
        responseHops: hops,
      });

      // Same reasoning as downloadModFileWithRetryFinish: curl can leave a
      // truncated but non-empty archive behind on a timed-out or reset
      // transfer, so size alone isn't enough to call this a success.
      let ok = false;
      try {
        ok = !error && fs.existsSync(destPath) && fs.statSync(destPath).size > 0;
      } catch (e) {}

      if (ok) return resolve({ ok: true, reason: null });

      // curl's actual failure - previously only console.log'd below, so a
      // stalled/hung download gave no way to tell "why" from outside this
      // process. Recorded on the SAME progress object the byte-count
      // diagnostics already read, so a rich single-check result carries the
      // real cause (timeout, connection reset, TLS error, ...) instead of
      // just a frozen byte count with no explanation.
      if (archiveDownloadProgress[id]) {
        archiveDownloadProgress[id].lastError = {
          attempt,
          message: error ? error.message : "curl produced an empty file",
          code: error && error.code !== undefined ? error.code : null,
          signal: error && error.signal ? error.signal : null,
          stderr: error && error.stderr ? String(error.stderr).trim().slice(0, 2000) : null,
          at: Date.now(),
        };
      }

      if (attempt < MAX_ATTEMPTS) {
        const delay = BACKOFF_MS[attempt - 1] || 6000;
        console.log(
          `Downloading modpack archive ${destPath} failed` +
            (error ? ` (${error.message})` : " (empty file)") +
            ` - retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_ATTEMPTS}).`
        );
        diagnostics.traceInstall(id, "archive.retryScheduled", { nextAttempt: attempt + 1, delayMs: delay });
        setTimeout(() => {
          downloadModpackArchiveWithRetry(id, destPath, url, attempt + 1, extraHeaderArgs).then(resolve);
        }, delay);
        return;
      }

      diagnostics.traceInstall(id, "archive.gaveUp", { attempts: MAX_ATTEMPTS });

      resolve({
        ok: false,
        reason: error
          ? `Download failed after ${MAX_ATTEMPTS} attempts (${error.message})`
          : `Download produced an empty file after ${MAX_ATTEMPTS} attempts`,
      });
    }
  });
}

// CurseForge exposes, per mod project, whether its author lets third-party
// launchers download it (`allowModDistribution`). A false there means every
// download-url lookup for that mod comes back empty no matter how often we
// ask, so the pack cannot be installed unattended - somebody has to fetch
// those jars from the website by hand.
//
// Looked up in bulk via POST /v1/mods rather than per mod, so a 200-mod pack
// costs one or two extra requests instead of 200 on top of the download-url
// calls the install already makes. CurseForge doesn't document a cap on
// modIds.length, so this chunks conservatively rather than assuming one -
// a request that's too large should degrade to several smaller ones, not
// silently drop mods off the end of an untested limit. This is only ever an
// optimization: fetchCurseForgeDownloadUrl() below still catches a mod this
// call misses (a false negative here just costs one wasted lookup, not a
// missed detection).
function fetchCurseForgeModMeta(projectIDs, apiKey) {
  const CHUNK = 100;
  const unique = [
    ...new Set(projectIDs.map(Number).filter((n) => !Number.isNaN(n))),
  ];
  const meta = new Map();

  const fetchChunk = (chunk) =>
    security
      .execFileAsync(
        "curl",
        [
          "-s",
          "-X",
          "POST",
          "https://api.curseforge.com/v1/mods",
          "-H",
          `x-api-key: ${apiKey}`,
          "-H",
          "Content-Type: application/json",
          "-H",
          "Accept: application/json",
          "--data",
          JSON.stringify({ modIds: chunk }),
        ],
        { maxBuffer: 64 * 1024 * 1024 }
      )
      .then(({ stdout }) => {
        try {
          const mods = JSON.parse(stdout).data || [];
          for (const mod of mods) {
            meta.set(mod.id, {
              name: mod.name,
              slug: mod.slug,
              websiteUrl: (mod.links && mod.links.websiteUrl) || null,
              logoUrl: (mod.logo && mod.logo.thumbnailUrl) || null,
              // Only an explicit false counts as blocked - a missing field
              // (an older or partial response) must not park a whole server.
              allowModDistribution: mod.allowModDistribution,
            });
          }
        } catch (e) {
          console.log("CurseForge bulk mod lookup returned unparseable JSON.");
        }
      })
      .catch((error) => {
        console.log("CurseForge bulk mod lookup failed: " + error.message);
      });

  const chunks = [];
  for (let i = 0; i < unique.length; i += CHUNK) {
    chunks.push(unique.slice(i, i + CHUNK));
  }
  return chunks
    .reduce((chain, chunk) => chain.then(() => fetchChunk(chunk)), Promise.resolve())
    .then(() => meta);
}

// The jar's own file name, so the upload modal can tell the user exactly which
// file the server is waiting for. Only called for mods already known to be
// blocked, so this is a handful of requests per pack rather than one per mod.
// The file endpoint still serves metadata when `downloadUrl` is null, which is
// the whole reason it's usable here.
function fetchCurseForgeFileName(projectID, fileID, apiKey) {
  return security
    .execFileAsync("curl", [
      "-s",
      "-X",
      "GET",
      `https://api.curseforge.com/v1/mods/${projectID}/files/${fileID}`,
      "-H",
      `x-api-key: ${apiKey}`,
    ])
    .then(({ stdout }) => {
      try {
        const data = JSON.parse(stdout).data || {};
        return data.fileName || data.displayName || null;
      } catch (e) {
        return null;
      }
    })
    .catch(() => null);
}

function isThirdPartyBlockedReason(reason) {
  return (
    typeof reason === "string" &&
    reason.toLowerCase().includes("third-party downloads")
  );
}

// deleteClientSideMods() bins anything on this list right after an install, so
// there's no point sending the user off to CurseForge for one - the jar would
// be deleted the moment it landed. Same normalisation as the deleter itself.
function isClientSideModName(fileName) {
  if (!fileName) return false;
  let list;
  try {
    list = fs.readFileSync("assets/clientsidemods.txt", "utf8").split("\n");
  } catch (e) {
    return false;
  }
  const normalized = fileName.toLowerCase().replace(/[-_]/g, "");
  return list.some((entry) => {
    const match = entry.toLowerCase().replace(/[-_]/g, "").trim();
    return match && normalized.includes(match);
  });
}

// Turns the raw blocked-mod records into what the panel shows the user: a real
// mod name, the CurseForge pages to grab the jar from, and the file name the
// server expects.
function buildManualModList(id, blocked, apiKey) {
  return Promise.all(
    blocked.map(({ projectID, fileID, info }) =>
      fetchCurseForgeFileName(projectID, fileID, apiKey).then((fileName) => ({
        projectId: projectID,
        fileId: fileID,
        name: info.name || "CurseForge mod " + projectID,
        fileName: fileName || null,
        logoUrl: info.logoUrl || null,
        //  /files/<id> is the page with the changelog and the button;
        //  /download/<id> starts the download straight away.
        pageUrl: info.websiteUrl ? info.websiteUrl + "/files/" + fileID : null,
        downloadUrl: info.websiteUrl
          ? info.websiteUrl + "/download/" + fileID
          : null,
      }))
    )
  ).then((mods) => mods.filter((m) => !isClientSideModName(m.fileName || m.name)));
}

// Per-server record of an in-flight (or finished) modpack install. run() uses
// this to hold a server back from booting while its mods are still landing,
// and to park it indefinitely when the pack contains mods CurseForge won't
// serve - see whenClearToBoot().
const modpackDownloads = {};

function beginModpackDownload(id) {
  modpackDownloads[id] = {
    done: false,
    startedAt: Date.now(),
    manualMods: [],
    announced: false,
    waitAnnounced: false,
    released: false,
    cancelled: false,
  };
}

function finishModpackDownload(id, manualMods, download) {
  // A download abandoned by its caller (the checker moving on to the next
  // pack, a reinstall landing mid-flight) can settle long after a newer
  // downloadModpack() call has replaced the record for this id. Marking the
  // new record done would let whoever is waiting on it proceed with a
  // half-installed pack, so a finish only counts for the record it belongs to.
  if (download && modpackDownloads[id] !== download) {
    diagnostics.traceInstall(id, "download.finishIgnoredAsStale", {});
    return;
  }
  if (!modpackDownloads[id]) beginModpackDownload(id);
  modpackDownloads[id].manualMods = manualMods || [];
  modpackDownloads[id].done = true;
  const dp = downloadProgress[id] || {};
  customerEvents.recordForServer(id, "modpack.install", {
    ok: !(dp.failed > 0),
    modsFailed: Number(dp.failed) || 0,
    manualModsNeeded: modpackDownloads[id].manualMods.length,
  });
  diagnostics.traceInstall(id, "download.settled", { manualMods: modpackDownloads[id].manualMods.length });
}

// Read-only view of the install record the modpack checker (and run()) wait
// on - "is it settled, and how long has it been going" is the first question
// when an install looks stuck.
function getModpackDownloadRecord(id) {
  const d = modpackDownloads[id];
  if (!d) return null;
  return {
    done: d.done,
    startedAt: d.startedAt,
    ageMs: Date.now() - d.startedAt,
    announced: d.announced,
    released: d.released,
    cancelled: d.cancelled,
    manualModsCount: d.manualMods.length,
  };
}

// True once the downloadModpack() call currently on record for this server has
// fully settled - every download finished (or conclusively failed), filters
// run, manual-mod list built. The modpack checker waits on this for server
// packs, which carry their mods pre-bundled and no manifest, so the index-file
// rewrite it watches for manifest packs never happens.
function isModpackDownloadSettled(id) {
  const d = modpackDownloads[id];
  return !!(d && d.done);
}

// Whether the downloadModpack() call on record for this server is still in
// flight. The modsDownloadProgress route keys on this rather than on
// isModpackDownloadSettled because a server with no record at all also reads
// as "not settled", and the progress counts linger after an install until the
// next one resets them.
function isModpackDownloadActive(id) {
  const d = modpackDownloads[id];
  return !!(d && !d.done);
}

// The mods this server is still waiting on. Empty once the user has supplied
// them (or gave up and stopped the server), so this doubles as "is this server
// currently held?".
//
// Gated on `announced`, not just `done` - a modpack can be (re)installed on an
// already-running server via POST /:id/modpack, which calls downloadModpack()
// directly without going through run(). That path never engages
// whenClearToBoot (see heldForModpack in run()), so it never actually holds a
// boot - the next Start is a normal, ungated one. Without this check, this
// function would still report the blocked mods from that install, and the
// frontend would show a "server is waiting on mods" modal for a server that
// isn't waiting on anything - it already started (or will) regardless.
function getPendingManualMods(id) {
  const d = modpackDownloads[id];
  if (!d || !d.done || !d.announced || d.released || d.cancelled) return [];
  return d.manualMods.map((mod) => ({ ...mod }));
}

// Called by POST /server/:id/manual-mods once the uploaded jars are on disk.
function resumeManualMods(id) {
  const d = modpackDownloads[id];
  if (!d) return false;
  d.released = true;
  d.manualMods = [];
  if (typeof terminalOutput[id] === "string") {
    terminalOutput[id] +=
      "\n[Arth Hosting] Manual mods received — starting the server.";
  }
  console.log("Server " + id + " released from its manual-mod hold.");
  return true;
}

// A held server has no process to send `stop` to, so stopping one means
// dropping the hold itself - otherwise whenClearToBoot() would boot it later.
function releaseManualModsHold(id) {
  if (modpackDownloads[id]) modpackDownloads[id].cancelled = true;
}

function announceManualMods(id) {
  const d = modpackDownloads[id];
  if (!d || d.announced) return;
  d.announced = true;
  states[id] = "starting";
  if (typeof terminalOutput[id] !== "string") terminalOutput[id] = "";
  // The frontend watches for this exact prefix and opens the upload modal with
  // the JSON that follows it, so keep the wording stable and keep it one line.
  terminalOutput[id] +=
    "\n[Arth Hosting] This server has the following mods that need to be downloaded manually: " +
    JSON.stringify({ mods: d.manualMods });
  console.log(
    "Server " +
      id +
      " is holding startup for " +
      d.manualMods.length +
      " mod(s) CurseForge won't serve."
  );
}

// Give up waiting on a download that never settled rather than parking the
// server forever - something upstream broke, and a stuck "starting" with no
// console is worse than a server that boots with mods missing.
const MAX_DOWNLOAD_HOLD_MS = 30 * 60 * 1000;

// Calls `start` as soon as this server is clear to boot. `engaged` is false for
// every server that didn't kick off a modpack download in this run() call
// (restarts, and the modpack checker, which downloads separately and would
// otherwise inherit a stale hold) - those start synchronously, exactly as
// before.
function whenClearToBoot(id, engaged, start) {
  if (!engaged) return start();

  const check = () => {
    const d = modpackDownloads[id];
    if (!d) return start();
    if (d.cancelled) return;

    if (!d.done) {
      if (Date.now() - d.startedAt > MAX_DOWNLOAD_HOLD_MS) {
        console.log(
          "Modpack download for server " + id + " never finished — booting anyway."
        );
        return start();
      }
      if (!d.waitAnnounced) {
        d.waitAnnounced = true;
        if (typeof terminalOutput[id] !== "string") terminalOutput[id] = "";
        terminalOutput[id] += "\n[Arth Hosting] Downloading modpack mods…";
      }
      return setTimeout(check, 1000);
    }

    if (!d.released && d.manualMods.length > 0) {
      announceManualMods(id);
      return setTimeout(check, 1000);
    }

    start();
  };

  check();
}

// Safety net for a server pack that still extracted with its mods/ folder
// nested somewhere under the server root instead of at the top level Forge
// actually reads - whatever the cause (an unwrap loop that gave up too early,
// a pack nested deeper than expected, ...), a populated mods/ folder one level
// down next to an empty top-level one is a strong signal extraction is at
// fault, not the pack. Only checks one level down - deep enough for the
// "whole pack landed as an unflattened wrapper folder" case without turning
// into an open-ended filesystem walk.
function findNestedModsFolder(root) {
  let children;
  try {
    children = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    return null;
  }
  for (const entry of children) {
    if (!entry.isDirectory() || entry.name === "mods" || entry.name === "temp") continue;
    const candidate = root + "/" + entry.name + "/mods";
    try {
      if (fs.readdirSync(candidate).some((f) => f.endsWith(".jar"))) return candidate;
    } catch (e) {}
  }
  return null;
}

// A file literally named manifest.json existing after extraction isn't proof
// it's a CurseForge modpack manifest - some server packs bundle a manifest.json
// of their own from a different tool, most commonly ServerPackCreator, whose
// `files` array is a flat list of extracted file paths rather than
// {projectID, fileID} mod references. Trusting the filename alone sent every
// entry in a pack like that through a per-file CurseForge download lookup
// that could only ever 404 - real CurseForge manifests always carry
// manifestType, and any files entries they do have are always objects with a
// projectID, so either signal is enough to tell the two apart.
function looksLikeCurseForgeManifest(modpack) {
  if (!modpack || !Array.isArray(modpack.files)) return false;
  if (modpack.manifestType === "minecraftModpack") return true;
  if (modpack.files.length === 0) return true;
  const first = modpack.files[0];
  return !!first && typeof first === "object" && "projectID" in first;
}

// Shared tail end for a server pack install: mods are already bundled in the
// zip (recovering a still-nested mods/ first if needed), so there's nothing
// to download per-mod - just filter, count what's there, and settle the
// download record. Used both when there's no manifest.json at all and when
// one exists but isn't actually a CurseForge manifest (see
// looksLikeCurseForgeManifest).
function finishServerPackInstall(id, folder, download) {
  try {
    const topHasJars = fs.readdirSync(folder + "/mods").some((f) => f.endsWith(".jar"));
    if (!topHasJars) {
      const nested = findNestedModsFolder(folder);
      if (nested) {
        console.log(
          `Server pack for ${id} extracted with mods/ nested under ${nested} - recovering it into ${folder}/mods.`
        );
        diagnostics.traceInstall(id, "serverPack.recoveringNestedMods", { from: nested });
        for (const jar of fs.readdirSync(nested)) {
          fs.renameSync(nested + "/" + jar, folder + "/mods/" + jar);
        }
      }
    }
  } catch (e) {
    console.log("Could not check for a nested mods folder for server " + id + ": " + e.message);
  }
  deleteClientSideMods(id);
  resolveModConflicts(id);
  let serverPackModCount = 0;
  try {
    serverPackModCount = fs.readdirSync(folder + "/mods").filter((f) => f.endsWith(".jar")).length;
  } catch (e) {}
  downloadProgress[id].total = serverPackModCount;
  downloadProgress[id].completed = serverPackModCount;
  diagnostics.traceInstall(id, "serverPack.finish", {
    jarCount: serverPackModCount,
    removedClientSide: (modFilterStats[id] && modFilterStats[id].removedClientSide.length) || 0,
    disabledByConflict: (modFilterStats[id] && modFilterStats[id].disabledByConflict.length) || 0,
  });
  tracedExec(id, "serverPack.removeTemp", "rm -r " + folder + "/temp", {}, () => {});
  finishModpackDownload(id, [], download);
}

function downloadModpack(id, modpackURL, modpackID, versionID, concurrency = Infinity) {
  const folder = "servers/" + id;
  resetDownloadProgress(id);
  resetModFilterStats(id);
  resetArchiveDownloadProgress(id);
  diagnostics.resetInstallTrace(id);
  beginModpackDownload(id);
  // Every finish below names this record so a finish outliving this call
  // can't settle a newer install's record - see finishModpackDownload.
  const download = modpackDownloads[id];
  diagnostics.traceInstall(id, "download.begin", {
    url: modpackURL,
    modpackID: modpackID === undefined ? null : modpackID,
    versionID: versionID === undefined ? null : versionID,
    branch: modpackURL.includes("modrinth.com") ? "modrinth" : modpackURL.includes("forge") ? "curseforge" : "unrecognised",
    concurrency: concurrency === Infinity ? "unbounded" : concurrency,
  });
  // Anything thrown in the callback chains below used to vanish into run.js's
  // process-wide handlers and leave this install unsettled forever - trace it
  // and settle, so whoever is waiting learns about it immediately.
  const failInstall = (step) => (e) => {
    diagnostics.traceInstall(id, "install.threw", {
      during: step,
      message: e && e.message,
      stack: diagnostics.tail(e && e.stack, 2000),
    });
    console.log("Modpack install for server " + id + " threw during " + step + ": " + (e && e.message));
    finishModpackDownload(id, [], download);
  };

  // Every mod below is fetched with `curl -o <folder>/mods/<name>.jar`, and
  // curl won't create the directory — it just fails, silently, for every mod.
  // run() happens to make this folder before it calls us, so callers that
  // download first (the modpack checker) would otherwise install nothing.
  try {
    fs.mkdirSync(folder + "/mods", { recursive: true });
  } catch (e) {
    console.log("Could not create mods folder for server " + id + ": " + e.message);
  }

  if (modpackURL.includes("modrinth.com")) {
    downloadModpackArchiveWithRetry(id, folder + "/modpack.mrpack", modpackURL).then(({ ok, reason }) => {
      if (!ok) {
        console.log("Modpack archive download failed for server " + id + ": " + reason);
        return finishModpackDownload(id, [], download);
      }
        tracedExec(
          id,
          "mrpack.unzip",
          "unzip -qo " + folder + "/modpack.mrpack" + " -d " + folder,
          { maxBuffer: 1024 * 1024 * 50 },
          (error, stdout, stderr) => {
            tracedExec(
              id,
              "mrpack.copyOverrides",
              "cp -r " + folder + "/overrides/* " + folder + "/",
              {},
              (error, stdout, stderr) => {
                diagnostics.traceInstall(id, "mrpack.afterCopy", {
                  hasIndex: fs.existsSync(folder + "/modrinth.index.json"),
                  serverRootTop: topEntries(folder, 40),
                });
                if (fs.existsSync(folder + "/modrinth.index.json")) {
                  //there's an odd bug where the file has no read access, so this changes that
                  tracedExec(id, "mrpack.chmodIndex", "chmod +r " + folder + "/modrinth.index.json", {}, (x) => {
                    let modpack = JSON.parse(
                      fs.readFileSync(folder + "/modrinth.index.json")
                    );

                    //for each file in modpack.files, download it
                    const modFilesToDownload = [];
                    for (let i in modpack.files) {
                      //if the prefixhas a backslash, convert it to slash, as backslashes are ignored in linux
                      if (modpack.files[i].path.includes("\\")) {
                        modpack.files[i].prefix = modpack.files[i].path.replace(
                          /\\/g,
                          "/"
                        );
                      }

                      if (modpack.files[i].path.includes("mods/")) {
                        modFilesToDownload.push(modpack.files[i]);
                      }
                    }
                    //don't scan/filter mods or hand back control until every mod
                    //download above has actually finished writing to disk
                    downloadProgress[id].total = modFilesToDownload.length;
                    runLimited(modFilesToDownload, concurrency, (file) => new Promise((resolve) => {
                      const displayName = file.path.split("mods/")[1] || file.path;
                      downloadProgress[id].inFlight.push(displayName);
                      const destPath =
                        folder +
                          "/mods/lr_" +
                          file.downloads[0].split("data/")[1].split("/versions")[0] + "_" +
                          file.path.split("mods/")[1].split(".jar")[0].replace("_", "-").replace(" ", "-")+".jar";
                      // downloadModFileWithRetry retries transient CDN blips on
                      // its own, and only reports back once it's given up - so
                      // "not ok" here means the file genuinely never landed.
                      downloadModFileWithRetry(destPath, file.downloads[0]).then(({ ok, reason }) => {
                        const idx = downloadProgress[id].inFlight.indexOf(displayName);
                        if (idx !== -1) downloadProgress[id].inFlight.splice(idx, 1);
                        if (ok) {
                          downloadProgress[id].completed++;
                        } else {
                          downloadProgress[id].failed++;
                          downloadProgress[id].failedMods.push({
                            name: displayName,
                            reason: reason || "Download failed for an unknown reason",
                            // No per-file project id in modrinth.index.json to
                            // look a real mod name up by - displayName is
                            // already the real filename, unlike the CF branch.
                            platform: "mr",
                            projectId: null,
                          });
                        }
                        resolve();
                      });
                    })).then(() => {
                    //copy override mods over one again since sometimes it doesnt work
                    execSync(
                      "cp -r " + folder + "/overrides/* " + folder + "/"
                    );
                    //add in modpackID so that it frontends can check for updates later
                    modpack.projectID = modpackID;
                    modpack.platform = "mr";
                    modpack.currentVersionDateAdded = Date.now();
                    modpack.versionID = versionID;
                    writeJSON(folder + "/modrinth.index.json", modpack);
                    deleteClientSideMods(id);
                    resolveModConflicts(id);
                    // Modrinth serves every file from its own CDN, so there's
                    // no equivalent of CurseForge's per-author distribution
                    // opt-out and nothing can ever need a manual upload here.
                    finishModpackDownload(id, [], download);
                    // Cosmetic, so it runs alongside rather than blocking.
                    setModpackIcon(id, "mr", modpackID).catch((e) =>
                      console.log("Modpack icon failed for " + id + ": " + e.message)
                    );
                    return utils.refreshPermissions();
                    }).catch(failInstall("mrpack.afterModDownloads"));
                  }, failInstall("mrpack.chmodIndex"));
                } else {
                  // No index file means the download or unzip fell over. Let
                  // the server through rather than parking it on a hold that
                  // will never resolve.
                  finishModpackDownload(id, [], download);
                }
              },
              failInstall("mrpack.copyOverrides")
            );
          },
          failInstall("mrpack.unzip")
        );
      }
    ).catch(failInstall("mrpack.afterArchiveDownload"));
    //curseforge download URLs are usually from 'forgecdn.net', so we check for 'forge' instead of 'curseforge'.
  } else if (modpackURL.includes("forge")) {
    const apiKey = config.curseforgeKey;
    // CurseForge requires this on the actual CDN download now too (not just
    // the metadata/resolve API calls) - see "Introducing API Key
    // Authentication for CurseForge File Downloads" (enforced 2026-07-16).
    // Without it, edge.forgecdn.net downloads aren't cleanly rejected, just
    // heavily deprioritized - which is what a "didn't finish downloading"
    // timeout with a large-but-incomplete file on disk actually was.
    const archiveHeaderArgs = apiKey ? ["-H", "x-api-key: " + apiKey] : [];

    downloadModpackArchiveWithRetry(id, folder + "/modpack.zip", modpackURL, 1, archiveHeaderArgs).then(({ ok, reason }) => {
      if (!ok) {
        console.log("Modpack archive download failed for server " + id + ": " + reason);
        return finishModpackDownload(id, [], download);
      }
        console.log("downloading modpack from forge...");
        //make the directory "temp"
        if (!fs.existsSync(folder + "/temp")) {
          fs.mkdirSync(folder + "/temp");
        }
        tracedExec(
          id,
          "serverPack.unzip",
          "unzip -qo " + folder + "/modpack.zip" + " -d " + folder + "/temp",
          // Quiet, with room to spare: without -q unzip prints a line per
          // entry, and exec()'s default 1MB buffer is small for a pack with
          // thousands of files.
          { maxBuffer: 1024 * 1024 * 50 },
          (error, stdout, stderr) => {
            diagnostics.traceInstall(id, "serverPack.extracted", {
              tempTop: topEntries(folder + "/temp"),
              tempFiles: countFilesBounded(folder + "/temp"),
              hasOverridesFolder: fs.existsSync(folder + "/temp/overrides"),
            });
            let overridesFolder = "/temp/overrides";
            //if theres no overrides folder, get the name of the folder inside temp
            if (!fs.existsSync(folder + "/temp/overrides")) {
              overridesFolder = "/temp";
              //deletes .txt files, so it only moves over mods and configs and such.
              //execSync (not exec) matters here - the readdirSync just below
              //reads this same folder, and an async delete racing an
              //unrelated sync read meant a leftover .txt could make
              //tempFiles.length come out wrong depending on timing, silently
              //skipping the flatten below on an otherwise perfectly good pack.
              const txtCleanupStartedAt = Date.now();
              try {
                execSync(
                  "find " + folder + "/temp -type f -name '*.txt' -delete"
                );
                diagnostics.traceInstall(id, "serverPack.removeTxtFiles", { durationMs: Date.now() - txtCleanupStartedAt, ok: true });
              } catch (e) {
                diagnostics.traceInstall(id, "serverPack.removeTxtFiles", {
                  durationMs: Date.now() - txtCleanupStartedAt,
                  ok: false,
                  errorMessage: diagnostics.tail(e.message, 1000),
                });
                console.log(
                  "Could not clean up server pack .txt files for " + id + ": " + e.message
                );
              }

              if (fs.existsSync(folder + "/temp/server.properties")) {
                fs.unlinkSync(folder + "/temp/server.properties");
              }

              // Server pack zips are usually wrapped in one named folder
              // (e.g. "DeceasedCraft_Server_v5.5.5/") rather than extracting
              // flat. The old approach only checked for exactly one level of
              // wrapping and silently gave up - no logging, no fallback - the
              // moment that assumption didn't hold (see the .txt-file race
              // this comment block already documents one instance of; there
              // are other ways for an extra top-level entry to show up that
              // aren't a race at all, just a pack with two-deep nesting or an
              // extra loose file). Walk down through wrapper folders instead
              // of asserting there's exactly one, so a pack that doesn't
              // match the single-level assumption still gets unwrapped
              // instead of being copied in unflattened with cp() none the
              // wiser afterwards.
              let contentDir = folder + "/temp";
              let wrapDepth = 0;
              while (wrapDepth++ < 4) {
                let entries;
                try {
                  entries = fs.readdirSync(contentDir);
                } catch (e) {
                  break;
                }
                if (entries.length !== 1 || entries[0] === "mods") break;
                const nested = contentDir + "/" + entries[0];
                if (!fs.statSync(nested).isDirectory()) break;
                contentDir = nested;
              }
              overridesFolder = contentDir.slice(folder.length);
              if (overridesFolder !== "/temp") {
                console.log(
                  `Server pack for ${id} was wrapped ${wrapDepth - 1} folder(s) deep (${overridesFolder}) - unwrapped instead of copying it in as-is.`
                );
              }

              console.log(overridesFolder);
            }

            console.log("Unzipping modpack for server " + id + "...");
            if (error) console.log("Modpack unzip error for " + id + ": " + error.message);
            diagnostics.traceInstall(id, "serverPack.copySource", {
              overridesFolder,
              sourceTop: topEntries(folder + overridesFolder, 40),
            });
            // Native copy, not a shell - see copyDirContents.
            const copyStartedAt = Date.now();
            diagnostics.traceInstall(id, "serverPack.copyContent.start", { from: folder + overridesFolder, to: folder });
            let copyError = null;
            let copiedEntries = 0;
            try {
              copiedEntries = copyDirContents(folder + overridesFolder, folder);
            } catch (e) {
              copyError = e;
              console.log("Copying server pack contents failed for " + id + ": " + e.message);
            }
            diagnostics.traceInstall(id, "serverPack.copyContent.end", {
              durationMs: Date.now() - copyStartedAt,
              ok: !copyError,
              copiedEntries,
              errorMessage: copyError ? diagnostics.tail(copyError.message, 1000) : null,
            });
            (() => {
                let modsJarCount = null;
                try {
                  modsJarCount = fs.readdirSync(folder + "/mods").filter((f) => f.endsWith(".jar")).length;
                } catch (e) {}
                diagnostics.traceInstall(id, "serverPack.afterCopy", {
                  serverRootTop: topEntries(folder, 40),
                  modsJarCount,
                  hasManifest: fs.existsSync(folder + "/temp/manifest.json"),
                });
                if (fs.existsSync(folder + "/temp/manifest.json")) {
                  //there's an odd bug where the file has no read access, so this changes that
                  tracedExec(id, "serverPack.chmodManifest", "chmod +r " + folder + "/temp/manifest.json", {}, (x) => {
                    fs.copyFileSync(
                      folder + "/temp/manifest.json",
                      folder + "/curseforge.index.json"
                    );
                    let modpack = JSON.parse(
                      fs.readFileSync(folder + "/curseforge.index.json")
                    );
                    diagnostics.traceInstall(id, "serverPack.manifest", {
                      isCurseForgeManifest: looksLikeCurseForgeManifest(modpack),
                      manifestType: modpack && modpack.manifestType ? modpack.manifestType : null,
                      filesCount: modpack && Array.isArray(modpack.files) ? modpack.files.length : null,
                    });

                    if (!looksLikeCurseForgeManifest(modpack)) {
                      console.log(
                        `Server pack for ${id} has a manifest.json that isn't a CurseForge manifest ` +
                          `(likely from a packaging tool like ServerPackCreator) - installing it as a ` +
                          `plain server pack instead of trying to download its "files" entries from CurseForge.`
                      );
                      fs.unlinkSync(folder + "/curseforge.index.json");
                      return finishServerPackInstall(id, folder, download);
                    }

                    console.log("modpackID:" + modpackID);
                    //don't scan/filter mods or clean up until every mod
                    //download above has actually finished writing to disk
                    downloadProgress[id].total = modpack.files.length;
                    // Mods CurseForge won't hand over, collected as the loop
                    // runs and handed to run() at the end so it can park the
                    // server until the user uploads them.
                    const blocked = [];
                    const clientSideModProjectIds = loadClientSideModProjectIds();
                    const metaStartedAt = Date.now();
                    diagnostics.traceInstall(id, "mods.metaLookup.start", { count: modpack.files.length });
                    fetchCurseForgeModMeta(
                      modpack.files.map((f) => f.projectID),
                      apiKey
                    ).then((modMeta) => {
                      const blockedUpFront = modpack.files.filter(
                        (f) =>
                          (modMeta.get(Number(f.projectID)) || {})
                            .allowModDistribution === false
                      ).length;
                      diagnostics.traceInstall(id, "mods.metaLookup.end", {
                        durationMs: Date.now() - metaStartedAt,
                        metaFound: modMeta.size,
                        blockedUpFront,
                      });
                      if (blockedUpFront > 0) {
                        console.log(
                          "Modpack for server " + id + ": " + blockedUpFront + " of " +
                            modpack.files.length +
                            " mods have third-party downloads disabled and will need uploading by hand."
                        );
                      }
                      return runLimited(modpack.files, concurrency, (file) => new Promise((resolve) => {
                      let projectID = file.projectID;
                      let fileID = file.fileID;
                      console.log(projectID + " " + fileID);
                      const displayName = "CF mod " + projectID;
                      const destPath = folder + "/mods/cf_" + projectID + "_CFMod.jar";
                      // Known client-side mod - skip the download entirely
                      // rather than fetch a jar deleteClientSideMods would
                      // only bin a moment later. That filename match can't
                      // see this one anyway: files here are always saved as
                      // cf_<projectID>_CFMod.jar, never the mod's real name.
                      if (clientSideModProjectIds.has(Number(projectID))) {
                        downloadProgress[id].completed++;
                        modFilterStats[id].removedClientSide.push(
                          displayName + " (client-side, not downloaded)"
                        );
                        return resolve();
                      }
                      downloadProgress[id].inFlight.push(displayName);
                      // fetchCurseForgeDownloadUrl and downloadModFileWithRetry
                      // both retry transient failures themselves, but this is
                      // still the final say on success - only count a mod once
                      // its jar is actually on disk, not just because neither
                      // helper reported an error.
                      const finishMod = (failureReason) => {
                        const idx = downloadProgress[id].inFlight.indexOf(displayName);
                        if (idx !== -1) downloadProgress[id].inFlight.splice(idx, 1);
                        let ok = false;
                        try {
                          ok = fs.existsSync(destPath) && fs.statSync(destPath).size > 0;
                        } catch (e) {}
                        if (ok) {
                          downloadProgress[id].completed++;
                        } else {
                          downloadProgress[id].failed++;
                          downloadProgress[id].failedMods.push({
                            name: displayName,
                            reason: failureReason || "Download failed for an unknown reason",
                            // displayName is just "CF mod <id>" - the manifest
                            // never carries a real name, so the frontend looks
                            // it up from this on click.
                            platform: "cf",
                            projectId: projectID,
                          });
                          // Only a distribution block is worth stopping the
                          // server for - it's the one failure retrying the
                          // install can never fix. Rate limits and CDN blips
                          // stay ordinary failures so a flaky run doesn't
                          // demand a manual upload the user doesn't owe.
                          if (
                            isThirdPartyBlockedReason(failureReason) ||
                            modInfo.allowModDistribution === false
                          ) {
                            blocked.push({ projectID, fileID, info: modInfo });
                          }
                        }
                        resolve();
                      };
                      const modInfo = modMeta.get(Number(projectID)) || {};
                      // CurseForge has already told us this one is off limits,
                      // so skip the lookup instead of spending a request to be
                      // told 403.
                      if (modInfo.allowModDistribution === false) {
                        return finishMod("Author disabled third-party downloads");
                      }
                      fetchCurseForgeDownloadUrl(projectID, fileID, apiKey).then(({ url, reason }) => {
                        if (!url) return finishMod(reason);
                        downloadModFileWithRetry(destPath, url).then(({ reason: dlReason }) =>
                          finishMod(dlReason)
                        );
                      });
                    }));
                    }).then(() => {
                    diagnostics.traceInstall(id, "mods.downloadsDone", {
                      completed: downloadProgress[id].completed,
                      failed: downloadProgress[id].failed,
                      blocked: blocked.length,
                    });
                    //add in modpackID so that it frontends can check for updates later
                    modpack.projectID = modpackID;
                    modpack.platform = "cf";
                    modpack.currentVersionDateAdded = Date.now();
                    modpack.versionID = versionID;
                    writeJSON(folder + "/curseforge.index.json", modpack);
                    deleteClientSideMods(id);
                    resolveModConflicts(id);
                    // Naming the blocked mods needs one request each, so it
                    // runs after the filters rather than before - the index
                    // file above is the modpack checker's completion signal
                    // and mustn't wait on the network. With nothing blocked
                    // this resolves on the next tick and costs the boot
                    // nothing.
                    buildManualModList(id, blocked, apiKey)
                      .then((manualMods) => finishModpackDownload(id, manualMods, download))
                      .catch((e) => {
                        console.log(
                          "Could not describe blocked mods for server " + id + ": " + e.message
                        );
                        finishModpackDownload(id, [], download);
                      });
                    // Cosmetic, so it runs alongside rather than blocking.
                    setModpackIcon(id, "cf", modpackID).catch((e) =>
                      console.log("Modpack icon failed for " + id + ": " + e.message)
                    );
                    //remove temp folder
                    tracedExec(id, "serverPack.removeTemp", "rm -r " + folder + "/temp", {}, () => {});
                    }).catch(failInstall("mods.pipeline"));
                  }, failInstall("serverPack.chmodManifest"));
                } else {
                  // No manifest.json at all - a plain server pack, mods
                  // pre-bundled with nothing to download per-mod. Same
                  // finish as the "manifest.json exists but isn't really a
                  // CurseForge manifest" case above - see
                  // finishServerPackInstall.
                  finishServerPackInstall(id, folder, download);
                }
            })();
          },
          failInstall("serverPack.unzip")
        );
      }
    ).catch(failInstall("serverPack.afterArchiveDownload"));
  } else {
    // A URL from neither host means nothing will be downloaded, so settle the
    // record immediately - run() waits on it before booting.
    console.log("Unrecognised modpack URL for server " + id + ": " + modpackURL);
    diagnostics.traceInstall(id, "download.unrecognisedUrl", {});
    finishModpackDownload(id, [], download);
  }
}

function killObstructingProcess(id) {
  commands.stopContainerOnPort(portOffset + id);
}

function getPlayerList(id) {
  if (players[id] == undefined) {
    players[id] = [];
  }
  return players[id];
}

// Minecraft only reads servers/<id>/server-icon.png, and only when it is
// exactly 64x64. Modpack artwork is usually 256x256 and Modrinth sometimes
// serves WebP, so it has to be converted. Needs ImageMagick on the host
// (`apt install imagemagick`); without it the default icon is left alone.
let imageMagickBin; // undefined = not looked up yet, null = not installed

function findImageMagick() {
  if (imageMagickBin !== undefined) return imageMagickBin;

  imageMagickBin = commands.findBinary(["magick", "convert"]);

  if (!imageMagickBin) {
    console.log(
      "ImageMagick not found — modpack artwork won't be used as the server icon. " +
        "Install it with `" + commands.installHint("imagemagick") + "`."
    );
  }
  return imageMagickBin;
}

async function modpackIconUrl(platform, modpackID) {
  if (modpackID === undefined || modpackID === null || modpackID === "") return null;

  try {
    if (platform === "mr") {
      const response = await fetch(
        `https://api.modrinth.com/v2/project/${encodeURIComponent(modpackID)}`,
        { signal: AbortSignal.timeout(15000) }
      );
      if (!response.ok) return null;
      const project = await response.json();
      return project.icon_url || null;
    }

    const apiKey = config.curseforgeKey;
    if (!apiKey) return null;
    const response = await fetch(
      `https://api.curseforge.com/v1/mods/${encodeURIComponent(modpackID)}`,
      { headers: { "x-api-key": apiKey }, signal: AbortSignal.timeout(15000) }
    );
    if (!response.ok) return null;
    const logo = (await response.json())?.data?.logo;
    return (logo && (logo.thumbnailUrl || logo.url)) || null;
  } catch (e) {
    console.log("Could not look up modpack artwork: " + e.message);
    return null;
  }
}

async function setModpackIcon(id, platform, modpackID) {
  const magick = findImageMagick();
  if (!magick) return;

  const url = await modpackIconUrl(platform, modpackID);
  // Plain http(s) only. execFile below doesn't use a shell, but this also
  // rejects anything odd coming back from the APIs.
  if (!url || !/^https?:\/\/\S+$/.test(url)) return;

  const { execFile } = require("child_process");
  const tmp = `servers/${id}/.modpack-icon`;
  const dest = `servers/${id}/server-icon.png`;

  await new Promise((resolve) => {
    execFile("curl", ["-sS", "-L", "--max-time", "30", "-o", tmp, url], () => resolve());
  });
  if (!fs.existsSync(tmp)) return;

  await new Promise((resolve) => {
    execFile(
      magick,
      [
        // [0] takes the first frame — without it an animated source makes
        // ImageMagick write server-icon-0.png, server-icon-1.png, ...
        `${tmp}[0]`,
        // ^ scales to cover then centre-crops, so a non-square logo isn't squashed.
        "-resize",
        "64x64^",
        "-gravity",
        "center",
        "-extent",
        "64x64",
        // Force a plain 32-bit RGBA PNG; Minecraft is picky about the rest.
        `PNG32:${dest}`,
      ],
      (error, stdout, stderr) => {
        if (error) {
          console.log(
            "Could not convert modpack artwork for server " + id + ": " +
              String(stderr || error.message).trim()
          );
        } else {
          // The server reads this from inside the container as uid 1000, and
          // refreshPermissions may already have run by the time we get here.
          try {
            fs.chmodSync(dest, 0o664);
          } catch (e) {
            // best effort
          }
          console.log("Set modpack artwork as the server icon for " + id);
        }
        resolve();
      }
    );
  });

  try {
    fs.unlinkSync(tmp);
  } catch (e) {
    // best effort
  }
}

// What the two mods/ filters below took out on the most recent install, keyed
// by server id. Only the modpack checker reads it: without this, mods the panel
// itself removed look identical to mods that failed to download, and a healthy
// pack gets recorded as "179/187 mods".
const modFilterStats = {};

function emptyModFilterStats() {
  return { removedClientSide: [], disabledByConflict: [] };
}

function resetModFilterStats(id) {
  modFilterStats[id] = emptyModFilterStats();
}

function getModFilterStats(id) {
  const stats = modFilterStats[id] || emptyModFilterStats();
  return {
    removedClientSide: [...stats.removedClientSide],
    disabledByConflict: [...stats.disabledByConflict],
  };
}

// Live per-mod download progress, keyed by server id. Read by the modpack
// checker's stream endpoint so the admin dashboard can show a real "X/Y mods,
// N downloading right now" panel instead of a spinner for the several minutes
// a big pack takes to fetch.
const downloadProgress = {};

function emptyDownloadProgress() {
  return { total: 0, completed: 0, failed: 0, inFlight: [], failedMods: [] };
}

function resetDownloadProgress(id) {
  downloadProgress[id] = emptyDownloadProgress();
}

function getDownloadProgress(id) {
  const progress = downloadProgress[id] || emptyDownloadProgress();
  return { ...progress, inFlight: [...progress.inFlight], failedMods: [...progress.failedMods] };
}

// Live progress of the raw archive download (modpack.zip/.mrpack) itself,
// keyed by server id - separate from downloadProgress (per-mod downloads)
// above, since a large server pack's archive can be the better part of a
// gigabyte and take several minutes on its own with nothing else happening
// yet. Without this the admin dashboard had no way to tell "still downloading
// a huge zip" apart from "stuck" during that stretch. totalBytes is null
// until the response headers arrive (or forever, if the server never sends
// Content-Length) - callers should treat that as "unknown size", not zero.
const archiveDownloadProgress = {};

function emptyArchiveDownloadProgress() {
  return { active: false, url: null, bytesDownloaded: 0, totalBytes: null, startedAt: null };
}

function resetArchiveDownloadProgress(id) {
  archiveDownloadProgress[id] = emptyArchiveDownloadProgress();
}

function getArchiveDownloadProgress(id) {
  return { ...(archiveDownloadProgress[id] || emptyArchiveDownloadProgress()) };
}

// Project IDs already known to be client-side, sourced from
// assets/clientsidemodids.txt (each entry in clientsidemods.txt looked up on
// CurseForge). The CurseForge manifest branch of downloadModpack() saves every
// mod as cf_<projectID>_CFMod.jar, so deleteClientSideMods' filename match
// below never sees the mod's real name for that path - checking the project
// ID up front means the client-side mod is never downloaded in the first
// place, rather than fetched only to be deleted a moment later.
function loadClientSideModProjectIds() {
  const ids = new Set();
  let raw;
  try {
    raw = fs.readFileSync("assets/clientsidemodids.txt", "utf8");
  } catch (e) {
    return ids;
  }
  for (const line of raw.split("\n")) {
    const id = Number(line.trim().split("\t")[1]);
    if (!Number.isNaN(id)) ids.add(id);
  }
  return ids;
}

// Returns the file names it deleted. Runs before resolveModConflicts on an
// install; modFilterStats for this server is reset once at the top of
// downloadModpack(), not here, so project-ID skips recorded during the
// download loop survive into this call.
function deleteClientSideMods(id) {
  // NOTE: `id` here is already the full server folder name (e.g. "128"),
  // same as everywhere else in this file (see `folder = "servers/" + id` in
  // run()/downloadModpack()) - do NOT add idOffset again here, that pointed
  // at a folder that doesn't exist (servers/228 instead of servers/128) and
  // made every call throw ENOENT, silently swallowed by the global
  // uncaughtException handler, so this never actually deleted anything.
  const modsFolder = "servers/" + id + "/mods";
  // A modpack whose mod downloads all failed (CurseForge returns nothing for
  // mods with third-party downloads disabled) never creates this folder, and
  // the server folder itself may have been removed by the time this runs —
  // downloadModpack calls us from a promise chain nobody awaits, so throwing
  // here surfaces as an unhandled rejection rather than being caught.
  // Don't reset if the CurseForge download loop already recorded project-ID
  // skips into this record - see loadClientSideModProjectIds().
  if (!modFilterStats[id]) resetModFilterStats(id);
  const removed = modFilterStats[id].removedClientSide;

  if (!fs.existsSync(modsFolder)) {
    console.log("No mods folder for server " + id + " — nothing to filter.");
    return removed;
  }
  const folder = fs.readdirSync(modsFolder);
  const list = fs.readFileSync("assets/clientsidemods.txt", "utf8").split("\n");
  for (let i = 0; i < folder.length; i++) {
    for (let j = 0; j < list.length; j++) {
      const modName = folder[i].toLowerCase().replace(/[-_]/g, "");
      const matchAgainst = list[j].toLowerCase().replace(/[-_]/g, "").trim();

      if (matchAgainst && modName.includes(matchAgainst)) {
        const modPath = modsFolder + "/" + folder[i];
        //skip directories (e.g. the Sinytra Connector's ".connector" cache
        //folder) - fs.unlinkSync throws EISDIR on those
        if (!fs.statSync(modPath).isFile()) {
          continue;
        }
        console.log("deleting client side mod: " + folder[i]);
        fs.unlinkSync(modPath);
        removed.push(folder[i]);
        //a file can match two entries in the list; without this the second
        //match statSyncs a path that no longer exists and throws
        break;
      }
    }
  }
  return removed;
}

// Some mods only break in the presence of another mod, so they can't live in
// clientsidemods.txt (which is an unconditional strip list). Rules live in
// assets/modconflicts.json as
//   [{ "disable": "radium", "whenPresent": ["modernfix"], "reason": "..." }]
// and the offender is renamed to .jar.disabled rather than deleted, so an
// admin can put it back from the Files tab without reinstalling the modpack.
// Returns the file names it disabled.
function resolveModConflicts(id) {
  //`id` is the full server folder name, same caveat as deleteClientSideMods
  const modsFolder = "servers/" + id + "/mods";
  if (!modFilterStats[id]) resetModFilterStats(id);
  const disabled = modFilterStats[id].disabledByConflict;

  if (!fs.existsSync(modsFolder)) {
    console.log("No mods folder for server " + id + " — no conflicts to check.");
    return disabled;
  }

  let rules;
  try {
    rules = JSON.parse(fs.readFileSync("assets/modconflicts.json", "utf8"));
  } catch (e) {
    console.log("Could not read assets/modconflicts.json: " + e.message);
    return disabled;
  }
  if (!Array.isArray(rules)) {
    console.log("assets/modconflicts.json is not an array — skipping conflict check.");
    return disabled;
  }

  const normalize = (name) => name.toLowerCase().replace(/[-_]/g, "").trim();

  //only live .jar files count, so anything already renamed to .jar.disabled is
  //neither a trigger nor a candidate and re-running this is a no-op
  const jars = fs
    .readdirSync(modsFolder)
    .filter(
      (f) =>
        f.toLowerCase().endsWith(".jar") &&
        fs.statSync(modsFolder + "/" + f).isFile()
    );
  const normalized = jars.map(normalize);

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule || !rule.disable || !Array.isArray(rule.whenPresent)) {
      continue;
    }
    const target = normalize(rule.disable);
    if (!target) {
      continue;
    }

    const targets = jars.filter((f, j) => normalized[j].includes(target));
    if (targets.length === 0) {
      continue;
    }

    //the target jar can't trigger its own rule
    const triggers = [];
    for (let k = 0; k < rule.whenPresent.length; k++) {
      const trigger = normalize(rule.whenPresent[k]);
      if (!trigger) {
        continue;
      }
      jars.forEach((f, j) => {
        if (normalized[j].includes(trigger) && !targets.includes(f)) {
          triggers.push(f);
        }
      });
    }
    if (triggers.length === 0) {
      continue;
    }

    for (let t = 0; t < targets.length; t++) {
      const modPath = modsFolder + "/" + targets[t];
      try {
        fs.renameSync(modPath, modPath + ".disabled");
        disabled.push(targets[t]);
        console.log(
          "disabled " +
            targets[t] +
            " on server " +
            id +
            " — conflicts with " +
            triggers.join(", ") +
            (rule.reason ? " (" + rule.reason + ")" : "")
        );
      } catch (e) {
        console.log(
          "could not disable " + targets[t] + " on server " + id + ": " + e.message
        );
      }
    }
  }

  return disabled;
}



function snapshotForRefresh(options = {}) {
  const result = [];
  // skipServers: ids whose stale transitional state the caller proved idle and
  // will reconcile; they are treated as stopped for this read-only check only.
  const skip = new Set((options.skipServers || []).map(String));
  for (const id of fs.readdirSync('servers')) {
    const state = skip.has(String(id)) ? 'false' : getState(id);
    if (archiveDownloadProgress[id]?.active || downloadProgress[id]?.inFlight?.length) {
      throw new Error(`Server ${id} is downloading; wait for it to finish.`);
    }
    if (state === 'false') continue;
    if (state !== 'true') throw new Error(`Server ${id} is ${state}; wait until it is online or stopped.`);
    readTerminal(id); // Bring player bookkeeping up to date before saving it.
    result.push({ id, state, output: getTerminalTail(id, 1024 * 1024),
      players: players[id] || [], pendingUuids: pendingUuids[id] || {},
      threads: serversOnThreads.find(s => String(s.id) === String(id))?.threads || '' });
  }
  return result;
}

function restoreAfterRefresh(saved, since) {
  const { spawn } = require('child_process');
  const id = saved.id;
  const runtimeToken = trackServerRun(id);
  states[id] = saved.state;
  terminalOutput[id] = saved.output;
  players[id] = saved.players;
  pendingUuids[id] = saved.pendingUuids;
  globalTerminalState[id] = { index: saved.output.length };
  serversOnThreads.push({ id, threads: saved.threads });
  // Separate log following from stdin so output emitted during the restart is
  // replayed, while attach does not duplicate the entire historical log.
  const input = spawn('docker', ['attach', '--sig-proxy=false', saved.containerId]);
  input.stdout.resume();
  input.stderr.on('data', chunk => console.error(`Server ${id} attach: ${chunk}`));
  const logs = spawn('docker', ['logs', '--follow', '--since', since, saved.containerId]);
  const append = chunk => { terminalOutput[id] = (terminalOutput[id] + chunk.toString()).slice(-100 * 1024 * 1024); };
  logs.stdout.on('data', append);
  logs.stderr.on('data', append);
  const write = () => { if (!input.stdin.destroyed) input.stdin.write(terminalInput + '\n'); };
  eventEmitter.on('writeCmd:' + id, write);
  const timer = setInterval(() => {
    if (states[id] === 'stopping' && !input.stdin.destroyed) input.stdin.write('stop\n');
  }, 200);
  input.stdin.on('error', error => console.error(`Server ${id} stdin: ${error.message}`));
  logs.on('error', error => console.error(`Server ${id} logs: ${error.message}`));
  input.on('error', error => console.error(`Server ${id} attach: ${error.message}`));
  input.on('exit', (code, signal) => {
    finishServerRun(id, runtimeToken);
    clearInterval(timer);
    eventEmitter.removeListener('writeCmd:' + id, write);
    logs.kill();
    // A failed CLI connection does not imply Minecraft stopped. Fail closed
    // instead of allowing automatic recovery to kill a still-running server.
    try {
      const info = JSON.parse(require('child_process').execFileSync('docker', ['inspect', saved.containerId], { encoding: 'utf8', timeout: 15000 }))[0];
      states[id] = info.State.Running ? 'disconnected' : 'false';
      lastExitInfo[id] = { code: info.State.ExitCode, signal, at: Date.now() };
    } catch (error) {
      states[id] = 'disconnected';
      console.error(`Server ${id} connection lost: ${error.message}`);
    }
  });
}

module.exports = {
  getLastStartFailure,
  resetWatchdogFailures,
  markDeliberateStop,
  allocatedRamGB,
  snapshotForRefresh,
  hasTrackedServerRun,
  reconcileStaleStopping,
  reconcileStaleRuntime,
  restoreStaleRuntime,
  restoreStaleStopping,
  restoreAfterRefresh,
  run,
  stop,
  kill,
  checkServer,
  // Exposed read-only for routes/agent.js ("Server > Get Loader Build Info") -
  // both are pure functions (no fs writes, no state), just moving the same
  // decision pickLoaderBuild() makes at launch time into something an agent
  // can query ahead of time.
  pickLoaderBuild,
  usesLoaderArgFile,
  readTerminal,
  getTerminalTail,
  writeTerminal,
  stopAsync,
  proxiesToggle,
  getState,
  peekState,
  waitForBootOutcome,
  downloadModpack,
  killAsync,
  getServersOnThreads,
  getPlayerList,
  getModFilterStats,
  resetModFilterStats,
  getDownloadProgress,
  resetDownloadProgress,
  getArchiveDownloadProgress,
  getLastExitInfo,
  serverStorageLimitGB,
  getPendingManualMods,
  resumeManualMods,
  releaseManualModsHold,
  isModpackDownloadSettled,
  isModpackDownloadActive,
  getModpackDownloadRecord,
  getInstallTrace: diagnostics.getInstallTrace,
};
