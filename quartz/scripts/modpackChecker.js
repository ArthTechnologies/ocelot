const fs = require("fs");
const os = require("os");
const { exec, execFileSync } = require("child_process");
const panelDiagnostics = require("./diagnostics.js");
const utils = require("./utils.js");
const readJSON = utils.readJSON;
const writeJSON = utils.writeJSON;
const config = utils.getConfig();

// Boots the most popular modpacks on a throwaway server and records whether
// each one actually reaches an online state, so support can tell "this pack is
// broken upstream" from "this user's server is broken" without doing it by hand.
//
// SLOT_COUNT packs are checked at a time, one reserved server slot each, wiped
// between packs. Nothing here touches customer servers.

const LOG_PATH = "logs/modpackChecks.json";
// The version anything version-less falls back to (the log's `gameVersion`,
// the reserved slot's server.json, …). Also what old Fabric rows in the log
// were checked on, back when the batch run covered Fabric.
const GAME_VERSION = "1.18.2";
// Forge is checked across every version people still run packs on. Up to
// TARGET_CHECKED_PER_VERSION actually-checked packs per version, so this is
// 4x the Forge work of a single-version run — see the note on the weekly
// schedule in run.js.
const FORGE_GAME_VERSIONS = ["1.18.2", "1.12.2", "1.20.1", "1.16.5"];
// Page size for each CurseForge search request while discovering packs.
const TOP_N = 12;
// topForgeModpacks keeps paging CurseForge's ranked search for a version
// until this many packs have actually resolved to something checkable, not
// merely discovered — a flat single page used to leave a version with
// however many of its top TOP_N survived resolveForgePack (no file for this
// version, distribution disabled, a Forge tag that turned out to be a false
// positive, ...), often well under TOP_N.
const TARGET_CHECKED_PER_VERSION = 15;
// Backstop so a version CurseForge just doesn't have many Forge packs for
// can't page forever chasing a target it'll never reach.
const MAX_CANDIDATES_PER_VERSION = 60;

// How many packs are checked at once, one reserved server slot each — ids
// `modpackCheckServerId` .. `+ SLOT_COUNT - 1`. Raising this is a trade against
// per-slot resources: each slot is pinned to CHECK_CPU_CORES core and
// CHECK_RAM_GB of RAM (below), so three slots is roughly the footprint two
// customer-sized servers used to have.
const SLOT_COUNT = 3;
// A checker slot is a throwaway world with nobody on it — it needs enough to
// generate spawn chunks and reach "Done", not to hold players. Kept low so the
// slots running in parallel don't starve the customer servers on the same box.
const CHECK_RAM_GB = 5;
const CHECK_CPU_CORES = 1;

// CurseForge magic numbers: game 432 is Minecraft, class 4471 is Modpacks,
// loader 1 is Forge, and sortField 6 is TotalDownloads (2 would be Popularity,
// which blends recency and relevance rather than ranking on downloads).
const CF_GAME_ID = 432;
const CF_MODPACK_CLASS = 4471;
const CF_LOADER_FORGE = 1;
// Only used to recognize an incidental Fabric tag during Forge discovery
// (see topForgeModpacks) — Fabric is no longer searched or checked on its own.
const CF_LOADER_FABRIC = 4;
const CF_SORT_DOWNLOADS = 6;

// Curated list of packs independently confirmed to be Forge-only (see
// scripts/cf_forge_only generation notes) — CurseForge doesn't always tag a
// pack's newest file with a loader (RLCraft's latest release has shipped
// without one), which both this discovery step and the frontend's version
// picker rely on. Used as a trusted override wherever that tag is missing.
const FORGE_ONLY_PATH = "assets/forgeonlymodpacks.json";

