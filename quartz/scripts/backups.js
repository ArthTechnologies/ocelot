const { spawn } = require("child_process");
const fs = require("fs").promises;
const security = require("./security/rce.js");
const commands = require("./commands.js");

const servers = [];

// Backup progress tracking
const backupState = require("./backupState.js");
const { isIsolatedSlot } = require("./staffCloneSlots.js");
const backupProgress = backupState.progress;

// Whole-cycle state, so `backupsProgress` in the console can report where the
// run is up to and not just the server currently being zipped.
let cycleState = { running: false, startedAt: null, index: 0, total: 0, current: null };

// Per-server-id reservation set shared between the scheduled cycle and manual
// single-server backups, so the two paths can never zip the same server at
// once. Set synchronously (no awaits between check and set) to close the race
// that checking `backupProgress[id].status` alone would leave open, since
// that flag is only set inside `runZip` after several awaited disk reads.
const reservedServers = new Set();

// Units are bytes throughout this file (matching `commands.js`'s disk helpers).
// RESERVE_FREE_BYTES: scheduled/manual backups both aim to leave this much
// disk free on the node; the existing per-server "how many backups can I
// keep" slot math subtracts it before dividing by world size.
// MAX_BACKUPS_BYTES: a hard cap on the real total size of ./backups for the
// whole node, enforced after every backup regardless of how much free space
// the slot math thinks is available. This also cleans up a node that already
// had more than this much backup data before this limit existed - the
// enforcement reads real current disk state each time, it doesn't rely on
// anything being newly created.
const RESERVE_FREE_BYTES = 100 * 1024 * 1024 * 1024; // 100 GB
const MAX_BACKUPS_BYTES = 1024 * 1024 * 1024 * 1024; // 1 TB

(async () => {
  try {
    await fs.access("./backups");
  } catch {
    await fs.mkdir("./backups");
  }
})();

async function getServerIds() {
  let items;
  try {
    items = await fs.readdir("./servers");
  } catch (err) {
    // Matches getWorldsTotalSize()'s own handling of the same directory: a
    // missing/unreadable ./servers is "no servers to back up," not a reason
    // to crash the whole cycle (which would also skip reconciling the
    // global cap, and - since cycle()'s caller never awaits it - surface as
    // an unhandled rejection instead of a logged, recoverable error).
    console.error("Error listing servers:", err.message);
    return [];
  }
  const numeric = items.filter((x) => !isNaN(x));

  // The modpack checker boots throwaway servers in a reserved slot. Backing
  // one of those up would burn disk on a world that's deleted minutes later.
  // Staff clones are copies of a customer server that backups already cover at
  // its own id - a second full copy of every clone every six hours is waste.
  const ids = [];
  for (const item of numeric) {
    try {
      const raw = await fs.readFile(`./servers/${item}/server.json`, "utf8");
      if (isIsolatedSlot(JSON.parse(raw))) continue;
    } catch (err) {
      // No/unreadable server.json — treat it as a normal server, as before.
    }
    ids.push(parseInt(item));
  }
  return ids;
}

async function getWorldsTotalSize() {
  try {
    const entries = await fs.readdir("./servers");
    const worldPaths = [];
    for (const entry of entries) {
      const worldPath = `servers/${entry}/world`;
      try {
        await fs.access(worldPath);
        worldPaths.push(worldPath);
      } catch {
        // no world folder for this entry
      }
    }
    return await commands.getFolderDiskUsage(worldPaths);
  } catch (err) {
    console.error("Error getting total world size:", err.message);
    return 0;
  }
}

async function getSpaceAvailable() {
  return commands.getDiskSpaceAvailable("/");
}

async function getBackupsFolderSize() {
  return commands.getFolderDiskUsage("backups");
}

// How many backups (of the given world size) fit while keeping
// RESERVE_FREE_BYTES free, given real current disk state. Shared by the
// scheduled cycle (fleet-wide world size, used as a per-server slot count -
// pre-existing approximation, unchanged by this PR) and manual single-server
// backups (that one server's world size).
function computeBackupSlots(spaceAvailableBytes, backupsFolderSizeBytes, worldSizeBytes) {
  if (!(worldSizeBytes > 0)) return 0;
  return Math.floor((spaceAvailableBytes - RESERVE_FREE_BYTES + backupsFolderSizeBytes) / worldSizeBytes);
}

