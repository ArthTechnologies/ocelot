const fs = require("fs");
const path = require("path");
const { pipeline } = require("stream/promises");
const { Transform } = require("stream");
const slots = require("./staffCloneSlots.js");

// Staff server clones: a copy of one customer server's on-disk data in a
// reserved, isolated slot that staff can inspect and experiment on without
// touching the customer's server.
//
// Exposed to agents as the low-risk `server.clone` action / `clone_server` MCP
// tool (scripts/staffCloneAction.js) and read back through `list_server_clones`
// and `get_clone_progress` (routes/agent.js). This module is the engine; it
// knows nothing about HTTP or MCP.
//
// What a clone is, and is not:
//   - The source is only ever READ. It is not stopped, saved, restarted or
//     edited, and nothing is written under servers/{sourceId}.
//   - The clone is created STOPPED and never started here. Staff start it with
//     start_server / server.verifyBoot like any other server.
//   - A copy of a RUNNING server is not a consistent snapshot: region files are
//     written while we read them, so a world can come out half-saved. The job
//     records whether the source was running and which files changed under it;
//     it never claims more than that, and nothing here is a backup.
//   - Customer identity is not carried over. The clone's server.json is built
//     from an allow-list of software settings - no accountId, allowedAccounts,
//     productID/Stripe entitlement, subdomain or watchdog intent record.
//
// Slots live in their own id range (config staffCloneServerId, default 51000,
// staffCloneSlots of them, default 16) - clear of the customer range, the
// modpack checker's slots and every port the panel derives from a customer id.
// Files are copied into clone-staging/{id} and renamed into servers/{id} only
// when complete, so a half-finished clone is never visible to the rest of the
// panel (which scans servers/ in a dozen places).

const STAGING_DIR = "clone-staging";
const STAGING_MARKER = ".clone-job";
const RECORDS_FILE = "logs/staffClones.json";
const MAX_RECORDS = 50;