function getForgeOnlyModpacks() {
  try {
    const data = JSON.parse(fs.readFileSync(FORGE_ONLY_PATH, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch (e) {
    return [];
  }
}

function isForgeOnlyModpack(cfId) {
  return getForgeOnlyModpacks().some((pack) => pack.id === cfId);
}

function getClientSideModpackIds() {
  try {
    const content = fs.readFileSync("assets/clientsidemodpacks.txt", "utf8");
    return content
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((id) => parseInt(id))
      .filter((id) => !isNaN(id));
  } catch (e) {
    return [];
  }
}

function isClientSideModpack(cfId) {
  return getClientSideModpackIds().includes(cfId);
}

// A pack has to install a loader, generate a world and reach "Done" — slow
// packs on a cold cache genuinely take this long.
const START_TIMEOUT_MS = 12 * 60 * 1000;
// Big packs are hundreds of mods and several hundred MB.
const DOWNLOAD_TIMEOUT_MS = 6 * 60 * 1000;
// Only retry a failed pack if it failed within this window (transient failures)
const RETRY_WINDOW_MS = 2 * 60 * 1000;
// If it hasn't even left "false" by now, run() never got going.
const LAUNCH_GRACE_MS = 90 * 1000;
const POLL_MS = 2000;
// mc.kill()'s teardown (docker stop, then a docker kill scheduled 2.5s later)
// doesn't confirm the container is actually gone before returning - under
// load the daemon can take longer than that to release the port, which is
// what produced "address already in use" / exit 125 on the next attempt's
// docker run. waitForPortFree polls instead of guessing a fixed delay.
const PORT_FREE_POLL_MS = 500;
const PORT_FREE_TIMEOUT_MS = 20000;
// downloadModpack() fires every mod's download unbounded by default, which for
// a few-hundred-mod pack means that many simultaneous CurseForge API calls on
// one shared key — the checker runs SLOT_COUNT packs at once on top of that, so
// without a cap the burst is large enough to get rate-limited/dropped mid-pack,
// leaving a pack looking broken when it isn't. Customer-triggered installs
// don't pass this and stay unbounded.
const MOD_DOWNLOAD_CONCURRENCY = Number(config.modpackCheckDownloadConcurrency) || 8;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Confirms a slot's port has actually been released by Docker rather than
// guessing a fixed settle time - see the PORT_FREE_* comment above. Port
// numbering (10000 + id) mirrors mc.js's own convention. Gives up after
// PORT_FREE_TIMEOUT_MS and proceeds anyway rather than hanging a slot
// forever on a docker ps that behaves unexpectedly.
function waitForPortFree(id, timeoutMs = PORT_FREE_TIMEOUT_MS) {
  const port = 10000 + parseInt(id);
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    function check() {
      exec(
        `docker ps --filter "publish=${port}" --format "{{.ID}}"`,
        (error, stdout) => {
          const stillBound = !error && stdout.trim().length > 0;
          if (!stillBound) return resolve();
          if (Date.now() >= deadline) {
            log(`Port ${port} (slot ${id}) still bound after ${timeoutMs}ms - proceeding anyway.`);
            return resolve();
          }
          setTimeout(check, PORT_FREE_POLL_MS);
        }
      );
    }
    check();
  });
}

let running = false;

// Live state for the `modpackCheckerProgress` console command. A single run can
// take an hour, so "is it stuck or just slow?" needs an answer.
function emptyProgress() {
  return {
    running: false,
    phase: "idle",
    startedAt: null,
    index: 0,
    total: 0,
    currentPacks: [], // Slot-indexed, up to SLOT_COUNT concurrent packs
    // Every pack discovery decided to check this run, in discovery order, each
    // carrying its own status ("pending" | "checking" | "passed" | "failed" |
    // "skipped") — lets the admin dashboard show the full worklist mid-run
    // instead of just the coarse index/total count. Built once discovery
    // finishes (checkModpacks) or immediately for a single recheck
    // (checkOneModpack), then updated in place as each pack settles.
    plannedPacks: [],
    passed: 0,
    failed: 0,
    skipped: 0,
  };
}

let progress = emptyProgress();

function resetProgress() {
  progress = emptyProgress();
}

function getProgress() {
  return { ...progress };
}

// Phase of the check running on `slotId`. With the slots draining a shared
// queue they genuinely diverge (one downloading while another boots), so the
// phase lives on the slot's currentPacks entry; the legacy global
// progress.phase is still mirrored (last writer wins) for the console command
// and any old readers.
function setSlotPhase(slotId, phase) {
  progress.phase = phase;
  if (liveAttempt && liveAttempt.id === String(slotId)) liveAttempt.phase = phase;
  const idx = checkServerIds().indexOf(slotId);
  const current = idx !== -1 ? progress.currentPacks[idx] : null;
  if (current) current.phase = phase;
}

// mc.js is required lazily: it starts timers and reads state on load, and this
// module is pulled in by run.js before that is wanted.
function mc() {
  return require("./mc.js");
}

function log(message) {
  console.log("[ModpackCheck] " + message);
}

// The reserved slots. Kept clear of [idOffset, idOffset + maxServers), which is
// the range /server/reserve hands out to customers.
function checkServerId() {
  const configured = parseInt(config.modpackCheckServerId);
  return Number.isFinite(configured) ? configured : 50000;
}

function checkServerIds() {
  const primary = checkServerId();
  return Array.from({ length: SLOT_COUNT }, (_, i) => primary + i);
}

function slotIsSafe(id) {
  const idOffset = parseInt(config.idOffset);
  const maxServers = parseInt(config.maxServers);
  if (Number.isFinite(idOffset) && Number.isFinite(maxServers)) {
    if (id >= idOffset && id < idOffset + maxServers) return false;
  }
  // port = 10000 + id, and the panel also binds port + 66.
  return id > 0 && 10000 + id + 66 < 65536;
}

// run() copies the loader jar out of assets/jars. Without it the server can't
// start for reasons that have nothing to do with the pack, so those are
// reported as skipped rather than failed.
function jarAvailable(software, version) {
  try {
    return fs
      .readdirSync("assets/jars/")
      .some((jar) => jar.startsWith(`${software}-${version}-`) && jar.endsWith(".jar"));
  } catch (e) {
    return false;
  }
}

function readLog() {
  if (!fs.existsSync(LOG_PATH)) return { lastRun: null, gameVersion: GAME_VERSION, results: [] };
  const data = readJSON(LOG_PATH);
  if (!data || !Array.isArray(data.results)) {
    return { lastRun: null, gameVersion: GAME_VERSION, results: [] };
  }
  return data;
}

function writeLog(data) {
  if (!fs.existsSync("logs")) fs.mkdirSync("logs");
  writeJSON(LOG_PATH, data);
}

async function fetchJson(url, headers = {}) {
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return response.json();
}

// ---------------------------------------------------------------- discovery

// Resolves one CurseForge mod entry {id, name, slug} to a checkable pack for a
// given game version, or an `unavailable` placeholder. Split out of
// topForgeModpacks so a single-pack recheck (checkOneModpack) can reuse the
// exact same file/download-url resolution instead of re-searching CurseForge.
async function resolveForgePack(mod, gameVersion) {
  const apiKey = config.curseforgeKey;
  try {
    let filesResponse = await fetchJson(
      `https://api.curseforge.com/v1/mods/${mod.id}/files` +
        `?gameVersion=${gameVersion}&modLoaderType=${CF_LOADER_FORGE}&pageSize=10`,
      { "x-api-key": apiKey }
    );

    let files = filesResponse.data || [];
    // The loader filter above depends on the file being tagged with a
    // loader, which isn't guaranteed (see FORGE_ONLY_PATH comment above) —
    // for packs we've confirmed are Forge-only, fall back to the newest
    // files for the version instead of reporting the pack unavailable.
    if (!files.length && isForgeOnlyModpack(mod.id)) {
      filesResponse = await fetchJson(
        `https://api.curseforge.com/v1/mods/${mod.id}/files?gameVersion=${gameVersion}&pageSize=10`,
        { "x-api-key": apiKey }
      );
      files = filesResponse.data || [];
    }
    const file = files[0];
    if (!file) {
      return unavailable("cf", mod.id, mod.name, mod.slug, "forge", gameVersion,
        `No ${gameVersion} Forge file published.`);
    }

    // Customers never install a client file when a server pack exists: the
    // version picker (ModpackVersion.svelte) silently swaps the install over
    // to the paired server pack, and sorts versions with a server pack above
    // newer ones without. Server packs bundle every jar directly — including
    // mods whose authors disabled third-party API downloads — so checking
    // the client pack would test an artifact with failure modes customers
    // never see (DawnCraft's client manifest has 17 such mods; its server
    // pack ships them all). Files are newest-first, so this walks back to
    // the newest file whose server pack resolves — even when the very
    // latest file has none — and any failure resolving one falls through to
    // the next candidate, then to the newest client pack, rather than
    // skipping the check.
    //
    // CurseForge exposes two separate fields for this: `serverPackFileId`
    // (the dedicated server-pack pointer) and the older `alternateFileId`,
    // which a file can carry even when a distinct, more complete server
    // pack also exists via `serverPackFileId`. Prefer `serverPackFileId`
    // when present; fall back to `alternateFileId` only when it's absent.
    for (const candidate of files.filter((f) => f.serverPackFileId || f.alternateFileId)) {
      const serverPackId = candidate.serverPackFileId || candidate.alternateFileId;
      try {
        const alt = await fetchJson(
          `https://api.curseforge.com/v1/mods/${mod.id}/files/${serverPackId}`,
          { "x-api-key": apiKey }
        );
        const serverFile = alt.data;
        let serverUrl = serverFile && serverFile.downloadUrl;
        if (serverFile && !serverUrl) {
          const direct = await fetchJson(
            `https://api.curseforge.com/v1/mods/${mod.id}/files/${serverFile.id}/download-url`,
            { "x-api-key": apiKey }
          );
          serverUrl = direct.data;
        }
        if (serverUrl) {
          return {
            platform: "cf",
            projectId: mod.id,
            name: mod.name,
            slug: mod.slug,
            loader: "forge",
            software: "forge",
            gameVersion,
            versionId: serverFile.id,
            versionName: serverFile.displayName,
            downloadUrl: serverUrl,
            serverPack: true,
          };
        }
      } catch (err) {
        log(`${mod.name}: server pack lookup failed for file ${candidate.id} (${err.message}).`);
      }
    }

    // Authors can forbid third-party downloads, which blanks downloadUrl.
    let downloadUrl = file.downloadUrl;
    if (!downloadUrl) {
      const direct = await fetchJson(
        `https://api.curseforge.com/v1/mods/${mod.id}/files/${file.id}/download-url`,
        { "x-api-key": apiKey }
      );
      downloadUrl = direct.data;
    }
    if (!downloadUrl) {
      return unavailable("cf", mod.id, mod.name, mod.slug, "forge", gameVersion,
        "Author disabled third-party downloads.");
    }

    return {
      platform: "cf",
      projectId: mod.id,
      name: mod.name,
      slug: mod.slug,
      loader: "forge",
      software: "forge",
      gameVersion,
      versionId: file.id,
      versionName: file.displayName,
      downloadUrl,
    };
  } catch (err) {
    return unavailable("cf", mod.id, mod.name, mod.slug, "forge", gameVersion,
      `Lookup failed: ${err.message}`);
  }
}

// Top Forge packs by total downloads for one game version, newest usable file
// each. Called once per entry in FORGE_GAME_VERSIONS — the ranking is per
// version, so each list is the top packs people actually run on that
// version. Pages through CurseForge's ranked search, resolving candidates as
// it goes, until TARGET_CHECKED_PER_VERSION of them are actually checkable
// (or MAX_CANDIDATES_PER_VERSION have been looked at) — a single fixed-size
// page would leave a version with only however many of its candidates
// happened to survive resolveForgePack, often well under the target.
async function topForgeModpacks(gameVersion, targetCount = TARGET_CHECKED_PER_VERSION) {
  const apiKey = config.curseforgeKey;
  if (!apiKey) {
    log("No curseforgeKey configured — skipping the Forge half.");
    return [];
  }

  const packs = [];
  let checkedCount = 0;
  let index = 0;

  while (checkedCount < targetCount && index < MAX_CANDIDATES_PER_VERSION) {
    const search = await fetchJson(
      `https://api.curseforge.com/v1/mods/search?gameId=${CF_GAME_ID}` +
        `&classId=${CF_MODPACK_CLASS}` +
        `&gameVersion=${gameVersion}` +
        `&modLoaderType=${CF_LOADER_FORGE}` +
        `&sortField=${CF_SORT_DOWNLOADS}&sortOrder=desc&index=${index}&pageSize=${TOP_N}`,
      { "x-api-key": apiKey }
    );

    const hits = search.data || [];
    // CurseForge has nothing further to page through for this version.
    if (!hits.length) break;
    index += hits.length;

    // CurseForge's modLoaderType filter is loose — see the identical note on
    // filterByLoader in routes/curseforge.js — so a "Forge" search can still
    // surface a pack that's actually Fabric because one old file happened to
    // carry a Forge tag. Left in (as "unavailable") rather than dropped
    // silently, so the log still shows why a popular hit didn't count toward
    // the target - but it doesn't count toward checkedCount, so the loop
    // keeps paging for a real replacement instead of coming up short.
    const genuineForgeHits = hits.filter((mod) => {
      // Skip client-side only modpacks
      if (isClientSideModpack(mod.id)) return false;

      const indexes = mod.latestFilesIndexes;
      if (!Array.isArray(indexes)) return true;
      const hasFabric = indexes.some((f) => f.modLoader === CF_LOADER_FABRIC);
      const hasForge = indexes.some((f) => f.modLoader === CF_LOADER_FORGE);
      return !(hasFabric && !hasForge);
    });

    for (const mod of genuineForgeHits) {
      const resolved = await resolveForgePack(mod, gameVersion);
      packs.push(resolved);
      if (!resolved.unavailable) checkedCount++;
      if (checkedCount >= targetCount) break;
    }
  }

  return packs;
}

// Resolves one Modrinth project hit {project_id, title, slug} to a checkable
// pack for a given game version, or an `unavailable` placeholder. Fabric is no
// longer part of the batch run, but checkOneModpack still needs this to
// recheck the "mr" rows already sitting in the log.
async function resolveFabricPack(hit, gameVersion) {
  const base = (config.labrinthUrl || "https://api.modrinth.com/v2/").replace(/\/?$/, "/");
  try {
    const versions = await fetchJson(
      `${base}project/${hit.project_id}/version` +
        `?game_versions=${encodeURIComponent(`["${gameVersion}"]`)}` +
        `&loaders=${encodeURIComponent('["fabric"]')}`
    );

    const version = (versions || [])[0];
    const file = version && (version.files.find((f) => f.primary) || version.files[0]);
    if (!file) {
      return unavailable("mr", hit.project_id, hit.title, hit.slug, "fabric", gameVersion,
        `No ${gameVersion} Fabric file published.`);
    }

    return {
      platform: "mr",
      projectId: hit.project_id,
      name: hit.title,
      slug: hit.slug,
      loader: "fabric",
      software: "fabric",
      gameVersion,
      versionId: version.id,
      versionName: version.version_number,
      downloadUrl: file.url,
    };
  } catch (err) {
    return unavailable("mr", hit.project_id, hit.title, hit.slug, "fabric", gameVersion,
      `Lookup failed: ${err.message}`);
  }
}

function unavailable(platform, projectId, name, slug, loader, gameVersion, reason) {
  return {
    platform,
    projectId,
    name,
    slug,
    loader,
    software: loader,
    gameVersion,
    unavailable: reason,
  };
}

// ------------------------------------------------------------ test harness

function removeFolder(folder) {
  return new Promise((resolve) => {
    if (!fs.existsSync(folder)) return resolve();
    // Files written inside the container are owned by another uid, so rm -rf
    // is more reliable here than fs.rmSync.
    exec(`rm -rf "${folder}"`, () => resolve());
  });
}

// A clean slot with just enough server.json for run() to read.
// Individual rechecks get more headroom (and no CPU limit) than a batch
// slot - also referenced by waitForOnline to explain an OOM-style silent
// death in terms of the RAM this specific attempt actually had.
function slotRamGB(isSingleRecheck) {
  return isSingleRecheck ? 10 : CHECK_RAM_GB;
}

async function prepareSlot(id, pack, isSingleRecheck = false) {
  const folder = `servers/${id}`;
  await removeFolder(folder);
  fs.mkdirSync(folder, { recursive: true });

  const serverJson = {
    id: String(id),
    name: `Modpack check — ${pack.name}`,
    software: pack.software,
    version: pack.gameVersion || GAME_VERSION,
    specialDatapacks: [],
    specialPlugins: [],
    allowedAccounts: "",
    // Keeps the subscription sweeper from treating this as an unpaid server
    // and binning it mid-check.
    adminServer: true,
    modpackCheck: true,
  };

  serverJson.ramOverrideGB = slotRamGB(isSingleRecheck);
  if (!isSingleRecheck) {
    // A slot gets a single core rather than the default four — with several
    // checks in flight at once, handing each one four would oversubscribe the
    // box against the customer servers sharing it. Slower boots, so this
    // trades against START_TIMEOUT_MS. Individual rechecks skip this and use
    // the default four cores.
    serverJson.cpuCoresOverride = CHECK_CPU_CORES;
  }

  writeJSON(`${folder}/server.json`, serverJson);
}

function modpackIndexPath(id, platform) {
  return platform === "mr"
    ? `servers/${id}/modrinth.index.json`
    : `servers/${id}/curseforge.index.json`;
}

// downloadModpack() is fire-and-forget, and run() would otherwise spawn the
// server while mods were still downloading — for Fabric there's no installer
// step to hide that, so a half-installed pack could reach "Done" and be
// recorded as a pass. Both download paths rewrite their index file with
// projectID/currentVersionDateAdded only after every mod download has settled,
// so that rewrite is the completion signal to wait on.
//
// Server packs are the exception: they carry no manifest, so downloadModpack
// never writes an index file for them — the settled flag on the download
// record (guarded in mc.js against a stale install finishing late into this
// shared slot) is the equivalent "everything is on disk" signal.
function waitForModpackInstall(id, pack) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const indexPath = modpackIndexPath(id, pack.platform);

    const timer = setInterval(() => {
      if (pack.serverPack) {
        if (mc().isModpackDownloadSettled(id)) {
          clearInterval(timer);
          return resolve({ ok: true, index: null });
        }
      } else if (fs.existsSync(indexPath)) {
        const index = readJSON(indexPath); // {} while mid-write
        // downloadModpack has no cancellation, so a download abandoned when an
        // earlier pack timed out keeps writing into this shared slot. Requiring
        // the index to name *this* pack stops a stale write being mistaken for
        // this pack finishing.
        if (
          index &&
          index.currentVersionDateAdded &&
          String(index.projectID) === String(pack.projectId)
        ) {
          clearInterval(timer);
          return resolve({ ok: true, index });
        }
      }

      if (Date.now() - startedAt > DOWNLOAD_TIMEOUT_MS) {
        clearInterval(timer);
        resolve({
          ok: false,
          reason: `Modpack didn't finish downloading within ${Math.round(
            DOWNLOAD_TIMEOUT_MS / 60000
          )} minutes.`,
        });
      }
    }, POLL_MS);
  });
}