// In-flight reservation: bytes "promised" to a backup that is currently
// writing but hasn't finished (or failed/been cleaned up) yet. A `df` read
// taken while that backup is in progress doesn't know those bytes are
// coming - without this, two admissions decided back-to-back could both
// read the same real free space and both be let through, together writing
// more than the node actually has room for. Subtracted from every
// admission's budget; incremented on admission, decremented on release.
let reservedInFlightBytes = 0;

// Every function that decides what to delete from ./backups - per-server
// admission trimming, the global cap pass, and post-success pruning - reads
// the real directory listing and acts on it. Each one individually always
// protects a server's last backup *against its own view*, but two of them
// running at once can each hold a different, now-stale view of what the
// "last" one even is (one's in-flight deletion isn't visible to the other's
// snapshot), which can compound into deleting more than intended. Running
// every one of them through this single queue means only one is ever
// deciding-and-deleting at a time, so each one's view of the directory is
// always the true current state, not a stale snapshot racing another
// decision-maker. This does NOT serialize the zips themselves (`runZip`
// never touches this queue), only these deletion-decision phases, which are
// comparatively quick.
let backupMutationQueue = Promise.resolve();
function withBackupMutationLock(fn) {
  const run = backupMutationQueue.then(fn, fn);
  backupMutationQueue = run.then(
    () => {},
    () => {}
  );
  return run;
}

function admitBackup(serverId, worldSizeBytes) {
  return withBackupMutationLock(() => admitBackupUnserialized(serverId, worldSizeBytes));
}

// Decides whether this one server's backup of `worldSizeBytes` can start
// right now without real free disk space dropping below RESERVE_FREE_BYTES,
// using a fresh `df` read (never a stale/assumed figure), and if it can't
// yet, deletes this server's own oldest backups one at a time - never its
// single most recent one - re-measuring real free space fresh after each
// deletion, until it either fits or nothing more of this server's own data
// can safely be removed.
//
// Deliberately credits only *this server's own* backups as reclaimable:
// unlike the old (buggy) approach, it never assumes space will become free
// just because the node-wide ./backups folder is large, since nothing here
// ever deletes another server's backups to make room for this one. (The
// global 1TB cap is what reclaims space from *other* servers' old backups;
// callers run `enforceGlobalCap()` unconditionally after every attempt,
// whether this admission succeeds, fails, or is refused, specifically so a
// node that's over cap still gets reconciled even on a cycle where every
// backup was skipped.) A failed real measurement - which commands.js
// reports as 0 bytes - conservatively reads as "no free space" here too.
async function admitBackupUnserialized(serverId, worldSizeBytes) {
  const deleted = [];
  let backupFolder = (await fs.readdir(`./backups/${serverId}`)).sort();

  while (true) {
    const realFree = await getSpaceAvailable();
    if (realFree === 0) {
      // commands.js reports exactly 0 both for "really zero bytes free" and
      // for a failed `df` call - the two are indistinguishable here. Either
      // way this is not a reading we can trust enough to start deleting this
      // server's own existing backups on the strength of it; refuse outright
      // instead, leaving everything on disk untouched.
      return {
        allowed: false,
        deleted,
        shortfallBytes: worldSizeBytes + RESERVE_FREE_BYTES + reservedInFlightBytes,
        measurementFailed: true,
      };
    }
    const budget = realFree - RESERVE_FREE_BYTES - reservedInFlightBytes;
    if (budget >= worldSizeBytes) {
      reservedInFlightBytes += worldSizeBytes;
      let released = false;
      return {
        allowed: true,
        deleted,
        // Callers must call this exactly once, success or failure, as soon
        // as the zip finishes (or is never started), so the next
        // admission's budget check sees accurate real-world headroom.
        release() {
          if (released) return;
          released = true;
          reservedInFlightBytes -= worldSizeBytes;
        },
      };
    }

    if (backupFolder.length <= 1) {
      // Nothing left we're willing to delete (this server's single most
      // recent backup is never touched here) - the shortfall can't be made
      // up from this server's own data.
      return { allowed: false, deleted, shortfallBytes: worldSizeBytes - budget };
    }

    const oldest = backupFolder[0];
    try {
      await fs.rm(`./backups/${serverId}/${oldest}`, { recursive: true, force: true });
    } catch (err) {
      console.error(`Error deleting old backup ./backups/${serverId}/${oldest} during admission:`, err.message);
      // Can't verify real space was actually freed - stop trying rather
      // than keep assuming deletions are succeeding.
      return { allowed: false, deleted, shortfallBytes: worldSizeBytes - budget };
    }
    backupFolder = backupFolder.slice(1);
    deleted.push(oldest);
    // Loop back and re-read real free space fresh - never just add up the
    // deleted file's stat size - before deciding whether it's now enough.
  }
}

