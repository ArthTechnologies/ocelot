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
  const items = await fs.readdir("./servers");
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

// Every backup file on disk across every server, for the global cap pass.
async function listAllBackups() {
  let serverDirs;
  try {
    serverDirs = await fs.readdir("./backups");
  } catch {
    return [];
  }
  const all = [];
  for (const serverId of serverDirs) {
    let files;
    try {
      files = await fs.readdir(`./backups/${serverId}`);
    } catch {
      continue;
    }
    for (const filename of files) {
      const timestamp = Number(filename.split(".")[0]);
      if (!Number.isFinite(timestamp)) continue;
      try {
        const stats = await fs.stat(`./backups/${serverId}/${filename}`);
        all.push({ serverId, filename, timestamp, size: stats.size });
      } catch {
        // Removed/unreadable between readdir and stat - skip it.
      }
    }
  }
  return all;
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
function planCapEviction(all, capBytes) {
  let totalSize = all.reduce((sum, b) => sum + b.size, 0);
  if (totalSize <= capBytes) return { toDelete: [], remainingSize: totalSize, overCap: false };

  const newestByServer = new Map();
  for (const b of all) {
    const current = newestByServer.get(b.serverId);
    if (!current || b.timestamp > current.timestamp) newestByServer.set(b.serverId, b);
  }

  const candidates = all
    .filter((b) => newestByServer.get(b.serverId) !== b && !b.inProgress)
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
async function enforceGlobalCap(capBytes = MAX_BACKUPS_BYTES) {
  const all = await listAllBackups();
  if (all.length === 0) return;

  const inProgressPaths = new Set(
    Object.entries(backupProgress)
      .filter(([, p]) => p.status === "in_progress")
      .map(([serverId, p]) => `${serverId}/${p.timestamp}.zip`)
  );
  for (const b of all) b.inProgress = inProgressPaths.has(`${b.serverId}/${b.filename}`);

  const { toDelete, remainingSize, overCap } = planCapEviction(all, capBytes);

  for (const b of toDelete) {
    try {
      await fs.rm(`./backups/${b.serverId}/${b.filename}`, { recursive: true, force: true });
      console.log(`Backup cap: removed ./backups/${b.serverId}/${b.filename} (${b.size} bytes) to stay under the ${capBytes}-byte node cap.`);
    } catch (err) {
      console.error(`Backup cap: failed to remove ./backups/${b.serverId}/${b.filename}:`, err.message);
    }
  }

  if (overCap) {
    console.error(`Backup cap: ./backups is still ${remainingSize} bytes (over the ${capBytes}-byte cap) after removing every backup that isn't a server's last remaining one or currently being written.`);
  }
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

    zip.on("close", async (code) => {
      console.log("backup " + serverId + " code is " + code);
      if (code === 0 || code === 12) {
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
        resolve();
      } else {
        if (backupProgress[serverId]) {
          backupProgress[serverId].status = "failed";
          backupProgress[serverId].error = `Zip failed with code ${code}`;
        }
        // A non-zero/non-12 exit can still leave a partial .zip on disk.
        // Clean it up so a failed backup doesn't silently eat disk space
        // forever and isn't counted by the cap/slot math as a real backup.
        // Awaited before reject so a caller observing the rejection never
        // sees the stale partial file still on disk.
        await fs.rm(`./backups/${serverId}/${timestamp}.zip`, { force: true }).catch(() => {});
        reject(new Error(`Zip failed with code ${code}`));
      }
    });

    zip.on("error", async (err) => {
      if (backupProgress[serverId]) {
        backupProgress[serverId].status = "failed";
        backupProgress[serverId].error = err.message;
      }
      await fs.rm(`./backups/${serverId}/${timestamp}.zip`, { force: true }).catch(() => {});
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
  const spaceAvailableOnSystem = await getSpaceAvailable();
  const backupsFolderSize = await getBackupsFolderSize();

  cycleState.total = serverIds.length;

  if (serverWorldsTotalSize === 0) {
    console.log("No server worlds found to back up.");
    return;
  }

  const backupSlots = computeBackupSlots(spaceAvailableOnSystem, backupsFolderSize, serverWorldsTotalSize);

  console.log("BACKUP SLOTS:", backupSlots);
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

      const backupFolder = await fs.readdir(`./backups/${serverId}`);

      if (backupFolder.length >= backupSlots) {
        // Clamped: backupSlots can go negative when the node is already
        // under the free-space reserve, which must not make us index past
        // the end of `sorted` or attempt to delete more files than exist.
        const amountToDelete = Math.min(backupFolder.length, Math.max(0, backupFolder.length - backupSlots));
        const sorted = backupFolder.sort();

        for (let j = 0; j < amountToDelete; j++) {
          await fs.rm(`./backups/${serverId}/${sorted[j]}`, {
            recursive: true,
            force: true,
          });
        }
      }
      console.log(`Attempting to zip server ${serverIds[i]}...`);
      const timestamp = Date.now();
      try {
        await runZip(serverId, timestamp);
      } catch (err) {
        console.error(`Error backing up server ${serverId}:`, err.message);
      }
      try {
        await enforceGlobalCap();
      } catch (err) {
        console.error("Error enforcing backup cap:", err.message);
      }
    } finally {
      reservedServers.delete(key);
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

    const backupFolder = await fs.readdir(`./backups/${serverId}`);

    // Get space available and world size for this specific server
    const worldSize = await getWorldTotalSize(serverId);
    const spaceAvailable = await getSpaceAvailable();
    const backupsFolderSize = await getBackupsFolderSize();

    const backupSlots = computeBackupSlots(spaceAvailable, backupsFolderSize, worldSize);

    // Delete old backups if necessary
    if (backupFolder.length >= backupSlots) {
      const amountToDelete = Math.min(backupFolder.length, Math.max(0, backupFolder.length - backupSlots + 1));
      const sorted = backupFolder.sort();

      for (let j = 0; j < amountToDelete; j++) {
        await fs.rm(`./backups/${serverId}/${sorted[j]}`, {
          recursive: true,
          force: true,
        });
      }
    }

    const timestamp = Date.now();
    try {
      await runZip(serverId, timestamp);
    } catch (err) {
      console.error(`Error backing up server ${serverId}:`, err.message);
      throw err;
    }

    try {
      await enforceGlobalCap();
    } catch (err) {
      console.error("Error enforcing backup cap:", err.message);
    }
  } finally {
    reservedServers.delete(key);
  }
}

async function getWorldTotalSize(serverId) {
  try {
    const id = security.assertNumericId(serverId, "serverId");
    const size = await commands.getFolderDiskUsage(`servers/${id}/world`);
    return size || 1024 * 1024; // Default to 1MB if empty
  } catch (err) {
    console.error(`Error getting world size for server ${serverId}:`, err.message);
    return 1024 * 1024; // Default to 1MB
  }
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
  planCapEviction,
  enforceGlobalCap,
};