// How many mods actually landed versus how many the manifest asked for.
// CurseForge serves nothing for mods whose authors disabled third-party
// downloads (downloadModpack logs "error parsing json for <projectID>" and
// moves on), so a pack can install "successfully" with half its mods missing
// and then boot fine — which would be a meaningless pass.
function modInstallStats(id, pack, index) {
  let manifest = 0;
  if (index && Array.isArray(index.files)) {
    manifest =
      pack.platform === "mr"
        ? index.files.filter((f) => f.path && f.path.includes("mods/")).length
        : index.files.length;
  }

  let installed = 0;
  try {
    installed = fs
      .readdirSync(`servers/${id}/mods`)
      .filter((f) => f.endsWith(".jar")).length;
  } catch (e) {
    installed = 0; // no mods folder at all
  }

  // downloadModpack strips client-side mods and renames conflicting ones to
  // .jar.disabled before we get here, so both are gone from the .jar count.
  // They downloaded fine — the panel removed them on purpose — so they come out
  // of the denominator too. Leaving them in made every modded pack look like a
  // partial install, which is exactly the signal `expected` exists to give.
  const filtered = mc().getModFilterStats(id);
  const removedClientSide = filtered.removedClientSide.length;
  const disabledByConflict = filtered.disabledByConflict.length;
  const expected = Math.max(0, manifest - removedClientSide - disabledByConflict);

  // Why installed < expected: per-mod reasons (rate limited, author blocked
  // the download, a bad file, ...) captured live during the download phase —
  // see fetchCurseForgeDownloadUrl in mc.js. Snapshotting them here means a
  // refresh after the run still shows why, not just the bare counts.
  const failedMods = mc().getDownloadProgress(id).failedMods;

  return { expected, installed, manifest, removedClientSide, disabledByConflict, failedMods };
}