// After a new backup succeeds, trims a server's backups down to
// `backupSlots` total (now including the one just written). This is a
// long-term retention *target*, not a safety check - `admitBackup` above is
// what actually guards real disk space - so using the approximate
// pre-existing `computeBackupSlots` figure here (which may be stale by the
// time the zip finishes) is fine; this only ever deletes older files, never
// the one just created.
async function pruneAfterSuccess(serverId, backupSlots) {
  const files = (await fs.readdir(`./backups/${serverId}`)).sort();
  const amountToDelete = Math.max(0, files.length - Math.max(backupSlots, 1));
  for (let j = 0; j < amountToDelete; j++) {
    try {
      await fs.rm(`./backups/${serverId}/${files[j]}`, { recursive: true, force: true });
    } catch (err) {
      console.error(`Error pruning old backup ./backups/${serverId}/${files[j]}:`, err.message);
    }
  }
}

// Every backup file on disk across every server, for the global cap pass.
// Returns { entries, incomplete, unaccountedBytes }: `incomplete` is true if
// any directory or file genuinely couldn't be read (as opposed to having
// vanished between readdir and stat, which just means it's not there to
// count) - the caller must not trust totalSize/cap-met conclusions built from
// an incomplete listing. `unaccountedBytes` is the real on-disk size of
// files that exist but aren't one of our own "<timestamp>.zip" backups (e.g.
// a stray leftover) - we don't know what they are well enough to ever evict
// them, but their bytes are real and must still count against the cap, or
// the cap check would under-report how full the node actually is and could
// silently stay over cap forever.
async function listAllBackups() {
  let serverDirs;
  try {
    serverDirs = await fs.readdir("./backups");
  } catch (err) {
    console.error("Error listing ./backups:", err.message);
    return { entries: [], incomplete: true, unaccountedBytes: 0 };
  }
  const entries = [];
  let incomplete = false;
  let unaccountedBytes = 0;
  for (const serverId of serverDirs) {
    let files;
    try {
      files = await fs.readdir(`./backups/${serverId}`);
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.error(`Error listing ./backups/${serverId}:`, err.message);
        incomplete = true;
      }
      continue;
    }
    for (const filename of files) {
      const timestamp = Number(filename.split(".")[0]);
      let stats;
      try {
        stats = await fs.stat(`./backups/${serverId}/${filename}`);
      } catch (err) {
        if (err.code !== "ENOENT") {
          console.error(`Error reading ./backups/${serverId}/${filename}:`, err.message);
          incomplete = true;
        }
        continue;
      }
      if (!Number.isFinite(timestamp)) {
        unaccountedBytes += stats.size;
        continue;
      }
      entries.push({ serverId, filename, timestamp, size: stats.size });
    }
  }
  return { entries, incomplete, unaccountedBytes };
}

// Pure planning step for the global cap, kept separate from disk I/O so it's
// directly testable with synthetic data. `all` is a list of
// { serverId, filename, timestamp, size, inProgress }. Returns which entries
// to delete and whether the cap can actually be met.
//
// Retention/safety rules while planning what to evict:
//  - Evicts the globally oldest backups first (across all servers), not just
//    the oldest for one server, since the cap is per-node, not per-server.
//  - Never evicts a server's single most recent backup - a customer always
//    keeps at least one backup even if the node is over the cap for other
//    servers' sake. If the cap can't be met without doing that, `overCap`
//    comes back true instead.
//  - Never evicts a backup still being written (`inProgress: true`), since
//    its on-disk size isn't final yet and removing the directory entry out
//    from under a running `zip` process would silently lose that backup
//    without `zip` reporting any error.
// `baselineBytes` folds in real on-disk bytes that aren't evictable
// candidates in `all` (e.g. listAllBackups's unaccountedBytes) so a node
// that's only over cap because of those bytes is still correctly reported
// as over cap, rather than looking fine because the known backups alone fit.
function planCapEviction(all, capBytes, baselineBytes = 0) {
  let totalSize = baselineBytes + all.reduce((sum, b) => sum + b.size, 0);
  if (totalSize <= capBytes) return { toDelete: [], remainingSize: totalSize, overCap: false };

  // "Newest" for the "always keep a server's last backup" rule must mean the
  // newest *completed* backup. An in-progress file is separately protected
  // below (it's not evictable), but it isn't a usable backup yet - treating
  // it as "the one we keep" would let the last real completed backup get
  // evicted while the replacement is still being written, and might still
  // fail, leaving the server with zero usable backups.
  const newestCompletedByServer = new Map();
  for (const b of all) {
    if (b.inProgress) continue;
    const current = newestCompletedByServer.get(b.serverId);
    if (!current || b.timestamp > current.timestamp) newestCompletedByServer.set(b.serverId, b);
  }

  const candidates = all
    .filter((b) => !b.inProgress && newestCompletedByServer.get(b.serverId) !== b)
    .sort((a, b) => a.timestamp - b.timestamp);

  const toDelete = [];
  for (const b of candidates) {
    if (totalSize <= capBytes) break;
    toDelete.push(b);
    totalSize -= b.size;
  }
  return { toDelete, remainingSize: totalSize, overCap: totalSize > capBytes };
}