const MAX_CONCURRENT_JOBS = 2;
const MAX_SLOTS = 32; // beyond this a slot's +33 voice port would land on another slot's game port
const DEFAULT_MAX_GB = 16; // decimal GB, the same unit run() compares against; also the limit it applies to a server with no plan
// A clone starts under server.json storageLimitGB = the copy limit + this, so a clone the
// feature accepted is not called oversized by run() after its first boot adds a few files.
const RUNTIME_HEADROOM_GB = 1;
const GB = 1e9;
const MIN_FREE_HEADROOM_BYTES = 5 * GB;
// A live source may legitimately grow while it is copied; the copy is reserved this much
// above what the scan saw (and never above the clone limit) and stops if it goes past it.
const GROWTH_SLACK_MIN_BYTES = 64 * 1024 ** 2;
const GROWTH_SLACK_FRACTION = 0.05;
const MAX_CLONE_RAM_GB = 8;
const CLONE_CPU_CORES = 2;
const MAX_ENTRIES = 500000;
const MAX_DEPTH = 64;
const REPORT_LIST_CAP = 200;
const LABEL_MAX = 60;
const LABEL_PATTERN = /^[\p{L}\p{N} _.:#@/-]*$/u;

// Top-level names that are not user data: runtime output, scratch space, or
// things the panel rebuilds on every start / records for itself.
const EXCLUDED_TOP_LEVEL = new Map([
  ["logs", "runtime logs - the clone starts with a clean log"],
  ["temp", "modpack download scratch space"],
  [".fileVersions", "panel file-history bookkeeping"],
  ["voice-config-changes", "panel repair archives"],
  ["version-changes", "panel repair archives"],
  ["server.jar", "replaced from assets/jars on every start"],
  ["server.json", "rebuilt for the clone with a fresh identity"],
]);

function excludedReason(rel, name, depth) {
  if (depth === 0 && EXCLUDED_TOP_LEVEL.has(name)) return EXCLUDED_TOP_LEVEL.get(name);
  if (name === "session.lock") return "world session lock";
  if (/^hs_err_pid\d+\.log$/.test(name)) return "JVM crash dump";
  return null;
}

function createStaffClone(deps = {}) {
  const getConfig = deps.getConfig || (() => ({}));
  const readJSON = deps.readJSON;
  const writeJSON = deps.writeJSON;
  const getState = deps.getState || (() => "false");
  const checkerIds = deps.checkerIds || (() => []);
  const isSafeStartupFlags = deps.isSafeStartupFlags || (() => false);
  const now = deps.now || Date.now;
  const statfs = deps.statfs || (fs.statfsSync ? (p) => fs.statfsSync(p) : null);
  const log = deps.log || console;
  // Test seam: called after each file is copied, before it is re-checked
  // against the source, so a test can change a file "mid-copy" deterministically.
  const afterCopyFile = deps.afterCopyFile || null;
  // Test seam: called with the file opened but not yet read, so a test can make a source grow
  // (or swap its parent) at the exact moment the stream starts.
  const beforeStream = deps.beforeStream || null;
  // Test seam: called after a directory was listed and before its entries are processed.
  const afterListDir = deps.afterListDir || null;
  const growthSlack = Number.isFinite(deps.growthSlackBytes) ? deps.growthSlackBytes : null;
  const procFd = deps.procFd || "/proc/self/fd";

  // slot id -> job, for jobs that are running in THIS process. Persisted
  // records (logs/staffClones.json) cover everything else.
  const active = new Map();
  // Slots handed to a job whose folder isn't in servers/ yet.
  const claimed = new Set();
  // source id -> slot id, so the same source can't be cloned twice at once.
  const cloningSource = new Map();

  // ---------------------------------------------------------------- config

  function slotPlan() {
    const config = getConfig() || {};
    const configuredBase = parseInt(config.staffCloneServerId);
    const base = Number.isFinite(configuredBase) ? configuredBase : slots.DEFAULT_SLOT_BASE;
    const configuredCount = parseInt(config.staffCloneSlots);
    const count = Number.isFinite(configuredCount)
      ? Math.max(1, Math.min(MAX_SLOTS, configuredCount))
      : slots.DEFAULT_SLOT_COUNT;
    const ids = Array.from({ length: count }, (_, i) => base + i);

    const maxGbConfigured = parseFloat(config.staffCloneMaxGB);
    const maxGb = Number.isFinite(maxGbConfigured) && maxGbConfigured > 0 ? maxGbConfigured : DEFAULT_MAX_GB;

    const problems = [];
    if (base <= 0 || base + count - 1 > slots.MAX_SLOT_ID) {
      problems.push(`slots ${base}..${base + count - 1} fall outside the ports the panel can derive (1..${slots.MAX_SLOT_ID})`);
    }
    const idOffset = parseInt(config.idOffset);
    const maxServers = parseInt(config.maxServers);
    if (Number.isFinite(idOffset) && Number.isFinite(maxServers)) {
      // Padded by the +99 SFTP offset so a clone can never share a port with
      // anything the customer range derives.
      if (base <= idOffset + maxServers + 99 && base + count - 1 >= idOffset) {
        problems.push(`slots ${base}..${base + count - 1} overlap the customer id range ${idOffset}..${idOffset + maxServers - 1}`);
      }
    }
    let checker = [];
    try {
      checker = (checkerIds() || []).map(Number);
    } catch (e) {
      checker = [];
    }
    // Each slot publishes id, id + 33 (voice) and id + 66 (map) on top of the
    // 10000 base, so two ranges clash if any of those ports coincide.
    const portsOf = (id) => [id, id + 33, id + 66];
    if (ids.some((id) => checker.some((other) => portsOf(id).some((a) => portsOf(other).includes(a))))) {
      problems.push("slots overlap the modpack checker's reserved slots or their derived ports");
    }
    return { base, count, ids, maxGb, maxBytes: Math.floor(maxGb * GB), problems, checker };
  }

  function isSlotId(id) {
    return slotPlan().ids.includes(Number(id));
  }

  // ----------------------------------------------------------------- slots

  // Every id a customer account lists (live or ":freed") and every trashbin
  // folder name, read once per allocation rather than once per slot. An id on
  // either list is a customer's, whatever servers/ says.
  function customerReservations() {
    const accountIds = new Set();
    let files = [];
    try {
      files = fs.readdirSync("accounts");
    } catch (e) {
      files = [];
    }
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      let data;
      try {
        data = JSON.parse(fs.readFileSync(path.join("accounts", file), "utf8"));
      } catch (e) {
        continue;
      }
      if (!data || !Array.isArray(data.servers)) continue;
      for (const entry of data.servers) accountIds.add(String(entry).split(":")[0]);
    }
    let trash = [];
    try {
      trash = fs.readdirSync("trashbin");
    } catch (e) {
      trash = [];
    }
    return { accountIds, trash };
  }

  function pathExists(p) {
    try {
      fs.lstatSync(p);
      return true;
    } catch (e) {
      return false;
    }
  }

  /** Why a slot can't be used right now, or null when it is free. */
  function slotBusyReason(id, reservations = customerReservations()) {
    if (claimed.has(Number(id))) return "claimed by a clone job";
    if (pathExists(`servers/${id}`)) return "a server folder already exists there";
    if (pathExists(`${STAGING_DIR}/${id}`)) {
      // Staging output with no job in this process is what an interrupted
      // clone leaves behind. It is feature-created, so it is ours to clear.
      if (!removeStaging(id)) return "leftover staging folder could not be cleared";
    }
    if (reservations.accountIds.has(String(id))) return "an account on this node lists this server id";
    if (reservations.trash.some((name) => name === String(id) || name.startsWith(`${id}-`))) {
      return "the trashbin holds a server with this id";
    }
    return null;
  }

  function peekFreeSlot() {
    const plan = slotPlan();
    if (plan.problems.length) return { ok: false, reason: `Staff clone slots are misconfigured: ${plan.problems.join("; ")}.` };
    const reservations = customerReservations();
    for (const id of plan.ids) {
      if (!slotBusyReason(id, reservations)) return { ok: true, id };
    }
    return {
      ok: false,
      reason: `All ${plan.ids.length} staff clone slots (${plan.ids[0]}..${plan.ids[plan.ids.length - 1]}) are in use. Clones are never deleted automatically - ask an operator to free one with the removeStaffClone console command.`,
    };
  }

  function removeStaging(id) {
    const dir = `${STAGING_DIR}/${id}`;
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
      // Only ever removes what this feature created: the folder must carry the
      // job marker the clone wrote into it.
      if (!pathExists(`${dir}/${STAGING_MARKER}`)) return false;
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch (e) {
      return e && e.code === "ENOENT";
    }
  }

  // ---------------------------------------------------------------- source

  function inspectSource(rawId) {
    const no = (reason) => ({ ok: false, reason });
    const id = String(rawId).trim();
    if (!/^\d{1,9}$/.test(id)) return no(`"${rawId}" is not a numeric server id.`);
    const plan = slotPlan();
    if (plan.ids.includes(Number(id))) return no(`Server ${id} is a staff clone slot. Clones are not cloned again - clone the original server.`);
    if (plan.checker.includes(Number(id))) return no(`Server ${id} is a modpack-checker slot, not a customer server.`);

    const root = `servers/${id}`;
    let st;
    try {
      st = fs.lstatSync(root);
    } catch (e) {
      return no(`No server ${id} exists on this node.`);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return no(`servers/${id} is not a plain folder, so it will not be copied.`);

    let server;
    try {
      server = JSON.parse(fs.readFileSync(`${root}/server.json`, "utf8"));
    } catch (e) {
      return no(`Server ${id} has no readable server.json - it is not a live server (a freed server lives in the trashbin and cannot be cloned).`);
    }
    if (slots.isIsolatedSlot(server)) return no(`Server ${id} is a test slot (modpack check or staff clone), not a customer server.`);
    if (cloningSource.has(id)) return no(`Server ${id} is already being cloned (slot ${cloningSource.get(id)}).`);
    return { ok: true, id, root, server };
  }

  function cleanLabel(label) {
    if (label === undefined || label === null) return { ok: true, value: "" };
    const text = String(label).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    if (text.length > LABEL_MAX) return { ok: false, reason: `label is limited to ${LABEL_MAX} characters.` };
    if (!LABEL_PATTERN.test(text)) return { ok: false, reason: "label may only contain letters, numbers, spaces and _ . : # @ / -" };
    return { ok: true, value: text };
  }

  // ------------------------------------------------------------- preflight

  function preflight({ serverId, label } = {}) {
    const source = inspectSource(serverId);
    if (!source.ok) return source;
    const cleaned = cleanLabel(label);
    if (!cleaned.ok) return { ok: false, reason: cleaned.reason };
    if (active.size >= MAX_CONCURRENT_JOBS) {
      return { ok: false, reason: `${active.size} clone jobs are already running (limit ${MAX_CONCURRENT_JOBS}). Poll get_clone_progress and try again when one finishes.` };
    }
    const slot = peekFreeSlot();
    if (!slot.ok) return slot;
    const state = getState(source.id);
    const plan = slotPlan();
    return {
      ok: true,
      currentState: state === "false" ? "source stopped" : `source ${state}`,
      sourceState: state,
      slotId: slot.id,
      effect:
        `Copies server ${source.id}'s data into staff slot ${slot.id} (limit ${plan.maxGb} GB), leaving the clone stopped. ` +
        `The source is only read` +
        (state === "false"
          ? "."
          : `, but it is ${state === "true" ? "running" : state}: a copy of a live server is not a consistent snapshot and its world files may be half-written.`),
      reversible: true,
    };
  }

  // ------------------------------------------------------------------ jobs

  function newJob(source, slotId, label, who) {
    return {
      id: `clone_${slotId}_${now()}`,
      sourceId: source.id,
      slotId,
      label,
      createdBy: who || "local",
      status: "running", // running | done | failed | interrupted
      phase: "scanning", // scanning | copying | finalizing | done
      startedAt: now(),
      finishedAt: null,
      sourceStateAtStart: getState(source.id),
      progress: { filesTotal: 0, filesCopied: 0, bytesTotal: 0, bytesCopied: 0 },
      reserved: 0, // bytes of disk this job holds while it is active (see reserveSpace)
      result: null,
      error: null,
    };
  }

  function publicJob(job) {
    return {
      jobId: job.id,
      cloneId: String(job.slotId),
      sourceId: job.sourceId,
      label: job.label || null,
      status: job.status,
      phase: job.phase,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      progress: job.progress,
      result: job.result,
      error: job.error,
    };
  }

  function readRecords() {
    try {
      const parsed = JSON.parse(fs.readFileSync(RECORDS_FILE, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  function saveRecord(job) {
    try {
      const records = readRecords().filter((r) => r.jobId !== job.id);
      records.push(publicJob(job));
      const trimmed = records.slice(-MAX_RECORDS);
      fs.mkdirSync(path.dirname(RECORDS_FILE), { recursive: true });
      const tmp = `${RECORDS_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2));
      fs.renameSync(tmp, RECORDS_FILE);
    } catch (e) {
      log.log(`[StaffClone] could not persist record for job ${job.id}: ${e.message}`);
    }
  }

  function fail(job, reason, code) {
    job.status = "failed";
    job.phase = job.phase === "done" ? "done" : job.phase;
    job.error = { reason, code: code || "failed" };
    job.finishedAt = now();
    removeStaging(job.slotId);
    release(job);
    saveRecord(job);
    log.log(`[StaffClone] job ${job.id} (server ${job.sourceId} -> slot ${job.slotId}) failed: ${reason}`);
  }

  function release(job) {
    active.delete(job.slotId);
    claimed.delete(Number(job.slotId));
    if (cloningSource.get(job.sourceId) === job.slotId) cloningSource.delete(job.sourceId);
  }

  class CloneAbort extends Error {
    constructor(reason, code) {
      super(reason);
      this.code = code;
    }
  }

  // ---------------------------------------------------------------------
  // Source traversal. Descriptor-anchored: the source folder is opened once
  // (O_NOFOLLOW | O_DIRECTORY) and every directory below it is opened relative
  // to its parent's descriptor via /proc/self/fd/N, so what is listed and read
  // is always the directory that was actually opened - a path component swapped
  // for a symlink after it was enumerated cannot redirect a later open, because
  // no later open starts from a path string. Every component is opened
  // O_NOFOLLOW, so a link in any position fails (ELOOP) instead of being
  // followed. This needs Linux's /proc, which the panel already requires
  // (Docker, quartz.sh); without it a clone is refused rather than copied less
  // safely.
  const O_DIR = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  const O_FILE = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;

  const anchoredPath = (handle, name) => (name === undefined ? `${procFd}/${handle.fd}` : `${procFd}/${handle.fd}/${name}`);

  async function openDirAt(parent, name) {
    return fs.promises.open(anchoredPath(parent, name), O_DIR);
  }

  function procAvailable() {
    try {
      return fs.statSync(procFd).isDirectory();
    } catch (e) {
      return false;
    }
  }

  function whyOpenFailed(e) {
    if (e && (e.code === "ELOOP" || e.code === "ENOTDIR")) return "was replaced by a link or another type while copying";
    if (e && e.code === "ENOENT") return "vanished while copying";
    return `could not be opened (${(e && e.code) || "error"})`;
  }

  // Walks the source without following links. Returns what to copy and what
  // was deliberately left out (always with a reason) so the report can say so.
  // Bounded by entry count, depth and bytes; each recursion level holds one open
  // directory descriptor, so at most MAX_DEPTH + 1 are open at once.
  async function scanTree(rootHandle, plan) {
    const acc = { dirs: [], filesToCopy: [], skipped: [], bytes: 0, entries: 0 };

    async function scanDir(dirHandle, rel, depth) {
      let list;
      try {
        list = await fs.promises.readdir(anchoredPath(dirHandle), { withFileTypes: true });
      } catch (e) {
        if (rel === "") throw new CloneAbort(`Could not read the source folder: ${e.code || e.message}`, "source_unreadable");
        acc.skipped.push({ path: rel, reason: `unreadable folder (${e.code || "error"})` });
        return;
      }
      if (afterListDir) await afterListDir(rel);
      for (const entry of list) {
        acc.entries++;
        if (acc.entries > MAX_ENTRIES) throw new CloneAbort(`The source has more than ${MAX_ENTRIES} files and folders.`, "too_many_files");
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        const why = excludedReason(childRel, entry.name, depth);
        if (why) {
          acc.skipped.push({ path: childRel, reason: `excluded: ${why}` });
          continue;
        }
        if (entry.isSymbolicLink()) {
          acc.skipped.push({ path: childRel, reason: "symbolic link (links are never followed or copied)" });
          continue;
        }
        if (entry.isDirectory()) {
          if (depth + 1 > MAX_DEPTH) {
            acc.skipped.push({ path: childRel, reason: "nested deeper than 64 folders" });
            continue;
          }
          let child;
          try {
            child = await openDirAt(dirHandle, entry.name);
          } catch (e) {
            acc.skipped.push({ path: childRel, reason: `folder ${whyOpenFailed(e)}` });
            continue;
          }
          try {
            acc.dirs.push(childRel);
            await scanDir(child, childRel, depth + 1);
          } finally {
            await child.close().catch(() => {});
          }
          continue;
        }
        if (!entry.isFile()) {
          acc.skipped.push({ path: childRel, reason: "not a regular file" });
          continue;
        }
        let st;
        try {
          st = await fs.promises.lstat(anchoredPath(dirHandle, entry.name));
        } catch (e) {
          acc.skipped.push({ path: childRel, reason: `vanished while scanning (${e.code || "error"})` });
          continue;
        }
        if (!st.isFile()) {
          acc.skipped.push({ path: childRel, reason: "changed type while scanning" });
          continue;
        }
        acc.bytes += st.size;
        if (acc.bytes > plan.maxBytes) {
          throw new CloneAbort(
            `The source holds more than the ${plan.maxGb} GB clone limit, so nothing was copied.`,
            "too_large"
          );
        }
        acc.filesToCopy.push({ rel: childRel, name: entry.name, size: st.size, mode: st.mode & 0o777 });
      }
    }

    await scanDir(rootHandle, "", 0);
    acc.dirs.sort();
    return acc;
  }

  // Reserves disk for a job, or says why it can't have it. The check and the
  // reservation are one synchronous step, so two jobs finishing their scans at
  // the same time can't both be told the same free space is theirs: each job
  // holds `reserved` bytes until it leaves `active` (release() on every path),
  // and what a job still has to write (reserved - already written) is deducted
  // from the free space the next job is shown.
  function reserveSpace(job, scanBytes, plan) {
    const slack = growthSlack !== null ? growthSlack : Math.ceil(scanBytes * GROWTH_SLACK_FRACTION) + GROWTH_SLACK_MIN_BYTES;
    const reserve = Math.min(plan.maxBytes, scanBytes + slack);
    if (statfs) {
      try {
        const stats = statfs(".");
        const free = Number(stats.bavail) * Number(stats.bsize);
        let pendingOthers = 0;
        for (const other of active.values()) {
          if (other === job) continue;
          pendingOthers += Math.max(0, (other.reserved || 0) - other.progress.bytesCopied);
        }
        if (Number.isFinite(free) && free < reserve + pendingOthers + MIN_FREE_HEADROOM_BYTES) {
          return (
            `Not enough free disk: this copy is reserved at ${(reserve / GB).toFixed(1)} GB` +
            (pendingOthers ? `, other clone jobs still need ${(pendingOthers / GB).toFixed(1)} GB` : "") +
            `, plus a ${(MIN_FREE_HEADROOM_BYTES / GB).toFixed(0)} GB safety margin, and ${(free / GB).toFixed(1)} GB is free.`
          );
        }
      } catch (e) {
        // An unreadable statfs must not block a clone the OS would have allowed.
      }
    }
    job.reserved = reserve;
    return null;
  }

  // Closes a directory descriptor once its files are done, first checking that the
  // folder it was opened from is still what the source path names. A folder replaced
  // mid-copy was read correctly (the descriptor kept pointing at the original), but the
  // source is not what it was when the copy began, so the result must not call it quiet.
  async function retireDir(entry, rootHandle, outcome) {
    try {
      if (outcome) {
        const held = await entry.handle.stat();
        let now;
        try {
          now = await fs.promises.lstat(anchoredPath(rootHandle, entry.rel));
        } catch (e) {
          now = null;
        }
        if (!now || !now.isDirectory() || now.ino !== held.ino || now.dev !== held.dev) {
          outcome.changed.push(`${entry.rel}/ (folder was replaced or removed while copying)`);
        }
      }
    } catch (e) {
      // A descriptor that cannot be inspected is simply closed.
    } finally {
      await entry.handle.close().catch(() => {});
    }
  }

  // One file, copied through descriptors only: opened relative to its parent's
  // descriptor with O_NOFOLLOW, confirmed to be a regular file by fstat, and
  // streamed through a counter that stops the copy when the job's reservation
  // (and so the clone limit) is exceeded - a source file that keeps growing
  // after the scan can't write past it.
  async function copyOne(parentHandle, dstPath, file, job, outcome) {
    let handle;
    try {
      handle = await fs.promises.open(anchoredPath(parentHandle, file.name), O_FILE);
    } catch (e) {
      if (e.code === "ENOENT") outcome.vanished.push(file.rel);
      else outcome.skipped.push({ path: file.rel, reason: `file ${whyOpenFailed(e)}` });
      return;
    }
    try {
      const before = await handle.stat();
      if (!before.isFile()) {
        outcome.skipped.push({ path: file.rel, reason: "not a regular file when opened" });
        return;
      }
      if (beforeStream) await beforeStream(file.rel);
      const counter = new Transform({
        transform(chunk, encoding, callback) {
          job.progress.bytesCopied += chunk.length;
          if (job.progress.bytesCopied > job.reserved) {
            callback(new CloneAbort(
              `The source grew while it was being copied (more than the ${(job.reserved / GB).toFixed(2)} GB reserved for this clone), so the copy was stopped.`,
              "source_grew"
            ));
            return;
          }
          callback(null, chunk);
        },
      });
      await pipeline(
        handle.createReadStream({ autoClose: false }),
        counter,
        fs.createWriteStream(dstPath, { flags: "wx", mode: file.mode || 0o644 })
      );
      outcome.filesCopied++;
      if (afterCopyFile) await afterCopyFile(file.rel);
      let after;
      try {
        after = await fs.promises.lstat(anchoredPath(parentHandle, file.name));
      } catch (e) {
        outcome.vanished.push(file.rel);
        return;
      }
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) outcome.changed.push(file.rel);
      try {
        fs.utimesSync(dstPath, before.atime, before.mtime);
      } catch (e) {
        // Timestamps are a nicety; the data is what matters.
      }
    } finally {
      await handle.close().catch(() => {});
    }
  }

  function ramFor(source, config) {
    if (Number.isFinite(source.ramOverrideGB) && source.ramOverrideGB > 0) return source.ramOverrideGB;
    // Mirrors the product-tier sizing in mc.js run(), without copying the
    // product id itself onto the clone.
    if (source.productID && config.plus === source.productID) return 6;
    if (source.productID && config.premium === source.productID) return 8;
    if (source.productID && config.max === source.productID) return 12;
    return 4;
  }

  function buildCloneServerJson(source, job, report) {
    const config = getConfig() || {};
    const src = source.server;
    const sourceRam = ramFor(src, config);
    const ram = Math.min(sourceRam, MAX_CLONE_RAM_GB);
    const notes = [];
    if (sourceRam > ram) notes.push(`RAM capped at ${ram} GB (the source gets ${sourceRam} GB).`);

    const out = {
      id: String(job.slotId),
      name: `Staff clone of #${job.sourceId}${job.label ? ` - ${job.label}` : ""}`,
      software: src.software,
      version: src.version,
      addons: Array.isArray(src.addons) ? src.addons.slice(0, 50) : [],
      specialPlugins: Array.isArray(src.specialPlugins) ? src.specialPlugins.slice(0, 50) : [],
      specialDatapacks: Array.isArray(src.specialDatapacks) ? src.specialDatapacks.slice(0, 50) : [],
      allowedAccounts: "",
      ramOverrideGB: ram,
      cpuCoresOverride: CLONE_CPU_CORES,
      // What run() lets this clone grow to (mc.js serverStorageLimitGB): the copy limit plus
      // headroom for the files a first boot adds, so an accepted clone can start.
      storageLimitGB: slotPlan().maxGb + RUNTIME_HEADROOM_GB,
      dataVersion: 1,
      // Keeps the clone out of billing, free-slot accounting and the capacity
      // count, same as the modpack checker's slots (see staffCloneSlots.js).
      adminServer: true,
      staffClone: true,
    };
    if (src.javaVersion !== undefined && !isNaN(src.javaVersion)) out.javaVersion = src.javaVersion;

    // Custom JVM flags are part of reproducing a problem, but only if they
    // still fit the clone's (possibly smaller) container.
    if (typeof src.startupFlags === "string" && isSafeStartupFlags(src.startupFlags)) {
      const xmx = /-Xmx(\d+)([GgMm])/.exec(src.startupFlags);
      const xmxGb = xmx ? (xmx[2].toLowerCase() === "g" ? Number(xmx[1]) : Number(xmx[1]) / 1024) : null;
      if (xmxGb === null || xmxGb <= ram) out.startupFlags = src.startupFlags;
      else notes.push(`The source's -Xmx${xmx[1]}${xmx[2]} exceeds the clone's ${ram} GB container, so the default flags are used instead.`);
    }

    out.clone = {
      version: 1,
      sourceId: job.sourceId,
      sourceName: typeof src.name === "string" ? src.name.slice(0, 80) : null,
      sourceSoftware: src.software,
      sourceVersion: src.version,
      label: job.label || null,
      createdAt: new Date(job.startedAt).toISOString(),
      createdBy: job.createdBy,
      jobId: job.id,
      consistency: report.consistency,
      sourceStateAtStart: report.sourceStateAtStart,
      sourceStateAtEnd: report.sourceStateAtEnd,
      notes,
    };
    return out;
  }

  async function runJob(job, source) {
    try {
      const plan = slotPlan();
      const stagingRoot = path.resolve(STAGING_DIR, String(job.slotId));
      if (!procAvailable()) {
        throw new CloneAbort("Cloning needs Linux's /proc/self/fd to copy without following links, and it is not available here.", "no_proc");
      }

      let rootHandle;
      try {
        // The last component is opened O_NOFOLLOW: a server folder swapped for a
        // link since the preflight is refused. (servers/ itself being a link is
        // an operator's choice.)
        rootHandle = await fs.promises.open(path.resolve(source.root), O_DIR);
      } catch (e) {
        throw new CloneAbort(`The source folder ${whyOpenFailed(e)}, so it will not be copied.`, "source_linked");
      }
      const dirChain = [{ rel: "", handle: rootHandle }];
      let outcome;
      try {
        job.phase = "scanning";
        saveRecord(job);
        const scan = await scanTree(rootHandle, plan);
        job.progress.filesTotal = scan.filesToCopy.length;
        job.progress.bytesTotal = scan.bytes;

        const space = reserveSpace(job, scan.bytes, plan);
        if (space) throw new CloneAbort(space, "insufficient_disk");

        job.phase = "copying";
        saveRecord(job);
        for (const rel of scan.dirs) {
          const dst = path.join(stagingRoot, rel);
          if (!dst.startsWith(stagingRoot + path.sep)) continue;
          fs.mkdirSync(dst, { recursive: true });
        }

        outcome = { filesCopied: 0, changed: [], vanished: [], skipped: scan.skipped.slice() };
        scan.filesToCopy.sort((x, y) => (x.rel < y.rel ? -1 : x.rel > y.rel ? 1 : 0));
        let tick = 0;
        for (const file of scan.filesToCopy) {
          const segments = file.rel.split("/");
          segments.pop();
          // Keep only the open ancestors this file shares, then open the rest.
          // Each directory is opened from its parent's descriptor.
          let keep = 1;
          while (keep < dirChain.length && keep <= segments.length && dirChain[keep].rel === segments.slice(0, keep).join("/")) keep++;
          while (dirChain.length > keep) await retireDir(dirChain.pop(), rootHandle, outcome);
          let parentHandle = dirChain[dirChain.length - 1].handle;
          let opened = dirChain.length - 1 === segments.length;
          while (!opened) {
            const depth = dirChain.length - 1;
            let next;
            try {
              next = await openDirAt(parentHandle, segments[depth]);
            } catch (e) {
              outcome.skipped.push({ path: file.rel, reason: `parent folder ${whyOpenFailed(e)}` });
              parentHandle = null;
              break;
            }
            dirChain.push({ rel: segments.slice(0, depth + 1).join("/"), handle: next });
            parentHandle = next;
            opened = dirChain.length - 1 === segments.length;
          }
          if (parentHandle) await copyOne(parentHandle, path.join(stagingRoot, file.rel), file, job, outcome);
          job.progress.filesCopied = outcome.filesCopied;
          if (++tick % 200 === 0) await new Promise((resolve) => setImmediate(resolve));
        }
        outcome.bytesCopied = job.progress.bytesCopied;
      } finally {
        while (dirChain.length > 1) await retireDir(dirChain.pop(), rootHandle, outcome);
        await rootHandle.close().catch(() => {});
      }

      job.phase = "finalizing";
      const sourceStateAtEnd = getState(source.id);
      const quiescent =
        job.sourceStateAtStart === "false" &&
        sourceStateAtEnd === "false" &&
        outcome.changed.length === 0 &&
        outcome.vanished.length === 0;
      const report = {
        consistency: quiescent ? "source-stopped-no-change-observed" : "live-copy-not-a-consistent-snapshot",
        sourceStateAtStart: job.sourceStateAtStart,
        sourceStateAtEnd,
      };

      const cloneServer = buildCloneServerJson(source, job, report);
      // The clone's own metadata is written last, then the folder is moved in
      // with one rename - a clone is either complete or absent.
      writeJSON(`${STAGING_DIR}/${job.slotId}/server.json`, cloneServer);
      if (pathExists(`servers/${job.slotId}`)) {
        throw new CloneAbort(`servers/${job.slotId} appeared while the copy ran, so it was not overwritten.`, "slot_taken");
      }
      // The marker stays in the folder until it has been moved: a crash before
      // the rename must still leave staging that removeStaging() recognises.
      fs.renameSync(stagingRoot, `servers/${job.slotId}`);
      try {
        fs.rmSync(`servers/${job.slotId}/${STAGING_MARKER}`, { force: true });
      } catch (e) {
        // An inert one-line file at worst.
      }
      scrubIntentRecords(job.slotId);

      job.result = {
        cloneId: String(job.slotId),
        sourceId: job.sourceId,
        state: "stopped",
        copied: { files: outcome.filesCopied, bytes: outcome.bytesCopied },
        consistency: report.consistency,
        sourceStateAtStart: report.sourceStateAtStart,
        sourceStateAtEnd,
        changedDuringCopy: { count: outcome.changed.length, files: outcome.changed.slice(0, REPORT_LIST_CAP) },
        vanishedDuringCopy: { count: outcome.vanished.length, files: outcome.vanished.slice(0, REPORT_LIST_CAP) },
        skipped: { count: outcome.skipped.length, entries: outcome.skipped.slice(0, REPORT_LIST_CAP) },
        notes: cloneServer.clone.notes,
        caveat:
          report.consistency === "live-copy-not-a-consistent-snapshot"
            ? "The source was running or its files changed during the copy. Regions may be half-written; treat this as a best-effort copy for investigation, never as a backup."
            : "No source file was seen changing during the copy and the source was stopped. This matches the source's on-disk state; it is still not a backup.",
      };
      job.status = "done";
      job.phase = "done";
      job.finishedAt = now();
      release(job);
      saveRecord(job);
      log.log(`[StaffClone] job ${job.id} done: server ${job.sourceId} -> slot ${job.slotId} (${outcome.filesCopied} files, ${outcome.bytesCopied} bytes, ${report.consistency})`);
    } catch (error) {
      fail(job, error.message || "The clone failed.", error.code);
    }
  }

  // A reused id must not inherit an earlier tenant's restart intent. The clone
  // is also skipped by every watchdog and auto-start path directly (see
  // staffCloneSlots.isIsolatedSlot), so this is a second layer, not the only one.
  function scrubIntentRecords(id) {
    try {
      const data = readJSON("assets/data.json");
      if (!data || typeof data !== "object") return;
      let changed = false;
      if (Array.isArray(data.serverStates)) {
        const kept = data.serverStates.filter((entry) => String(entry).split(":")[0] !== String(id));
        if (kept.length !== data.serverStates.length) {
          data.serverStates = kept;
          changed = true;
        }
      }
      if (data.serverStateDetails && data.serverStateDetails[id] !== undefined) {
        delete data.serverStateDetails[id];
        changed = true;
      }
      if (changed) writeJSON("assets/data.json", data);
    } catch (e) {
      log.log(`[StaffClone] could not clear watchdog records for slot ${id}: ${e.message}`);
    }
  }

  /**
   * Validates, claims a slot and starts the copy in the background. Returns
   * straight away with the job; progress is read with getJob()/list().
   */
  function start({ serverId, label } = {}, who) {
    const checked = preflight({ serverId, label });
    if (!checked.ok) return checked;
    const source = inspectSource(serverId);
    const cleaned = cleanLabel(label);

    // Claiming is synchronous end to end (find, mkdir, mark), so two requests
    // in the same tick can't pick the same slot.
    const plan = slotPlan();
    let slotId = null;
    const reservations = customerReservations();
    for (const id of plan.ids) {
      if (slotBusyReason(id, reservations)) continue;
      try {
        fs.mkdirSync(STAGING_DIR, { recursive: true });
        fs.mkdirSync(`${STAGING_DIR}/${id}`); // not recursive: EEXIST means someone else holds it
      } catch (e) {
        continue;
      }
      slotId = id;
      break;
    }
    if (slotId === null) return { ok: false, reason: "No staff clone slot could be claimed. Try again." };

    claimed.add(slotId);
    const job = newJob(source, slotId, cleaned.value, who);
    try {
      fs.writeFileSync(`${STAGING_DIR}/${slotId}/${STAGING_MARKER}`, job.id);
    } catch (e) {
      claimed.delete(slotId);
      try {
        fs.rmSync(`${STAGING_DIR}/${slotId}`, { recursive: true, force: true });
      } catch (err) {
        // Nothing was copied into it yet.
      }
      return { ok: false, reason: `Could not prepare the clone folder: ${e.code || e.message}` };
    }
    active.set(slotId, job);
    cloningSource.set(source.id, slotId);
    saveRecord(job);
    log.log(`[StaffClone] job ${job.id} started: server ${source.id} -> slot ${slotId} by ${job.createdBy}`);
    // Deliberately not awaited: the caller polls get_clone_progress.
    runJob(job, source).catch((error) => fail(job, error.message || "The clone failed.", "unexpected"));
    return { ok: true, job, sourceState: job.sourceStateAtStart };
  }

  // ------------------------------------------------------------------ reads

  function markInterrupted(records) {
    // A persisted "running" record with no job in this process died with the
    // process (a restart, or a refresh) - say so rather than polling forever.
    let dirty = false;
    for (const record of records) {
      if (record.status === "running" && !active.has(Number(record.cloneId))) {
        record.status = "interrupted";
        record.error = { reason: "Quartz restarted before this clone finished; the partial copy was discarded.", code: "interrupted" };
        record.finishedAt = record.finishedAt || now();
        removeStaging(record.cloneId);
        dirty = true;
      }
    }
    if (dirty) {
      try {
        fs.writeFileSync(RECORDS_FILE, JSON.stringify(records.slice(-MAX_RECORDS), null, 2));
      } catch (e) {
        // Reporting still works from the in-memory copy.
      }
    }
    return records;
  }

  function getJob(cloneId) {
    const id = Number(cloneId);
    if (!Number.isInteger(id)) return null;
    const running = active.get(id);
    if (running) return publicJob(running);
    const records = markInterrupted(readRecords());
    for (let i = records.length - 1; i >= 0; i--) {
      if (Number(records[i].cloneId) === id) return records[i];
    }
    return null;
  }

  function list() {
    const plan = slotPlan();
    const records = markInterrupted(readRecords());
    const reservations = customerReservations();
    const slotsOut = plan.ids.map((id) => {
      const job = active.get(id) ? publicJob(active.get(id)) : null;
      let server = null;
      try {
        server = JSON.parse(fs.readFileSync(`servers/${id}/server.json`, "utf8"));
      } catch (e) {
        server = null;
      }
      const latest = [...records].reverse().find((r) => Number(r.cloneId) === id) || null;
      const out = { cloneId: String(id), exists: !!server, status: "free" };
      if (job) {
        out.status = "copying";
        out.job = job;
      } else if (server && slots.isStaffClone(server)) {
        out.status = "ready";
        out.state = getState(id) === "false" ? "stopped" : getState(id);
        out.name = server.name;
        out.clone = server.clone || null;
        if (latest) out.job = latest;
      } else if (server) {
        out.status = "foreign";
        out.reason = "A server that is not a staff clone occupies this slot id; it is left alone.";
      } else {
        const busy = slotBusyReason(id, reservations);
        out.status = busy === null ? "free" : "unavailable";
        if (busy !== null) out.reason = busy;
      }
      return out;
    });
    return {
      range: { first: plan.ids[0], last: plan.ids[plan.ids.length - 1], slots: plan.ids.length },
      limits: { maxConcurrentJobs: MAX_CONCURRENT_JOBS, maxCloneGB: plan.maxGb, maxCloneRamGB: MAX_CLONE_RAM_GB },
      problems: plan.problems,
      running: active.size,
      free: slotsOut.filter((s) => s.status === "free").length,
      clones: slotsOut,
    };
  }

  /** True while any clone is copying - a code refresh must not interrupt one. */
  function hasActiveJobs() {
    return active.size > 0;
  }

  /**
   * Operator-only removal of a clone slot (the removeStaffClone console
   * command; deliberately not reachable from MCP or /agent). Refuses anything
   * that is not a staff clone, anything running, and any path that is not a
   * plain folder directly under servers/.
   */
  function removeClone(rawId) {
    const id = String(rawId).trim();
    if (!/^\d{1,9}$/.test(id) || !isSlotId(id)) return { ok: false, reason: `${id} is not a staff clone slot id.` };
    if (active.has(Number(id))) return { ok: false, reason: `Slot ${id} is being copied right now.` };
    const dir = `servers/${id}`;
    let st;
    try {
      st = fs.lstatSync(dir);
    } catch (e) {
      return { ok: false, reason: `Slot ${id} is empty.` };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: `servers/${id} is not a plain folder; left alone.` };
    let server;
    try {
      server = JSON.parse(fs.readFileSync(`${dir}/server.json`, "utf8"));
    } catch (e) {
      return { ok: false, reason: `servers/${id} has no readable server.json; left alone.` };
    }
    if (!slots.isStaffClone(server)) return { ok: false, reason: `servers/${id} is not a staff clone; left alone.` };
    const state = getState(id);
    if (state !== "false") return { ok: false, reason: `Clone ${id} is "${state}". Stop it first.` };
    fs.rmSync(dir, { recursive: true, force: true });
    scrubIntentRecords(id);
    return { ok: true, detail: `Removed staff clone ${id}.` };
  }

  return { peekFreeSlot, slotPlan, isSlotId, preflight, start, getJob, list, hasActiveJobs, removeClone, publicJob };
}

let shared = null;

/** The panel's own instance, wired to the real modules the first time it is asked for. */
function getDefault() {
  if (!shared) {
    const utils = require("./utils.js");
    shared = createStaffClone({
      getConfig: utils.getConfig,
      readJSON: utils.readJSON,
      writeJSON: utils.writeJSON,
      getState: (id) => require("./mc.js").getState(id),
      checkerIds: () => require("./modpackChecker.js").checkServerIds(),
      isSafeStartupFlags: require("./security/rce.js").isSafeStartupFlags,
    });
  }
  return shared;
}

module.exports = { createStaffClone, getDefault, EXCLUDED_TOP_LEVEL, STAGING_DIR, RECORDS_FILE };