// A process killed by SIGKILL (or the shell/docker convention of exit code
// 137, i.e. 128+9) never gets a chance to log anything - no exception, no
// crash report, no "Stopping server" line - which otherwise looks exactly
// like an ordinary silent death. That signature is the OS/cgroup OOM killer,
// not a broken pack: distinguishing it matters because a check slot is
// deliberately given far less RAM than a real customer server (see
// CHECK_RAM_GB), so a pack that's merely heavier than that budget shouldn't
// be reported the same way as one that's actually broken.
function looksLikeOOMKill(exitInfo) {
  return !!exitInfo && (exitInfo.signal === "SIGKILL" || exitInfo.code === 137);
}

// Poll until the server is online, gives up, or dies. isSingleRecheck only
// affects the wording of an OOM-looking death, to name the RAM this specific
// attempt actually had (a recheck gets more than a batch slot - see slotRamGB).
function waitForOnline(id, isSingleRecheck = false) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let sawLive = false;
    let spawnAreaExtensionApplied = false;
    let effectiveTimeout = START_TIMEOUT_MS;

    const timer = setInterval(() => {
      const state = mc().getState(id);
      const elapsed = Date.now() - startedAt;

      if (state === "true") {
        clearInterval(timer);
        return resolve({ status: "passed", reason: "Reached an online state." });
      }

      if (state === "installing" || state === "starting") sawLive = true;

      // "false" only means failure once it has actually been running — the very
      // first poll can land before run() has set a state.
      if (state === "false" && sawLive) {
        clearInterval(timer);
        const exitInfo = mc().getLastExitInfo(id);
        if (looksLikeOOMKill(exitInfo)) {
          return resolve({
            status: "skipped",
            reason:
              `Killed (${exitInfo.signal || "exit code " + exitInfo.code}) during startup - likely ran out ` +
              `of memory in the ${slotRamGB(isSingleRecheck)}GB this check allocates, not necessarily a ` +
              `problem with the pack itself.`,
          });
        }
        return resolve({ status: "failed", reason: "Server stopped before coming online." });
      }

      if (!sawLive && elapsed > LAUNCH_GRACE_MS) {
        clearInterval(timer);
        return resolve({ status: "failed", reason: "Server never started." });
      }

      // Extend timeout by 2 minutes if we see "Preparing spawn area" in terminal
      if (!spawnAreaExtensionApplied) {
        try {
          const terminal = mc().getTerminalTail(id, 8000);
          if (terminal && terminal.includes("Preparing spawn area")) {
            spawnAreaExtensionApplied = true;
            effectiveTimeout = START_TIMEOUT_MS + 2 * 60 * 1000;
          }
        } catch (e) {
          // Ignore errors reading terminal
        }
      }

      if (elapsed > effectiveTimeout) {
        clearInterval(timer);
        return resolve({
          status: "failed",
          reason: `Didn't come online within ${Math.round(effectiveTimeout / 60000)} minutes.`,
        });
      }
    }, POLL_MS);
  });
}

// ---------------------------------------------------------------------------
// Rich single-recheck diagnostics
// ---------------------------------------------------------------------------
//
// Only an on-demand single-pack recheck gathers any of this - the weekly sweep
// stays lean. The goal is that a failed recheck explains itself. It didn't use
// to: for weeks every server-pack install threw "exec is not defined" at its
// unzip step, run.js's process-wide handler swallowed it, and all a check ever
// reported was "didn't finish downloading within 6 minutes".
//
//   timeline       - a sample of the slot every 5s: archive bytes, temp/ and
//                    mods/ contents, install settled?, last install step, load
//   installTrace   - mc.js's step-by-step record of this install (curl
//                    attempts with response headers, every exec with exit
//                    code/output, extraction counts, where it settled or threw)
//   slotSnapshot   - taken just before cleanup wipes the slot: file tree,
//                    archive integrity (central directory), processes still
//                    touching the slot, disk/inodes, memory, install record
//   processErrors  - unhandled rejections / uncaught exceptions anywhere in the
//                    panel during this attempt (the class of bug above)
//   panelLog       - the panel's own console lines mentioning this slot
//   summary        - a short read of all of the above, with a plain hint

const TIMELINE_SAMPLE_MS = 5000;
const MAX_TIMELINE_SAMPLES = 240; // 20 minutes
const MAX_STORED_TIMELINE_SAMPLES = 120;

// The single recheck in flight, if any - read mid-run by getLiveDiagnostics().
let liveAttempt = null;

function safe(fn) {
  try {
    return fn();
  } catch (e) {
    return null;
  }
}

function fileSize(p) {
  return safe(() => fs.statSync(p).size);
}

function entryCount(dir) {
  return safe(() => fs.readdirSync(dir).length);
}

function jarCount(dir) {
  return safe(() => fs.readdirSync(dir).filter((f) => f.endsWith(".jar")).length);
}