// Hard per-node cap on the real total size of ./backups, independent of how
// much free disk space there is. Runs after every backup (scheduled or
// manual), so a node that already had more backup data than this cap before
// it existed gets pruned down starting with its very next backup (at most
// 6h away via the schedule, or immediately on a manual trigger) rather than
// needing a special one-time migration. `capBytes` defaults to
// MAX_BACKUPS_BYTES; tests pass a small override so they can exercise this
// against real (tiny) fixture files instead of needing terabytes of data.
async function enforceGlobalCapUnserialized(capBytes = MAX_BACKUPS_BYTES) {
  const { entries: all, incomplete, unaccountedBytes } = await listAllBackups();
  if (incomplete) {
    // Some directory or file under ./backups genuinely couldn't be read, so
    // the total this pass would compute is not truthful - acting on it
    // (concluding the cap is met, or picking what to evict based on a
    // partial view) could be wrong in either direction. Skip this cycle
    // rather than prune based on an inventory we know is incomplete; the
    // next cycle tries again with a fresh listing.
    console.error("Backup cap: ./backups inventory is incomplete this cycle (see above) - skipping cap enforcement rather than acting on an unreliable total.");
    return;
  }
  if (all.length === 0 && unaccountedBytes === 0) return;

  const inProgressPaths = new Set(
    Object.entries(backupProgress)
      .filter(([, p]) => p.status === "in_progress")
      .map(([serverId, p]) => `${serverId}/${p.timestamp}.zip`)
  );
  for (const b of all) b.inProgress = inProgressPaths.has(`${b.serverId}/${b.filename}`);

  const { toDelete } = planCapEviction(all, capBytes, unaccountedBytes);

  // planCapEviction's own remainingSize/overCap are optimistic - they assume
  // every planned deletion below actually succeeds. Track the real total as
  // deletions actually happen, so a failed fs.rm (e.g. a permissions error
  // or the file vanishing) is reflected in what we report rather than
  // silently trusting the plan.
  let actualRemainingSize = unaccountedBytes + all.reduce((sum, b) => sum + b.size, 0);

  for (const b of toDelete) {
    try {
      await fs.rm(`./backups/${b.serverId}/${b.filename}`, { recursive: true, force: true });
      actualRemainingSize -= b.size;
      console.log(`Backup cap: removed ./backups/${b.serverId}/${b.filename} (${b.size} bytes) to stay under the ${capBytes}-byte node cap.`);
    } catch (err) {
      // Deletion failed, so these bytes are still really on disk - leave
      // actualRemainingSize as-is rather than subtracting them anyway.
      console.error(`Backup cap: failed to remove ./backups/${b.serverId}/${b.filename}:`, err.message);
    }
  }

  if (actualRemainingSize > capBytes) {
    console.error(
      `Backup cap: ./backups is still ${actualRemainingSize} bytes (over the ${capBytes}-byte cap) after removing every backup that isn't a server's last remaining one or currently being written, or that could actually be deleted.` +
        (unaccountedBytes > 0 ? ` (${unaccountedBytes} of those bytes are in files this code doesn't recognize as backups and won't delete.)` : "")
    );
  }
}

