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

    zip.on("close", (code) => {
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
        reject(new Error(`Zip failed with code ${code}`));
        if (backupProgress[serverId]) {
          backupProgress[serverId].status = "failed";
          backupProgress[serverId].error = `Zip failed with code ${code}`;
        }
      }
    });

    zip.on("error", (err) => {
      if (backupProgress[serverId]) {
        backupProgress[serverId].status = "failed";
        backupProgress[serverId].error = err.message;
      }
      reject(err);
    });
  });
}

async function cycle() {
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

  const backupSlots = Math.floor(
    (spaceAvailableOnSystem - 10 * 1024 * 1024 * 1024 + backupsFolderSize) /
      serverWorldsTotalSize
  );

  console.log("BACKUP SLOTS:", backupSlots);
  console.log("Running backup cycle...");

  for (let i = 0; i < serverIds.length; i++) {
    console.log(`Attempting to backup server ${serverIds[i]}...`);
    const serverId = serverIds[i];
    cycleState.index = i + 1;
    cycleState.current = serverId;
    await fs.mkdir(`./backups/${serverId}`, { recursive: true });

    const backupFolder = await fs.readdir(`./backups/${serverId}`);

    if (backupFolder.length >= backupSlots) {
      const amountToDelete = backupFolder.length - backupSlots;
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

  const backupSlots = Math.floor(
    (spaceAvailable - 10 * 1024 * 1024 * 1024 + backupsFolderSize) / worldSize
  );

  // Delete old backups if necessary
  if (backupFolder.length >= backupSlots) {
    const amountToDelete = backupFolder.length - backupSlots + 1;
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
};