function runQuiet(file, args, timeoutMs = 15000) {
  try {
    const output = execFileSync(file, args, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024, encoding: "utf8" });
    return { ok: true, output: panelDiagnostics.tail(output, 6000) };
  } catch (e) {
    return {
      ok: false,
      error: panelDiagnostics.tail(e.message, 1000),
      output: panelDiagnostics.tail(e.stdout ? String(e.stdout) : null, 3000),
      stderr: panelDiagnostics.tail(e.stderr ? String(e.stderr) : null, 2000),
    };
  }
}

function sampleSlot(id, attemptStartedAt) {
  const folder = `servers/${id}`;
  const archive = safe(() => mc().getArchiveDownloadProgress(id));
  const dl = safe(() => mc().getDownloadProgress(id));
  const trace = safe(() => mc().getInstallTrace(id));
  const lastEvent = trace && trace.events.length ? trace.events[trace.events.length - 1] : null;
  return {
    t: Date.now() - attemptStartedAt,
    phase: liveAttempt ? liveAttempt.phase : null,
    serverState: safe(() => mc().getState(id)),
    archive: archive ? { active: archive.active, bytes: archive.bytesDownloaded, totalBytes: archive.totalBytes } : null,
    archiveFileSize: fileSize(`${folder}/modpack.zip`) ?? fileSize(`${folder}/modpack.mrpack`),
    tempEntries: entryCount(`${folder}/temp`),
    modsJars: jarCount(`${folder}/mods`),
    perModDownloads: dl ? { total: dl.total, completed: dl.completed, failed: dl.failed, inFlight: dl.inFlight.length } : null,
    installSettled: safe(() => mc().isModpackDownloadSettled(id)),
    lastInstallStep: lastEvent ? lastEvent.step : null,
    msSinceLastInstallStep: lastEvent ? Date.now() - lastEvent.at : null,
    load1m: Math.round(os.loadavg()[0] * 100) / 100,
    freeMemMB: Math.round(os.freemem() / 1048576),
  };
}

function startLiveAttempt(id, pack, attemptStartedAt) {
  const attempt = {
    id: String(id),
    pack: { platform: pack.platform, projectId: pack.projectId, name: pack.name, gameVersion: pack.gameVersion },
    startedAt: attemptStartedAt,
    phase: "preparing",
    timeline: [],
  };
  liveAttempt = attempt;
  const take = () => {
    if (attempt.timeline.length < MAX_TIMELINE_SAMPLES) attempt.timeline.push(sampleSlot(id, attemptStartedAt));
  };
  take();
  attempt.timer = setInterval(take, TIMELINE_SAMPLE_MS);
  return attempt;
}

// Keeps the stored copy bounded while always keeping the first and last
// samples - the start and the moment the check gave up are what matter most.
function downsample(samples, max) {
  if (samples.length <= max) return samples;
  const step = (samples.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => samples[Math.round(i * step)]);
}

function listTreeBounded(root, maxDepth = 3, maxEntries = 300) {
  const entries = [];
  let truncated = false;
  (function walk(dir, depth) {
    if (depth > maxDepth || truncated) return;
    let children;
    try {
      children = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const child of children) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      const full = `${dir}/${child.name}`;
      const rel = full.slice(root.length + 1);
      if (child.isDirectory()) {
        entries.push({ path: rel + "/", type: "dir", entries: entryCount(full) });
        // Huge and never where an install problem shows up.
        if (!["libraries", "world", "versions", "config"].includes(child.name)) walk(full, depth + 1);
      } else {
        const st = safe(() => fs.statSync(full));
        entries.push({ path: rel, type: "file", size: st ? st.size : null, modifiedAt: st ? st.mtime : null });
      }
    }
  })(root, 1);
  return { root, truncated, entries };
}

function takeSlotSnapshot(id) {
  const folder = `servers/${id}`;
  const archivePath = [`${folder}/modpack.zip`, `${folder}/modpack.mrpack`].find((p) => fs.existsSync(p)) || null;
  const ps = runQuiet("ps", ["-eo", "pid,ppid,etimes,stat,pcpu,rss,args"]);
  if (ps.ok) {
    const lines = ps.output.split("\n");
    ps.output = [lines[0], ...lines.slice(1).filter((l) => l.includes(folder))].join("\n");
  }
  const unzipVersion = runQuiet("unzip", ["-v"], 5000);
  return {
    takenAt: Date.now(),
    installRecord: safe(() => mc().getModpackDownloadRecord(id)),
    serverState: safe(() => mc().getState(id)),
    fileTree: listTreeBounded(folder),
    archive: archivePath
      ? {
          path: archivePath,
          size: fileSize(archivePath),
          // Reads only the central directory, so a truncated or corrupt
          // archive fails here in milliseconds without extracting anything.
          centralDirectory: runQuiet("unzip", ["-Z", "-t", archivePath], 20000),
        }
      : null,
    unzipBinary: { ok: unzipVersion.ok, firstLine: unzipVersion.output ? unzipVersion.output.split("\n")[0] : unzipVersion.error },
    processesTouchingSlot: ps,
    disk: runQuiet("df", ["-Pk", "servers"], 5000),
    inodes: runQuiet("df", ["-Pi", "servers"], 5000),
    system: {
      loadavg: os.loadavg().map((n) => Math.round(n * 100) / 100),
      freeMemMB: Math.round(os.freemem() / 1048576),
      totalMemMB: Math.round(os.totalmem() / 1048576),
      cpus: os.cpus().length,
      uptimeSec: Math.round(os.uptime()),
      panelRssMB: Math.round(process.memoryUsage().rss / 1048576),
      nodeVersion: process.version,
    },
  };
}

function summarize({ outcome, installTrace, processErrors, slotSnapshot, timeline }) {
  const events = installTrace ? installTrace.events : [];
  const last = events.length ? events[events.length - 1] : null;
  // tracedExec records a callback throw and then (via failInstall) the install
  // failing because of it - count that once.
  const installThrew = events.filter((e) => e.step === "install.threw");
  const threw = installThrew.length ? installThrew : events.filter((e) => e.step.endsWith(".callbackThrew"));
  const archiveEnds = events.filter((e) => e.step === "archive.attempt.end");
  const lastArchive = archiveEnds.length ? archiveEnds[archiveEnds.length - 1] : null;
  const timedSteps = events.filter((e) => e.step.endsWith(".end") && typeof e.durationMs === "number");
  const slowest = timedSteps.sort((a, b) => b.durationMs - a.durationMs)[0] || null;
  const settled = slotSnapshot && slotSnapshot.installRecord ? slotSnapshot.installRecord.done : null;
  const quietForMs = last ? slotSnapshot.takenAt - last.at : null;
  const lastSample = timeline.length ? timeline[timeline.length - 1] : null;

  let hint;
  if (threw.length) {
    hint = `The install pipeline threw during ${threw[0].during || threw[0].step}: ${threw[0].message}`;
  } else if (processErrors.length) {
    hint = `The panel logged ${processErrors.length} unhandled error(s) during this attempt - first: ${processErrors[0].message}`;
  } else if (lastArchive && lastArchive.sizeMatchesContentLength === false) {
    hint = `The archive download was incomplete: ${lastArchive.fileSize} of ${lastArchive.contentLength} bytes (curl ${lastArchive.curlOk ? "exited cleanly" : "failed: " + lastArchive.errorMessage}).`;
  } else if (settled === false && last) {
    hint = last.step.endsWith(".start")
      ? `The install is stuck inside ${last.step.replace(/\.start$/, "")} - no result after ${quietForMs}ms.`
      : `The install stopped making progress after "${last.step}" - nothing further for ${quietForMs}ms and it never settled.`;
  } else if (settled && lastSample && lastSample.modsJars === 0) {
    hint = "The install settled, but mods/ is empty - extraction or copying didn't produce any jars.";
  } else if (outcome.status === "passed") {
    hint = "Passed.";
  } else {
    hint = `Install ${settled ? "settled" : "state unknown"}; the failure came later: ${outcome.reason}`;
  }

  return {
    hint,
    installSettled: settled,
    lastInstallStep: last ? last.step : null,
    msSinceLastInstallStep: quietForMs,
    exceptions: threw.map((e) => ({ during: e.during || e.step, message: e.message })),
    processErrorCount: processErrors.length,
    archive: lastArchive
      ? {
          attempts: archiveEnds.length,
          fileSize: lastArchive.fileSize,
          contentLength: lastArchive.contentLength,
          complete: lastArchive.sizeMatchesContentLength,
          avgBytesPerSec: lastArchive.avgBytesPerSec,
          durationMs: lastArchive.durationMs,
          httpStatuses: (lastArchive.responseHops || []).map((h) => h.status),
        }
      : null,
    slowestStep: slowest ? { step: slowest.step.replace(/\.end$/, ""), durationMs: slowest.durationMs } : null,
    archiveIntegrity:
      slotSnapshot && slotSnapshot.archive
        ? slotSnapshot.archive.centralDirectory.ok
          ? slotSnapshot.archive.centralDirectory.output.trim().split("\n").pop()
          : `unreadable: ${slotSnapshot.archive.centralDirectory.error}`
        : null,
  };
}