// The scheduled cycle and a manual backup for a *different* server can each
// finish their own zip and call this around the same time; admission and
// post-success pruning can also be deciding what to delete concurrently.
// All of them go through the single `backupMutationQueue` (see
// `withBackupMutationLock` above) rather than a cap-only queue, so a cap
// pass's view of the directory can never be stale relative to an admission
// or pruning decision happening "at the same time," and vice versa.
function enforceGlobalCap(capBytes = MAX_BACKUPS_BYTES) {
  return withBackupMutationLock(() => enforceGlobalCapUnserialized(capBytes));
}

async function getWorldFileCount(serverId) {
  try {
    // serverId is asserted numeric before it's ever handed to a shell -
    // find/wc run without a shell at all via execFileAsync, so this is safe
    // even if that assertion is ever the only guard between here and a
    // request handler.
    const id = security.assertNumericId(serverId, "serverId");
    const { stdout } = await security.execFileAsync("find", [`./servers/${id}/world`, "-type", "f"]);
    return stdout.split("\n").filter((line) => line.trim().length > 0).length;
  } catch (err) {
    console.error("Error counting files:", err.message);
    return 0;
  }
}

async function runZip(serverId, timestamp) {
 
  return new Promise(async (resolve, reject) => {
    console.log(`Starting backup for server ${serverId}...`);

    // Get total file count for progress calculation
    const totalFiles = await getWorldFileCount(serverId);
    let filesProcessed = 0;

    backupProgress[serverId] = {
      status: "in_progress",
      progress: 0,
      startTime: Date.now(),
      timestamp: timestamp,
      totalFiles: totalFiles,
      filesProcessed: 0,
    };

    const zip = spawn("zip", [
      "-r",
      `./backups/${serverId}/${timestamp}.zip`,
      `./servers/${serverId}/world`,
    ]);
    console.log("-r",
      `./backups/${serverId}/${timestamp}.zip`,
      `./servers/${serverId}/world`);

    // Monitor stdout for file additions
    if (zip.stdout) {
      const readline = require("readline");
      const rl = readline.createInterface({
        input: zip.stdout,
        crlfDelay: Infinity,
      });

      rl.on("line", (line) => {
        // zip outputs lines like "  adding: servers/123/world/file.dat (stored 0%)"
        if (line.includes("adding:")) {
          filesProcessed++;
          if (backupProgress[serverId] && totalFiles > 0) {
            backupProgress[serverId].filesProcessed = filesProcessed;
            backupProgress[serverId].progress = Math.min(
              Math.round((filesProcessed / totalFiles) * 100),
              99
            );
          }
        }
      });

      rl.on("close", () => {
        // stdout closed
      });
    }

    const outputPath = `./backups/${serverId}/${timestamp}.zip`;

    zip.on("close", async (code) => {
      console.log("backup " + serverId + " code is " + code);
      if (code === 12) {
        // Exit 12 ("nothing to do") never writes or touches outputPath at
        // all in this run - confirmed empirically: if outputPath already
        // holds something (a stale leftover, a pathological timestamp
        // collision), a code-12 zip leaves it byte-for-byte untouched. So
        // a `stat`/size check here can't tell "this run produced a real
        // backup" from "something unrelated already happened to sit at
        // this exact path" - trusting it (as a prior version of this code
        // did) let a stale file masquerade as a fresh success and get
        // pruning run on its behalf. Treat code 12 as "nothing to back up"
        // unconditionally, regardless of what (if anything) is at
        // outputPath, and never prune on it.
        console.log(`Nothing to back up for server ${serverId} (no world data found); not creating or counting a backup.`);
        if (backupProgress[serverId]) {
          backupProgress[serverId].status = "skipped";
          backupProgress[serverId].error = "Nothing to back up (no world data found)";
          setTimeout(() => {
            delete backupProgress[serverId];
          }, 10000);
        }
        // Only clean up a 0-byte file - that can never be a legitimate
        // previous backup. Leave anything else at outputPath alone rather
        // than risk deleting a real backup just because this no-op attempt
        // happened to share its path.
        try {
          const stats = await fs.stat(outputPath);
          if (stats.size === 0) {
            await fs.rm(outputPath, { force: true }).catch(() => {});
          }
        } catch {
          // Doesn't exist - the normal case.
        }
        resolve(false);
        return;
      }

      if (code === 0) {
        // A genuinely empty-but-present world folder still produces a
        // small non-zero-size archive (zip stores the directory entry
        // itself), so a real, non-empty file on disk is the expected
        // outcome here. But existence and size alone can't tell a complete
        // archive apart from one truncated mid-write (process killed, disk
        // full) that still landed on disk with nonzero bytes - verify the
        // archive actually opens and its contents check out before
        // trusting it enough to let callers prune older backups on its
        // behalf.
        let stats = null;
        try {
          stats = await fs.stat(outputPath);
        } catch {
          // Missing despite a reported success - anomalous, handled below.
        }
        if (stats && stats.size > 0) {
          let integrityOk = false;
          try {
            await security.execFileAsync("unzip", ["-t", outputPath]);
            integrityOk = true;
          } catch (err) {
            console.error(`Backup archive for server ${serverId} failed integrity check:`, err.message);
          }
          if (integrityOk) {
            console.log(`Successfully backed up server ${serverId}`);
            if (backupProgress[serverId]) {
              backupProgress[serverId].status = "completed";
              backupProgress[serverId].progress = 100;
              backupProgress[serverId].completedTime = Date.now();
              // Keep progress for 10 seconds then clear
              setTimeout(() => {
                delete backupProgress[serverId];
              }, 10000);
            }
            resolve(true);
            return;
          }
          // Corrupt despite a reported success - fail closed rather than
          // silently treating it as "nothing to back up": this run did
          // write something, just not a usable backup, so older backups
          // must be preserved and the caller needs to see a failure, not a
          // benign no-op.
          if (backupProgress[serverId]) {
            backupProgress[serverId].status = "failed";
            backupProgress[serverId].error = "Backup archive failed integrity check";
          }
          await fs.rm(outputPath, { force: true }).catch(() => {});
          reject(new Error(`Backup archive for server ${serverId} failed integrity check`));
          return;
        }
        // zip reported success but left nothing usable on disk - shouldn't
        // happen in practice, but fail closed rather than silently
        // resolving as a benign no-op for a backup that doesn't exist.
        if (backupProgress[serverId]) {
          backupProgress[serverId].status = "failed";
          backupProgress[serverId].error = "Zip reported success but produced no archive";
        }
        await fs.rm(outputPath, { force: true }).catch(() => {});
        reject(new Error(`Zip reported success for server ${serverId} but produced no archive`));
        return;
      }

      if (backupProgress[serverId]) {
        backupProgress[serverId].status = "failed";
        backupProgress[serverId].error = `Zip failed with code ${code}`;
      }
      // A non-zero/non-12 exit can still leave a partial .zip on disk.
      // Clean it up so a failed backup doesn't silently eat disk space
      // forever and isn't counted by the cap/slot math as a real backup.
      // Awaited before reject so a caller observing the rejection never
      // sees the stale partial file still on disk.
      await fs.rm(outputPath, { force: true }).catch(() => {});
      reject(new Error(`Zip failed with code ${code}`));
    });

    zip.on("error", async (err) => {
      if (backupProgress[serverId]) {
        backupProgress[serverId].status = "failed";
        backupProgress[serverId].error = err.message;
      }
      await fs.rm(outputPath, { force: true }).catch(() => {});
      reject(err);
    });
  });
}