// What a single recheck in flight looks like right now - backs
// GET /agent/modpack/checkOne/progress.
function getLiveDiagnostics() {
  const attempt = liveAttempt;
  if (!attempt) return null;
  const trace = safe(() => mc().getInstallTrace(attempt.id));
  return {
    slotId: attempt.id,
    pack: attempt.pack,
    phase: attempt.phase,
    elapsedMs: Date.now() - attempt.startedAt,
    latestSample: sampleSlot(attempt.id, attempt.startedAt),
    timeline: attempt.timeline.slice(-30),
    installTrace: trace ? { ...trace, events: trace.events.slice(-60) } : null,
    processErrors: panelDiagnostics.getProcessErrorsSince(attempt.startedAt),
  };
}

// One install-and-boot attempt. Always leaves the slot killed and empty, so
// the next attempt (or pack) starts from nothing.
async function runAttempt(pack, id, isSingleRecheck = false) {
  const attemptStartedAt = Date.now();
  let outcome;
  // Recorded even on success: "passed with 142/187 mods" is the difference
  // between a healthy pack and one that only booted because half of it is
  // missing.
  let mods = {
    expected: 0,
    installed: 0,
    manifest: 0,
    removedClientSide: 0,
    disabledByConflict: 0,
  };
  // Phase boundaries, only used to build `diagnostics.timings` below.
  const phaseAt = { prepareStartedAt: attemptStartedAt };
  const live = isSingleRecheck ? startLiveAttempt(id, pack, attemptStartedAt) : null;

  try {
    await prepareSlot(id, pack, isSingleRecheck);
    phaseAt.downloadStartedAt = Date.now();
    // The filters/download tracker set these on every install, but a retry
    // reusing the slot must never be able to read the previous attempt's
    // numbers.
    mc().resetModFilterStats(id);
    mc().resetDownloadProgress(id);

    // Install first, boot second — see waitForModpackInstall for why these
    // can't be left to overlap the way run() would do it.
    setSlotPhase(id, "downloading");
    mc().downloadModpack(id, pack.downloadUrl, pack.projectId, pack.versionId, MOD_DOWNLOAD_CONCURRENCY);
    const installed = await waitForModpackInstall(id, pack);
    phaseAt.downloadSettledAt = Date.now();

    if (!installed.ok) {
      outcome = { status: "failed", reason: installed.reason };
    } else {
      mods = modInstallStats(id, pack, installed.index);
      // A server pack has no manifest to count against, so expected/manifest
      // stay 0 — the flag tells readers of the log that 0 expected is "not
      // applicable", not "nothing was asked for".
      if (pack.serverPack) mods.serverPack = true;

      // Booting a pack with none of its mods proves nothing, and burns the
      // full start timeout doing it. For manifest-based packs (Modrinth/CF client
      // packs), empty means the download failed. For server packs, try booting
      // anyway — the jars are bundled, so 0 detected might just mean the
      // extraction didn't populate the mods folder for some reason.
      if (mods.expected > 0 && mods.installed === 0) {
        outcome = {
          status: "failed",
          reason: `None of the ${mods.expected} mods downloaded — the pack couldn't be installed.`,
        };
      } else {
        setSlotPhase(id, "booting");
        phaseAt.bootStartedAt = Date.now();
        // modpackURL is deliberately undefined: the pack is already on disk and
        // passing it would make run() download it a second time.
        mc().run(id, pack.software, pack.gameVersion || GAME_VERSION, [], [], undefined, true, undefined);
        outcome = await waitForOnline(id, isSingleRecheck);
        phaseAt.bootSettledAt = Date.now();

        // Recount mods after successful boot — manifest mods may have arrived
        // during startup, and server packs might populate the folder during boot.
        if (outcome.status === "passed") {
          let finalInstalled = 0;
          try {
            finalInstalled = fs
              .readdirSync(`servers/${id}/mods`)
              .filter((f) => f.endsWith(".jar")).length;
          } catch (e) {
            finalInstalled = 0;
          }
          mods.installed = finalInstalled;
        }

        // A server pack has no manifest to sanity-check the download against
        // (expected stays 0), so an empty mods/ folder would otherwise sail
        // through as a "pass" — the base server boots fine vanilla, which
        // proves nothing about the pack itself.
        if (pack.serverPack && mods.installed === 0) {
          outcome = {
            status: "failed",
            reason:
              outcome.status === "passed"
                ? "Reached an online state, but the server pack's mods/ folder was empty."
                : `${outcome.reason} (Note: server pack extracted no mods — may indicate incomplete extraction.)`,
          };
        }
      }
    }
  } catch (err) {
    outcome = { status: "failed", reason: `Check errored: ${err.message}` };
  }

  // Rich, per-mod diagnostics for an on-demand single-pack recheck only - the
  // weekly ~60-pack sweep already stores a lot, and this is exactly the extra
  // detail someone reaching for a targeted recheck is trying to see. Gathered
  // here, before cleanup below wipes the slot: getDownloadProgress/
  // getArchiveDownloadProgress/getLastExitInfo are in-memory, keyed by id, and
  // only reset at the START of the next attempt, so they still hold this
  // attempt's numbers right up until then.
  let diagnostics = null;
  if (isSingleRecheck) {
    let downloadProgress = null;
    let archiveDownloadProgress = null;
    let lastExit = null;
    try {
      downloadProgress = mc().getDownloadProgress(id);
    } catch (e) {
      /* leave null */
    }
    try {
      archiveDownloadProgress = mc().getArchiveDownloadProgress(id);
    } catch (e) {
      /* leave null */
    }
    try {
      lastExit = mc().getLastExitInfo(id);
    } catch (e) {
      /* leave null */
    }
    // Slot snapshot and final sample first - both must see the slot exactly as
    // the check left it, before cleanup below kills and wipes it.
    const slotSnapshot = takeSlotSnapshot(id);
    if (live) {
      clearInterval(live.timer);
      live.timeline.push(sampleSlot(id, attemptStartedAt));
    }
    const timeline = live ? live.timeline : [];
    const installTrace = safe(() => mc().getInstallTrace(id));
    const processErrors = panelDiagnostics.getProcessErrorsSince(attemptStartedAt);
    const panelLog = panelDiagnostics.getConsoleLinesSince(attemptStartedAt, [String(id)], 300);
    diagnostics = {
      summary: summarize({ outcome, installTrace, processErrors, slotSnapshot, timeline }),
      timings: {
        prepareMs: (phaseAt.downloadStartedAt || Date.now()) - phaseAt.prepareStartedAt,
        downloadMs: phaseAt.downloadSettledAt
          ? phaseAt.downloadSettledAt - phaseAt.downloadStartedAt
          : null,
        bootMs:
          phaseAt.bootStartedAt && phaseAt.bootSettledAt
            ? phaseAt.bootSettledAt - phaseAt.bootStartedAt
            : null,
      },
      // total/completed/failed/inFlight/failedMods (each with a per-mod
      // reason - rate limited, author blocked the download, bad file, ...)
      // - see fetchCurseForgeDownloadUrl/downloadModFileWithRetry in mc.js.
      // On a "didn't finish downloading" timeout this is the actual evidence:
      // 0 completed with a full inFlight list points at the download path
      // itself (network/API/rate-limit), while most mods completed and a
      // handful failed points at those specific mods instead.
      downloadProgress,
      archiveDownloadProgress,
      lastExit,
      looksLikeOOM: looksLikeOOMKill(lastExit),
      installTrace,
      timeline: downsample(timeline, MAX_STORED_TIMELINE_SAMPLES),
      slotSnapshot,
      processErrors,
      panelLog,
    };
  }

  // Console tail: normally only interesting when something went wrong -
  // including an OOM-looking skip, where it's the evidence for that call
  // (output stopping mid-line with no exception is what makes it look like a
  // kill rather than an ordinary crash). A single recheck wants it every
  // time (a "passed" run is worth comparing against a failing one) and wants
  // more of it.
  let consoleTail = "";
  if (isSingleRecheck || outcome.status === "failed" || looksLikeOOMKill(mc().getLastExitInfo(id))) {
    try {
      consoleTail = mc().getTerminalTail(id, isSingleRecheck ? 20000 : 4000);
    } catch (e) {
      consoleTail = "";
    }
  }

  setSlotPhase(id, "cleaning up");
  try {
    // No-op if it already died; otherwise this is what stops a container that
    // is still up after a failed boot.
    mc().kill(id);
  } catch (e) {
    log(`Couldn't kill slot ${id}: ${e.message}`);
  }
  // Confirm the container's actually gone (and the port released) rather
  // than guessing a fixed settle - see waitForPortFree.
  await waitForPortFree(id);
  await removeFolder(`servers/${id}`);

  if (live && liveAttempt === live) liveAttempt = null;

  return { outcome, mods, consoleTail, diagnostics, durationMs: Date.now() - attemptStartedAt };
}