async function cycle() {
  // Guard against overlapping cycles: a manual "backup" trigger landing while
  // a scheduled cycle is still running (or two triggers in a row) used to
  // just reset cycleState and run a second runCycle() concurrently with the
  // first, racing on the same backupProgress/backups folders.
  if (cycleState.running) {
    console.log("Backup cycle already running; skipping overlapping trigger.");
    return;
  }
  cycleState = { running: true, startedAt: Date.now(), index: 0, total: 0, current: null };
  try {
    await runCycle();
  } finally {
    cycleState.running = false;
    cycleState.current = null;
  }
}

async function runCycle() {
  const serverIds = await getServerIds();
  const serverWorldsTotalSize = await getWorldsTotalSize();

  cycleState.total = serverIds.length;

  if (serverWorldsTotalSize === 0) {
    console.log("No server worlds found to back up.");
    // Still unconditional, matching the per-server loop below: a node that's
    // already over the 1TB cap must get reconciled even on a cycle where
    // there was nothing (or nothing measurable) to back up at all.
    try {
      await enforceGlobalCap();
    } catch (err) {
      console.error("Error enforcing backup cap:", err.message);
    }
    return;
  }

  console.log("Running backup cycle...");

  for (let i = 0; i < serverIds.length; i++) {
    const serverId = serverIds[i];
    cycleState.index = i + 1;
    cycleState.current = serverId;

    const key = String(serverId);
    if (reservedServers.has(key)) {
      console.log(`Skipping server ${serverId}: a manual backup is already running for it.`);
      continue;
    }
    reservedServers.add(key);

    try {
      console.log(`Attempting to backup server ${serverIds[i]}...`);
      await fs.mkdir(`./backups/${serverId}`, { recursive: true });

      // Checked upfront, before admission: admitBackup can delete this
      // server's own older backups to make room for the write it expects to
      // follow. If there's no world folder at all, that write is never
      // going to happen (zip would just exit 12, nothing to do) - skip
      // before spending any of this server's real backup history on room
      // for a backup that can't be created, matching getWorldsTotalSize's
      // own treatment of a missing world folder as "nothing to back up."
      try {
        await fs.access(`./servers/${serverId}/world`);
      } catch {
        console.log(`Skipping backup for server ${serverId}: no world data found.`);
        continue;
      }

      // serverWorldsTotalSize is the whole fleet's worlds, used here as a
      // stand-in for this one server's own world size - pre-existing
      // approximation, unchanged by this fix (the scheduled cycle doesn't
      // track per-server world size). It only ever makes admission *more*
      // conservative than necessary, never less.
      const worldSizeEstimate = serverWorldsTotalSize;

      // computeBackupSlots here is only an approximate long-term retention
      // *target* for pruneAfterSuccess, not a safety check - admitBackup
      // below is what actually guards real disk space.
      const spaceAvailableForTarget = await getSpaceAvailable();
      const backupsFolderSizeForTarget = await getBackupsFolderSize();
      const backupSlots = computeBackupSlots(spaceAvailableForTarget, backupsFolderSizeForTarget, worldSizeEstimate);

      const admission = await admitBackup(serverId, worldSizeEstimate);
      if (!admission.allowed) {
        console.log(
          `Skipping backup for server ${serverId}: starting it would leave real free disk space below the ${RESERVE_FREE_BYTES}-byte reserve (short by ${admission.shortfallBytes} bytes), even after deleting every backup of this server except its last.`
        );
        continue;
      }

      console.log(`Attempting to zip server ${serverIds[i]}...`);
      const timestamp = Date.now();
      try {
        const backedUp = await runZip(serverId, timestamp);
        if (backedUp) {
          await withBackupMutationLock(() => pruneAfterSuccess(serverId, backupSlots));
        }
      } catch (err) {
        console.error(`Error backing up server ${serverId}:`, err.message);
      } finally {
        admission.release();
      }
    } finally {
      reservedServers.delete(key);
      // Unconditional: runs whether this server's backup was skipped
      // (admission refused), failed, or succeeded, so a node that's already
      // over the 1TB cap still gets reconciled even on a cycle where every
      // single backup attempt was skipped.
      try {
        await enforceGlobalCap();
      } catch (err) {
        console.error("Error enforcing backup cap:", err.message);
      }
    }
  }
}

function scheduleCycleAtUTC(hoursArray) {
  const now = new Date();
  const nowUTC = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      now.getUTCHours(),
      now.getUTCMinutes(),
      now.getUTCSeconds(),
      now.getUTCMilliseconds()
    )
  );

  const nextTimes = hoursArray.map((h) => {
    const target = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h)
    );
    if (target <= nowUTC) {
      target.setUTCDate(target.getUTCDate() + 1);
    }
    return target - nowUTC;
  });

  const millisTillNext = Math.min(...nextTimes);

  setTimeout(() => {
    cycle();
    setInterval(cycle, 6 * 60 * 60 * 1000);
  }, millisTillNext);
}

scheduleCycleAtUTC([0, 6, 12, 18]);

let allSlots = [];
async function getBackupSlots(serverId) {
  const serverFolder = await fs.readdir(`./backups/${serverId}`);
  let backupSlots = [];
  for (let i = 0; i < serverFolder.length; i++) {
    const filename = serverFolder[i];
    const timestampStr = filename.split(".")[0];
    const timestamp = Number(timestampStr);

    const stats = await fs.stat(`./backups/${serverId}/${filename}`);
    backupSlots.push({
      id: serverId,
      timestamp: timestamp,
      size: stats.size,
      key: security.getFileAccessKey(serverId),
    });
  }
  backupSlots.sort((a, b) => a.timestamp - b.timestamp);
  allSlots[serverId] = backupSlots;

  return backupSlots;
}