async function checkOne(pack, id, isSingleRecheck = false) {
  const startedAt = Date.now();
  const gameVersion = pack.gameVersion || GAME_VERSION;

  const base = {
    platform: pack.platform,
    projectId: pack.projectId,
    name: pack.name,
    slug: pack.slug,
    loader: pack.loader,
    gameVersion,
    versionId: pack.versionId || null,
    versionName: pack.versionName || null,
    checkedAt: startedAt,
    // The exact file this check attempted - only worth the extra fields on a
    // targeted recheck, where "did it even try the right thing" is itself
    // part of the diagnosis.
    ...(isSingleRecheck ? { downloadUrl: pack.downloadUrl || null, serverPack: !!pack.serverPack } : {}),
  };

  if (pack.unavailable) {
    return { ...base, status: "skipped", reason: pack.unavailable, durationMs: 0 };
  }

  // Per version: a panel can perfectly well have a forge-1.18.2 jar and no
  // forge-1.12.2 one, and that's the panel's gap rather than the pack's.
  if (!jarAvailable(pack.software, gameVersion)) {
    return {
      ...base,
      status: "skipped",
      reason: `No ${pack.software} ${gameVersion} jar in assets/jars — can't test this loader.`,
      durationMs: 0,
    };
  }

  log(`Checking ${pack.name} (${pack.platform}:${pack.projectId}, ${gameVersion})…`);

  let attempt = await runAttempt(pack, id, isSingleRecheck);
  let attempts = 1;
  let firstFailure = null;
  // Both attempts' full diagnostics when a recheck gets retried - attempt 1's
  // numbers would otherwise be gone the moment attempt 2 resets them, and
  // "what changed between the two tries" is often the actual answer.
  const attemptHistory = isSingleRecheck ? [{ attempt: 1, ...attempt }] : null;

  // Only retry if the failure was early (transient) — if it failed after 2 min,
  // it's likely a real problem with the pack, not infrastructure.
  if (attempt.outcome.status === "failed" && attempt.durationMs < RETRY_WINDOW_MS) {
    firstFailure = attempt.outcome.reason;
    log(`${pack.name}: attempt 1 failed early (${firstFailure}) — retrying once.`);
    attempts = 2;
    attempt = await runAttempt(pack, id, isSingleRecheck);
    if (attemptHistory) attemptHistory.push({ attempt: 2, ...attempt });
  } else if (attempt.outcome.status === "failed") {
    firstFailure = attempt.outcome.reason;
  }

  const { outcome, mods, consoleTail, diagnostics } = attempt;

  const filteredOut = (mods.removedClientSide || 0) + (mods.disabledByConflict || 0);
  log(
    `${pack.name}: ${outcome.status} — ${outcome.reason}` +
      (mods.serverPack
        ? ` (${mods.installed} mods from the server pack` +
          (filteredOut ? `, ${filteredOut} filtered out by the panel)` : ")")
        : mods.expected
        ? ` (${mods.installed}/${mods.expected} mods` +
          (filteredOut ? `, ${filteredOut} filtered out by the panel)` : ")")
        : "") +
      (attempts > 1 ? ` [attempt ${attempts}]` : "")
  );

  return {
    ...base,
    ...outcome,
    mods,
    attempts,
    firstFailure,
    consoleTail,
    // Rich data lives here, single-recheck only: `diagnostics` is the final
    // attempt's timings/download-progress/exit info, and `attemptHistory`
    // (only when it retried) carries the same for attempt 1 too.
    ...(isSingleRecheck ? { diagnostics, attemptHistory: attempts > 1 ? attemptHistory : undefined } : {}),
    durationMs: Date.now() - startedAt,
  };
}

// ------------------------------------------------------------------ public