async function backupSingleServer(serverId) {
  const key = String(serverId);
  // Reserve synchronously (no awaits before this point) so a second manual
  // trigger, or the scheduled cycle reaching this same server, can't start
  // zipping it at the same time.
  if (reservedServers.has(key)) {
    throw new Error(`A backup is already in progress for server ${serverId}.`);
  }
  reservedServers.add(key);

  try {
    console.log(`Starting backup for single server ${serverId}...`);

    const serverDir = `./servers/${serverId}`;

    // Check if server directory exists
    try {
      await fs.access(serverDir);
    } catch {
      throw new Error(`Server directory ${serverDir} not found`);
    }

    // Create backup folder
    await fs.mkdir(`./backups/${serverId}`, { recursive: true });

    // Get space available and world size for this specific server
    const worldSize = await getWorldTotalSize(serverId);

    // computeBackupSlots here is only an approximate long-term retention
    // *target* for pruneAfterSuccess, not a safety check - admitBackup
    // below is what actually guards real disk space.
    const spaceAvailableForTarget = await getSpaceAvailable();
    const backupsFolderSizeForTarget = await getBackupsFolderSize();
    const backupSlots = computeBackupSlots(spaceAvailableForTarget, backupsFolderSizeForTarget, worldSize);

    // Refuse to start rather than risk running the node below the reserve -
    // deletes only this server's own old backups (never its last one) and
    // checks against fresh real free-space measurements.
    const admission = await admitBackup(serverId, worldSize);
    if (!admission.allowed) {
      throw new Error(
        `Not enough real free disk space to safely back up server ${serverId} while keeping the ${RESERVE_FREE_BYTES}-byte reserve free (short by ${admission.shortfallBytes} bytes), even after deleting every backup of this server except its last.`
      );
    }

    const timestamp = Date.now();
    let backedUp;
    try {
      backedUp = await runZip(serverId, timestamp);
    } catch (err) {
      console.error(`Error backing up server ${serverId}:`, err.message);
      throw err;
    } finally {
      admission.release();
    }
    // getWorldTotalSize above already refuses when it can't measure a
    // reliable world size, so this should be unreachable in practice - kept
    // as a safety net rather than silently reporting success (and pruning
    // older backups) for a manual backup request that produced nothing.
    if (!backedUp) {
      throw new Error(`Nothing to back up for server ${serverId} (no world data found).`);
    }
    await withBackupMutationLock(() => pruneAfterSuccess(serverId, backupSlots));
  } finally {
    reservedServers.delete(key);
    // Unconditional: runs whether admission was refused, the zip failed, or
    // it succeeded, so a node that's already over the 1TB cap still gets
    // reconciled even when this manual backup never started.
    try {
      await enforceGlobalCap();
    } catch (err) {
      console.error("Error enforcing backup cap:", err.message);
    }
  }
}

async function getWorldTotalSize(serverId) {
  const id = security.assertNumericId(serverId, "serverId");
  const size = await commands.getFolderDiskUsage(`servers/${id}/world`);
  if (!(size > 0)) {
    // commands.js reports exactly 0 both for "the measurement failed" and
    // for "the world folder is genuinely empty" - indistinguishable here.
    // Guessing a small size (as this used to do) risks admitting a backup
    // that real disk space can't actually fit; refuse instead and let the
    // caller's outer try/finally (which unconditionally reconciles the
    // global cap) handle it, rather than silently proceeding on a number we
    // don't trust.
    throw new Error(
      `Could not measure a reliable world size for server ${serverId} (reported 0 bytes) - refusing to back it up without a reliable size.`
    );
  }
  return size;
}

function triggerBackupCycle() {
  cycle();
}

function getBackupProgress(serverId) {
  return backupProgress[serverId] || null;
}

// Everything currently backing up, plus where the cycle is up to.
function getProgressSummary() {
  return {
    cycle: { ...cycleState },
    servers: Object.entries(backupProgress).map(([serverId, p]) => ({ serverId, ...p })),
  };
}

module.exports = {
  getBackupSlots,
  triggerBackupCycle,
  getBackupProgress,
  getProgressSummary,
  backupSingleServer,
  // Exported for tests; also documents the exact limit units/behavior.
  RESERVE_FREE_BYTES,
  MAX_BACKUPS_BYTES,
  computeBackupSlots,
  admitBackup,
  planCapEviction,
  enforceGlobalCap,
};