// options.limit caps the total number of packs checked across ALL versions
// combined (not per version) — e.g. { limit: 5 } checks just the first 5
// discovered packs rather than up to TARGET_CHECKED_PER_VERSION per version.
// Meant for a quick on-demand smoke test rather than the full weekly sweep.
async function checkModpacks(options = {}) {
  if (running) {
    log("A check is already running — ignoring this request.");
    return readLog();
  }

  const slotIds = checkServerIds();
  const unsafeSlots = slotIds.filter((id) => !slotIsSafe(id));
  if (unsafeSlots.length > 0) {
    log(
      `Refusing to run: slot(s) ${unsafeSlots.join(", ")} overlap the customer id range or map to ` +
        `invalid ports. Set modpackCheckServerId in config.txt to a free id with ` +
        `${SLOT_COUNT} consecutive ids free above it.`
    );
    return readLog();
  }

  const maxLimit = TARGET_CHECKED_PER_VERSION * FORGE_GAME_VERSIONS.length;
  const limit =
    Number.isInteger(options.limit) && options.limit > 0
      ? Math.min(options.limit, maxLimit)
      : null;
  // Each version only needs to discover up to `limit` candidates itself -
  // discovering the usual TARGET_CHECKED_PER_VERSION from every version when
  // the run will only keep 5 total would waste CurseForge requests.
  const perVersionTarget = limit ? Math.min(limit, TARGET_CHECKED_PER_VERSION) : TARGET_CHECKED_PER_VERSION;

  running = true;
  const startedAt = Date.now();
  resetProgress();
  progress.running = true;
  progress.phase = "discovering";
  progress.startedAt = startedAt;
  log(
    limit
      ? `Starting custom check of the first ${limit} checkable Forge modpacks across ${FORGE_GAME_VERSIONS.join(", ")}…`
      : `Starting check of the top ${TARGET_CHECKED_PER_VERSION} checkable Forge modpacks by downloads on each of ` +
          `${FORGE_GAME_VERSIONS.join(", ")}…`
  );

  try {
    const discovered = await Promise.all(
      FORGE_GAME_VERSIONS.map((gameVersion) =>
        topForgeModpacks(gameVersion, perVersionTarget).catch((err) => {
          log(`CurseForge discovery failed for ${gameVersion}: ${err.message}`);
          return [];
        })
      )
    );

    let packs = discovered.flat();
    if (limit) packs = packs.slice(0, limit);
    progress.total = packs.length;
    progress.phase = "checking";
    // Slot-indexed: currentPacks[i] is what slot i is checking right now,
    // null while that slot is idle. The stream endpoint pairs entries with
    // checkServerIds() positionally, so the positions must stay stable.
    progress.currentPacks = slotIds.map(() => null);
    // Full worklist in discovery order — the "Ongoing" admin view walks this
    // to show every pack this run decided to check, not just the ones
    // actively occupying a slot right now. Indices line up 1:1 with `packs`/
    // `results` below, so the worker can update an entry in place by index.
    progress.plannedPacks = packs.map((pack) => ({
      platform: pack.platform,
      projectId: pack.projectId,
      name: pack.name,
      slug: pack.slug,
      loader: pack.loader,
      gameVersion: pack.gameVersion || GAME_VERSION,
      status: "pending",
    }));

    // One worker per reserved slot, each pulling the next pack off the shared
    // list the moment their current one settles — a slow pack no longer stalls
    // the other slots the way fixed pairs did.
    const results = new Array(packs.length);
    let nextIndex = 0;
    const worker = async (slotIndex) => {
      while (nextIndex < packs.length) {
        const packIndex = nextIndex++;
        const pack = packs[packIndex];
        progress.index = packIndex + 1;
        progress.currentPacks[slotIndex] = {
          name: pack.name,
          gameVersion: pack.gameVersion || GAME_VERSION,
          loader: pack.loader,
          startedAt: Date.now(),
          phase: "checking",
        };
        progress.plannedPacks[packIndex].status = "checking";
        // Results land at the pack's discovery position so the log keeps
        // ranking order no matter which slot finishes first.
        results[packIndex] = await checkOne(pack, slotIds[slotIndex]);
        const status = results[packIndex].status;
        progress.plannedPacks[packIndex].status = status;
        if (status === "passed") progress.passed++;
        else if (status === "failed") progress.failed++;
        else progress.skipped++;
      }
      progress.currentPacks[slotIndex] = null;
    };
    await Promise.all(slotIds.map((_, i) => worker(i)));

    const data = {
      lastRun: startedAt,
      finishedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      // gameVersion is kept for older readers; gameVersions is what a run
      // spanning several Forge versions is actually described by.
      gameVersion: GAME_VERSION,
      gameVersions: [...new Set(results.map((r) => r.gameVersion).filter(Boolean))],
      forgeGameVersions: FORGE_GAME_VERSIONS,
      passed: results.filter((r) => r.status === "passed").length,
      failed: results.filter((r) => r.status === "failed").length,
      skipped: results.filter((r) => r.status === "skipped").length,
      results,
    };

    writeLog(data);
    log(`Done: ${data.passed} passed, ${data.failed} failed, ${data.skipped} skipped.`);
    return data;
  } catch (err) {
    log("Check aborted: " + err.message);
    console.error(err);
    return readLog();
  } finally {
    running = false;
    resetProgress();
  }
}

function isRunning() {
  return running;
}

// Re-runs a single pack the admin already sees in the report — identified by
// platform+projectId+gameVersion — without kicking off a full batch. The
// caller (the admin "recheck" button) already has the row from the last
// checkModpacks run, so name/slug are passed through rather than re-fetched;
// only the file/download-url lookup is redone, since that's the part that
// actually goes stale between runs.
//
// Shares the `running` flag with checkModpacks so the two can't stomp on the
// same reserved slot, and uses only the primary slot (id1) rather than the
// pair checkModpacks uses for its parallel packs.
async function checkOneModpack({ platform, projectId, gameVersion, loader, name, slug }) {
  if (running) {
    throw new Error("A modpack check is already running.");
  }

  const id = checkServerId();
  if (!slotIsSafe(id)) {
    throw new Error(
      `Refusing to run: slot ${id} overlaps the customer id range or maps to an invalid port.`
    );
  }

  running = true;
  resetProgress();
  progress.running = true;
  progress.phase = "checking";
  progress.startedAt = Date.now();
  progress.total = 1;
  progress.currentPacks = [{ name, gameVersion, loader, startedAt: Date.now() }];
  progress.plannedPacks = [
    { platform, projectId, name, slug, loader, gameVersion, status: "checking" },
  ];

  try {
    let pack;
    if (platform === "cf") {
      pack = await resolveForgePack({ id: projectId, name, slug }, gameVersion);
    } else if (platform === "mr") {
      pack = await resolveFabricPack({ project_id: projectId, title: name, slug }, gameVersion);
    } else {
      throw new Error(`Unknown platform "${platform}".`);
    }

    const result = await checkOne(pack, id, true);
    progress.plannedPacks[0].status = result.status;

    const data = readLog();
    const existingIndex = data.results.findIndex(
      (r) =>
        r.platform === platform &&
        String(r.projectId) === String(projectId) &&
        r.gameVersion === gameVersion
    );
    if (existingIndex === -1) data.results.push(result);
    else data.results[existingIndex] = result;

    data.passed = data.results.filter((r) => r.status === "passed").length;
    data.failed = data.results.filter((r) => r.status === "failed").length;
    data.skipped = data.results.filter((r) => r.status === "skipped").length;
    data.gameVersions = [...new Set(data.results.map((r) => r.gameVersion).filter(Boolean))];
    writeLog(data);

    progress.index = 1;
    if (result.status === "passed") progress.passed++;
    else if (result.status === "failed") progress.failed++;
    else progress.skipped++;

    return result;
  } finally {
    running = false;
    resetProgress();
  }
}

module.exports = {
  checkModpacks,
  checkOneModpack,
  readLog,
  isRunning,
  getProgress,
  checkServerId,
  checkServerIds,
  LOG_PATH,
  GAME_VERSION,
  FORGE_GAME_VERSIONS,
  getForgeOnlyModpacks,
  isForgeOnlyModpack,
  getLiveDiagnostics,
};
