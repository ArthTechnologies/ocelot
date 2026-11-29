const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const { EventEmitter } = require('events');

const root = path.resolve(__dirname, '..');
const quiet = { log() {}, error() {}, warn() {} };
const GB = 1024 * 1024 * 1024;

// A fake `zip` process: each call to spawn() consumes the next queued
// outcome ({ code } or { error }), optionally writing a placeholder file at
// the target zip path first (to simulate a partial file a failed zip would
// leave behind), then emits close/error on the next tick (or after `delayMs`).
function makeFakeSpawn(queue, calls) {
  return function fakeSpawn(cmd, args) {
    const proc = new EventEmitter();
    proc.stdout = null;
    const outcome = queue.shift() || { code: 0 };
    const targetZipPath = args[1];
    calls.push(targetZipPath);
    const fire = async () => {
      if (outcome.fileExistsBeforeRun) {
        // Simulates a file that already sat at the target path before this
        // zip invocation ever started - real `zip` leaves such a file
        // byte-for-byte untouched on a code-12 "nothing to do" exit, so
        // this write happens unconditionally, independent of the
        // close-code-driven writesFile logic below.
        await fs.promises.mkdir(path.dirname(targetZipPath), { recursive: true });
        await fs.promises.writeFile(
          targetZipPath,
          typeof outcome.fileExistsBeforeRun === 'string' ? outcome.fileExistsBeforeRun : 'stale-preexisting-content'
        );
      }
      // The real `zip` binary writes the target file itself before exiting -
      // simulate that on a successful close (code 0/12) and on the
      // explicit "leaves a partial file" failure case; a plain failure with
      // no flag simulates zip never managing to write anything. Real `zip`
      // exit code 12 ("nothing to do," e.g. the target world folder doesn't
      // exist at all) never writes the output file either - `noFileWritten`
      // simulates that specific real-world case even though it's nominally
      // a "successful" exit code.
      const writesFile = !outcome.fileExistsBeforeRun && !outcome.noFileWritten && (outcome.leavePartialFile || (!outcome.error && (outcome.code === 0 || outcome.code === 12)));
      if (writesFile) {
        await fs.promises.mkdir(path.dirname(targetZipPath), { recursive: true });
        await fs.promises.writeFile(targetZipPath, 'fake-zip-contents');
      }
      if (outcome.error) proc.emit('error', outcome.error);
      else proc.emit('close', outcome.code);
    };
    setTimeout(fire, outcome.delayMs || 0);
    return proc;
  };
}

function load(disk, spawnQueue, spawnCalls, opts = {}) {
  const absolute = path.join(root, 'scripts/backups.js');
  const localRequire = require('module').createRequire(absolute);
  const backupProgress = {};
  const sandbox = {
    module: { exports: {} }, console: quiet, Buffer, process,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    clearTimeout,
    setInterval: (fn, ms) => setInterval(fn, ms).unref(),
    clearInterval,
    require(name) {
      if (name === 'child_process') return { spawn: makeFakeSpawn(spawnQueue, spawnCalls) };
      if (name === './security/rce.js' || name.endsWith('/security/rce.js')) {
        return {
          assertNumericId: (id) => {
            if (!/^\d+$/.test(String(id))) throw new Error('Invalid id');
            return Number(id);
          },
          execFileAsync: async (file, args) => {
            // runZip's archive-integrity check ("unzip -t <path>") is the
            // only caller that can be made to fail here - opts.unzipTestFails
            // lets a test simulate a corrupt archive without touching the
            // other execFileAsync caller (getWorldFileCount's "find").
            if (file === 'unzip' && opts.unzipTestFails) {
              throw new Error('unzip -t failed (simulated corrupt archive)');
            }
            return { stdout: '' };
          },
          getFileAccessKey: () => 'key',
        };
      }
      if (name === './commands.js' || name.endsWith('/commands.js')) {
        return {
          getDiskSpaceAvailable: async () => disk.spaceAvailable,
          // getFolderDiskUsage is called with different paths depending on
          // what's being measured (world paths vs the backups folder) - a
          // single flat mock value for both caused getWorldsTotalSize() to
          // see 0 and runCycle() to bail out early ("no worlds to back up"),
          // silently skipping its whole per-server loop.
          getFolderDiskUsage: async (targetPaths) => {
            const paths = Array.isArray(targetPaths) ? targetPaths : [targetPaths];
            const isBackupsPath = paths.length > 0 && paths.every((p) => p === 'backups' || p.startsWith('backups/'));
            return isBackupsPath ? disk.backupsFolderSize ?? 0 : disk.worldSize ?? 0;
          },
        };
      }
      if (name === './backupState.js' || name.endsWith('/backupState.js')) {
        return { progress: backupProgress };
      }
      if (name === './staffCloneSlots.js' || name.endsWith('/staffCloneSlots.js')) {
        return { isIsolatedSlot: () => false };
      }
      return localRequire(name);
    },
  };
  // Pre-create ./backups so the module's own startup IIFE (fs.access, maybe
  // fs.mkdir) resolves on its very first step with nothing to race against -
  // it's otherwise a real fire-and-forget async operation per the module's
  // own fire-and-forget style, and a straggling promise settling after a
  // later test's process.chdir() would corrupt that later test.
  fs.mkdirSync('backups', { recursive: true });
  vm.runInNewContext(fs.readFileSync(absolute, 'utf8'), sandbox, { filename: absolute });
  return { backups: sandbox.module.exports, backupProgress };
}

function withTmpCwd(fn) {
  const cwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-backups-test-'));
  process.chdir(tmp);
  return Promise.resolve()
    .then(() => fn(tmp))
    .finally(async () => {
      // Let any straggling fire-and-forget promise from the module's own
      // startup IIFE (which is already a no-op by the time this runs, since
      // ./backups is pre-created by load()) finish before changing cwd away.
      await new Promise((r) => setTimeout(r, 10));
      process.chdir(cwd);
      fs.rmSync(tmp, { recursive: true, force: true });
    });
}

function makeServer(id, { worldFile = 'region.dat', worldContent = 'x' } = {}) {
  fs.mkdirSync(`servers/${id}/world`, { recursive: true });
  fs.writeFileSync(`servers/${id}/world/${worldFile}`, worldContent);
  fs.writeFileSync(`servers/${id}/server.json`, JSON.stringify({ id }));
}

async function waitUntilIdle(backups, timeoutMs = 3000) {
  const start = Date.now();
  while (backups.getProgressSummary().cycle.running) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for backup cycle to finish');
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ---------------------------------------------------------------------------
// computeBackupSlots: the 100 GB free-space-reserve target, in bytes.
// ---------------------------------------------------------------------------

test('computeBackupSlots keeps a 100 GB free-space reserve before dividing by world size', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    assert.equal(backups.RESERVE_FREE_BYTES, 100 * GB);
    assert.equal(backups.MAX_BACKUPS_BYTES, 1024 * GB);
    // 150GB free, 10GB worlds -> (150-100)/10 = 5 slots.
    assert.equal(backups.computeBackupSlots(150 * GB, 0, 10 * GB), 5);
    // Exactly at the reserve -> zero slots, not negative-but-truncated weirdness.
    assert.equal(backups.computeBackupSlots(100 * GB, 0, 10 * GB), 0);
    // Below the reserve -> negative (callers must clamp before using this as a count).
    assert.equal(backups.computeBackupSlots(50 * GB, 0, 10 * GB), -5);
    // Existing backups already on disk count back toward the available budget.
    assert.equal(backups.computeBackupSlots(140 * GB, 10 * GB, 10 * GB), 5);
    // No world size yet (never backed up) -> 0, not Infinity/NaN.
    assert.equal(backups.computeBackupSlots(500 * GB, 0, 0), 0);
  });
});

// ---------------------------------------------------------------------------
// planCapEviction: the 1 TB/node hard cap, pure algorithm.
// ---------------------------------------------------------------------------

test('planCapEviction is a no-op under the cap', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    const all = [{ serverId: '1', filename: '100.zip', timestamp: 100, size: 40 }];
    const result = backups.planCapEviction(all, 1000);
    assert.equal(result.toDelete.length, 0);
    assert.equal(result.overCap, false);
    assert.equal(result.remainingSize, 40);
  });
});

test('planCapEviction evicts globally-oldest backups first, across servers', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    const all = [
      { serverId: '1', filename: '100.zip', timestamp: 100, size: 40 },
      { serverId: '1', filename: '300.zip', timestamp: 300, size: 40 },
      { serverId: '2', filename: '200.zip', timestamp: 200, size: 40 },
      { serverId: '2', filename: '400.zip', timestamp: 400, size: 40 },
    ];
    const result = backups.planCapEviction(all, 100);
    // Total is 160; need to drop to <=100. Oldest-first across servers: 100, then 200.
    // result.toDelete is a sandbox-realm array (built inside the vm context);
    // materialize it into a host-realm array via the host's own Array.from
    // before deep-comparing, since assert/strict's deepEqual checks prototypes.
    assert.deepEqual(Array.from(result.toDelete, (b) => b.filename), ['100.zip', '200.zip']);
    assert.equal(result.remainingSize, 80);
    assert.equal(result.overCap, false);
  });
});

test('planCapEviction never evicts a server\'s single most recent backup, even if still over cap', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    const all = [
      { serverId: '1', filename: '100.zip', timestamp: 100, size: 90 },
      { serverId: '2', filename: '200.zip', timestamp: 200, size: 90 },
    ];
    // Both are each server's only (= newest) backup. Total 180 > cap 100,
    // but nothing is eligible for eviction - must not delete a last backup.
    const result = backups.planCapEviction(all, 100);
    assert.equal(result.toDelete.length, 0);
    assert.equal(result.overCap, true);
    assert.equal(result.remainingSize, 180);
  });
});

test('planCapEviction never evicts a backup still being written', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    const all = [
      { serverId: '1', filename: '100.zip', timestamp: 100, size: 90, inProgress: true },
      { serverId: '1', filename: '300.zip', timestamp: 300, size: 90 },
      { serverId: '2', filename: '200.zip', timestamp: 200, size: 90 },
    ];
    // 100.zip is older than 200.zip and isn't server 1's newest, but it's
    // in progress, so 200.zip (server 2's only/newest backup, protected) and
    // 100.zip (in progress, protected) are both off-limits. Only 300.zip
    // could ever be deleted, but it's server 1's newest - also protected.
    const result = backups.planCapEviction(all, 100);
    assert.equal(result.toDelete.length, 0);
    assert.equal(result.overCap, true);
  });
});

test('planCapEviction folds a baseline of unaccounted bytes into whether the cap is already met', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    const all = [{ serverId: '1', filename: '100.zip', timestamp: 100, size: 40 }];
    // Known backups alone (40) fit comfortably under the 100 cap, but 70
    // bytes of real on-disk data this plan can't identify/evict push the
    // true total to 110 - over cap - and that must be reflected even though
    // there's still nothing eligible to evict (a server's only backup).
    const result = backups.planCapEviction(all, 100, 70);
    assert.equal(result.toDelete.length, 0, 'the unaccounted bytes are not evictable candidates in `all`, so nothing changes about what can be deleted');
    assert.equal(result.remainingSize, 110);
    assert.equal(result.overCap, true);
  });
});

// ---------------------------------------------------------------------------
// enforceGlobalCap: real (tiny) fixture files on disk, with an overridden cap.
// ---------------------------------------------------------------------------

test('enforceGlobalCap prunes real over-cap backup files on disk and protects the newest per server', async () => {
  await withTmpCwd(async () => {
    const { backups, backupProgress } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    fs.mkdirSync('backups/1', { recursive: true });
    fs.mkdirSync('backups/2', { recursive: true });
    fs.writeFileSync('backups/1/100.zip', 'a'.repeat(40));
    fs.writeFileSync('backups/1/300.zip', 'a'.repeat(40));
    fs.writeFileSync('backups/2/200.zip', 'a'.repeat(40));
    await backups.enforceGlobalCap(100); // override: tiny cap for the test
    assert.equal(fs.existsSync('backups/1/100.zip'), false, 'oldest file across the node is evicted');
    assert.equal(fs.existsSync('backups/1/300.zip'), true, 'server 1 keeps its newest backup');
    assert.equal(fs.existsSync('backups/2/200.zip'), true, 'server 2 keeps its only backup');
  });
});

test('enforceGlobalCap does not delete the file actively being zipped', async () => {
  await withTmpCwd(async () => {
    const { backups, backupProgress } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    fs.mkdirSync('backups/1', { recursive: true });
    fs.writeFileSync('backups/1/100.zip', 'a'.repeat(90));
    fs.mkdirSync('backups/2', { recursive: true });
    fs.writeFileSync('backups/2/200.zip', 'a'.repeat(90)); // server 2's newest -> also protected
    backupProgress['1'] = { status: 'in_progress', timestamp: 100 };
    await backups.enforceGlobalCap(50);
    assert.equal(fs.existsSync('backups/1/100.zip'), true, 'the file currently being written must survive');
  });
});

// ---------------------------------------------------------------------------
// Overlapping jobs: same-server mutual exclusion, and whole-cycle mutual exclusion.
// ---------------------------------------------------------------------------

test('backupSingleServer refuses a second concurrent manual backup for the same server', async () => {
  await withTmpCwd(async () => {
    makeServer(5);
    const queue = [{ code: 0, delayMs: 20 }];
    const { backups } = load({ spaceAvailable: 500 * GB, worldSize: 10 * 1024 * 1024, backupsFolderSize: 0 }, queue, []);
    const first = backups.backupSingleServer('5');
    await assert.rejects(backups.backupSingleServer('5'), /already in progress/i);
    await first; // let the first one finish cleanly
  });
});

test('a failed zip cleans up its partial file and releases the server for a later backup', async () => {
  await withTmpCwd(async () => {
    makeServer(7);
    const queue = [{ code: 1, leavePartialFile: true }, { code: 0 }];
    const { backups } = load({ spaceAvailable: 500 * GB, worldSize: 10 * 1024 * 1024, backupsFolderSize: 0 }, queue, []);
    await assert.rejects(backups.backupSingleServer('7'), /Zip failed/);
    const leftover = fs.existsSync('backups/7') ? fs.readdirSync('backups/7') : [];
    assert.deepEqual(leftover, [], 'the partial .zip from the failed attempt must not remain on disk');
    // Reservation must have been released despite the failure.
    await backups.backupSingleServer('7');
    assert.equal(fs.readdirSync('backups/7').length, 1);
  });
});

test('the scheduled cycle skips a server whose manual backup is already running', async () => {
  await withTmpCwd(async () => {
    makeServer(20);
    const calls = [];
    const queue = [
      { code: 0, delayMs: 30 }, // the manual backup for server 20
      { code: 0 }, // the cycle's own attempt, if it wrongly also ran
    ];
    const { backups } = load({ spaceAvailable: 500 * GB, worldSize: 10 * 1024 * 1024, backupsFolderSize: 0 }, queue, calls);
    const manual = backups.backupSingleServer('20');
    backups.triggerBackupCycle();
    await waitUntilIdle(backups);
    await manual;
    const zipsForServer20 = calls.filter((p) => p.includes('/20/')).length;
    assert.equal(zipsForServer20, 1, 'server 20 must be zipped exactly once, not by both the manual call and the cycle');
    assert.equal(fs.readdirSync('backups/20').length, 1);
  });
});

test('triggering the backup cycle while one is already running does not start a second concurrent run', async () => {
  await withTmpCwd(async () => {
    makeServer(30);
    const calls = [];
    const queue = [{ code: 0, delayMs: 30 }];
    const { backups } = load({ spaceAvailable: 500 * GB, worldSize: 10 * 1024 * 1024, backupsFolderSize: 0 }, queue, calls);
    backups.triggerBackupCycle();
    const startedAt1 = backups.getProgressSummary().cycle.startedAt;
    assert.ok(startedAt1, 'first trigger should have started the cycle synchronously');
    backups.triggerBackupCycle(); // should be a no-op: a cycle is already running
    const startedAt2 = backups.getProgressSummary().cycle.startedAt;
    assert.equal(startedAt2, startedAt1, 'overlapping trigger must not reset/restart cycle state');
    await waitUntilIdle(backups);
    const zipsForServer30 = calls.filter((p) => p.includes('/30/')).length;
    assert.equal(zipsForServer30, 1, 'server 30 must only be zipped once even though the cycle was triggered twice');
  });
});

// ---------------------------------------------------------------------------
// admitBackup: real-measurement admission. Must never credit the whole
// node's ./backups folder size as reclaimable for one server's own backup -
// only that server's own old backups are ever deleted to make room, so only
// those should ever count toward the budget.
// ---------------------------------------------------------------------------

test('admitBackup refuses when real free space is below the reserve, even if the node-wide backups folder is huge', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    fs.mkdirSync('backups/80', { recursive: true });
    // The old (buggy) computeBackupSlots-based gate added the whole node's
    // backups folder size into the budget: floor((6GiB - 100GiB + 1.3TiB) /
    // 10GiB) is strongly positive, so it would have admitted this. Real
    // free space (6GiB) is nowhere near enough; nothing here ever deletes
    // *other* servers' backups to make room, so that 1.3TiB must never be
    // treated as reclaimable for this decision.
    const result = await backups.admitBackup('80', 10 * GB);
    assert.equal(result.allowed, false);
    assert.equal(result.deleted.length, 0, 'server 80 has no backups of its own to delete');
    assert.ok(result.shortfallBytes > 0);
  });
});

test('admitBackup grants immediately, deleting nothing, when real free space already clears the reserve', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 110 * GB, worldSize: 0, backupsFolderSize: 0 }, [], []);
    fs.mkdirSync('backups/81', { recursive: true });
    fs.writeFileSync('backups/81/100.zip', 'old-1');
    fs.writeFileSync('backups/81/200.zip', 'old-2');
    fs.writeFileSync('backups/81/300.zip', 'newest');
    // 110GiB free, 100GiB reserve -> exactly 10GiB of real budget, enough
    // for a 10GiB world without deleting anything.
    const admitted = await backups.admitBackup('81', 10 * GB);
    assert.equal(admitted.allowed, true);
    assert.equal(admitted.deleted.length, 0, 'sufficient real free space already existed; nothing should be deleted');
    admitted.release();
    assert.deepEqual(fs.readdirSync('backups/81').sort(), ['100.zip', '200.zip', '300.zip']);
  });
});

test('admitBackup deletes a server\'s own oldest backups one at a time, but refuses before touching the last one', async () => {
  await withTmpCwd(async () => {
    // A real but insufficient free-space reading (50GiB, below the 100GiB
    // reserve) - distinct from the 0-byte "measurement failed" sentinel -
    // never clears the reserve in this fixture (it's a flat mock, not a
    // live filesystem), so this exercises the floor: the two oldest are
    // deleted while trying to make room, then it must give up rather than
    // ever deleting the newest/last remaining backup.
    const { backups } = load({ spaceAvailable: 50 * GB, worldSize: 0, backupsFolderSize: 0 }, [], []);
    fs.mkdirSync('backups/85', { recursive: true });
    fs.writeFileSync('backups/85/100.zip', 'old-1');
    fs.writeFileSync('backups/85/200.zip', 'old-2');
    fs.writeFileSync('backups/85/300.zip', 'newest');
    const result = await backups.admitBackup('85', 10 * GB);
    assert.equal(result.allowed, false);
    assert.deepEqual(Array.from(result.deleted), ['100.zip', '200.zip']);
    assert.deepEqual(fs.readdirSync('backups/85'), ['300.zip']);
  });
});

test('admitBackup refuses once a server is down to its single most recent backup, without deleting it', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    fs.mkdirSync('backups/82', { recursive: true });
    fs.writeFileSync('backups/82/300.zip', 'only-backup');
    const result = await backups.admitBackup('82', 10 * GB); // 0 real free space -> never enough
    assert.equal(result.allowed, false);
    assert.equal(result.deleted.length, 0, 'the single existing backup must never be deleted to try to make room');
    assert.deepEqual(fs.readdirSync('backups/82'), ['300.zip']);
  });
});

test('admitBackup treats a failed real disk measurement (0 bytes) as no free space, not as unlimited', async () => {
  await withTmpCwd(async () => {
    // commands.js reports 0 on a failed df/du call; admitBackup must not
    // treat that as "plenty of room."
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    fs.mkdirSync('backups/83', { recursive: true });
    const result = await backups.admitBackup('83', 1024);
    assert.equal(result.allowed, false);
    assert.ok(result.shortfallBytes >= backups.RESERVE_FREE_BYTES);
  });
});

test('concurrent admissions for two different servers never both fit the same real budget', async () => {
  await withTmpCwd(async () => {
    makeServer(70);
    makeServer(71);
    const queue = [{ code: 0 }, { code: 0 }];
    // 110GiB free -> exactly 10GiB of real budget (100GiB reserve). Two
    // servers each asking for a 10GiB world cannot both fit; the second
    // admission must see the first's in-flight reservation, not just a
    // static `df` reading that doesn't yet reflect either write.
    const { backups } = load({ spaceAvailable: 110 * GB, worldSize: 10 * GB, backupsFolderSize: 0 }, queue, []);
    const results = await Promise.allSettled([backups.backupSingleServer('70'), backups.backupSingleServer('71')]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'exactly one of the two concurrent backups should fit the real available budget');
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].reason.message, /short by \d+ bytes/);
  });
});

test('a refused/skipped backup still reconciles the global cap', async () => {
  await withTmpCwd(async () => {
    makeServer(84);
    const { backups } = load({ spaceAvailable: 6 * GB, worldSize: 10 * GB, backupsFolderSize: 1300 * GB }, [], []);
    const realReaddir = fs.promises.readdir;
    let sawBackupsListing = false;
    fs.promises.readdir = async (p, ...rest) => {
      if (p === './backups') sawBackupsListing = true;
      return realReaddir(p, ...rest);
    };
    try {
      await assert.rejects(backups.backupSingleServer('84'));
      assert.equal(sawBackupsListing, true, 'enforceGlobalCap must still scan ./backups even though the backup was refused and never started');
    } finally {
      fs.promises.readdir = realReaddir;
    }
  });
});

// ---------------------------------------------------------------------------
// End-to-end: refusing to start a backup that cannot respect the reserve, and
// never losing an existing good backup to a refused or failed attempt.
// ---------------------------------------------------------------------------

test('backupSingleServer refuses to start, and does not touch the existing backup, when disk space is below the reserve', async () => {
  await withTmpCwd(async () => {
    makeServer(40);
    fs.mkdirSync('backups/40', { recursive: true });
    fs.writeFileSync('backups/40/1000.zip', 'existing-good-backup');
    // spaceAvailable (50GB) is below RESERVE_FREE_BYTES (100GB) -> slots go
    // deeply negative regardless of world size.
    const { backups } = load({ spaceAvailable: 50 * GB, worldSize: 10 * 1024 * 1024, backupsFolderSize: 0 }, [], []);
    await assert.rejects(backups.backupSingleServer('40'), /[Nn]ot enough real free disk space/);
    assert.deepEqual(fs.readdirSync('backups/40'), ['1000.zip'], 'the pre-existing backup must survive a refused attempt untouched');
  });
});

test('the scheduled cycle skips a server below the reserve without deleting its existing backup', async () => {
  await withTmpCwd(async () => {
    makeServer(41);
    fs.mkdirSync('backups/41', { recursive: true });
    fs.writeFileSync('backups/41/1000.zip', 'existing-good-backup');
    const calls = [];
    const { backups } = load({ spaceAvailable: 50 * GB, worldSize: 10 * 1024 * 1024, backupsFolderSize: 0 }, [], calls);
    backups.triggerBackupCycle();
    await waitUntilIdle(backups);
    assert.equal(calls.length, 0, 'no zip should ever be attempted when below the reserve');
    assert.deepEqual(fs.readdirSync('backups/41'), ['1000.zip'], 'the pre-existing backup must survive the skipped cycle untouched');
  });
});

test('a real failed zip attempt leaves a pre-existing good backup from before the attempt fully intact', async () => {
  await withTmpCwd(async () => {
    makeServer(42);
    fs.mkdirSync('backups/42', { recursive: true });
    fs.writeFileSync('backups/42/1000.zip', 'existing-good-backup');
    // Plenty of real free space, so admitBackup grants immediately without
    // deleting anything; the existing backup is still there when the zip fails.
    const queue = [{ code: 1, leavePartialFile: true }];
    const { backups } = load({ spaceAvailable: 110 * GB, worldSize: 10 * GB, backupsFolderSize: 0 }, queue, []);
    await assert.rejects(backups.backupSingleServer('42'), /Zip failed/);
    assert.deepEqual(
      fs.readdirSync('backups/42'),
      ['1000.zip'],
      'the pre-existing good backup must still be present, and the failed attempt\'s partial file must be gone'
    );
    assert.equal(fs.readFileSync('backups/42/1000.zip', 'utf8'), 'existing-good-backup', 'content must be untouched, not truncated/replaced');
  });
});

// ---------------------------------------------------------------------------
// runZip validity: a "successful" exit code (0 or 12) that produced no real
// archive on disk must never be trusted as a backup. Real `zip` exits 12
// ("nothing to do") without writing anything at all when the target world
// folder doesn't exist - treating that as success used to let pruning (and,
// upstream, admission's deletion of this server's own older backups) act as
// though a fresh backup had replaced them when nothing was actually written.
// ---------------------------------------------------------------------------

test('backupSingleServer refuses rather than reporting success when zip exits "nothing to do" and writes no file', async () => {
  await withTmpCwd(async () => {
    makeServer(96);
    fs.mkdirSync('backups/96', { recursive: true });
    fs.writeFileSync('backups/96/1000.zip', 'existing-good-backup');
    // worldSize is mocked nonzero so admission is granted without deleting
    // anything, isolating runZip's own on-disk validity check from the
    // separate upfront world-folder check in runCycle.
    const queue = [{ code: 12, noFileWritten: true }];
    const { backups } = load({ spaceAvailable: 110 * GB, worldSize: 10 * GB, backupsFolderSize: 0 }, queue, []);
    await assert.rejects(backups.backupSingleServer('96'), /[Nn]othing to back up/);
    assert.deepEqual(
      fs.readdirSync('backups/96'),
      ['1000.zip'],
      'a "nothing to do" zip exit with no real file written must not be pruned as if a fresh backup replaced the old one'
    );
  });
});

test('the scheduled cycle does not prune existing backups when zip exits "nothing to do" and writes no file', async () => {
  await withTmpCwd(async () => {
    makeServer(97);
    fs.mkdirSync('backups/97', { recursive: true });
    fs.writeFileSync('backups/97/1000.zip', 'old-1');
    fs.writeFileSync('backups/97/2000.zip', 'old-2');
    // backupSlots works out to exactly 1 here (sufficient free space, tiny
    // world size relative to RESERVE_FREE_BYTES's floor division) - if the
    // no-op zip were wrongly treated as a completed backup, pruneAfterSuccess
    // would trim down to 1 file, deleting 1000.zip.
    const queue = [{ code: 12, noFileWritten: true }];
    const { backups } = load({ spaceAvailable: 110 * GB, worldSize: 10 * GB, backupsFolderSize: 0 }, queue, []);
    backups.triggerBackupCycle();
    await waitUntilIdle(backups);
    assert.deepEqual(
      fs.readdirSync('backups/97').sort(),
      ['1000.zip', '2000.zip'],
      'both pre-existing backups must survive a cycle whose zip reported success but wrote nothing'
    );
  });
});

test('backupSingleServer refuses rather than reporting success when zip exits "nothing to do" but a file already sits at the target path', async () => {
  await withTmpCwd(async () => {
    makeServer(100);
    fs.mkdirSync('backups/100', { recursive: true });
    fs.writeFileSync('backups/100/1000.zip', 'existing-good-backup');
    // The fake spawn writes nonzero content at the *real* (Date.now()-derived)
    // target path before emitting close(12) - exactly how real `zip` leaves a
    // pre-existing file at that path completely untouched. A size/existence
    // check alone can't tell that apart from a genuine fresh backup; only
    // ignoring code-12 entirely (regardless of what's on disk) gets this right.
    const calls = [];
    const queue = [{ code: 12, fileExistsBeforeRun: true }];
    const { backups } = load({ spaceAvailable: 110 * GB, worldSize: 10 * GB, backupsFolderSize: 0 }, queue, calls);
    await assert.rejects(backups.backupSingleServer('100'), /[Nn]othing to back up/);
    assert.equal(calls.length, 1, 'exactly one zip attempt should have run');
    const stalePath = calls[0].replace(/^\.\//, '');
    assert.equal(
      fs.readFileSync('backups/100/1000.zip', 'utf8'),
      'existing-good-backup',
      'the real old backup must not be pruned/replaced just because something already sat at the new attempt\'s target path'
    );
    assert.equal(
      fs.readFileSync(stalePath, 'utf8'),
      'stale-preexisting-content',
      'runZip must not touch/delete whatever already sat at outputPath on a code-12 exit - it never wrote or examined it'
    );
    assert.equal(
      fs.readdirSync('backups/100').length,
      2,
      'no extra file should appear beyond the pre-existing old backup and the untouched stale file'
    );
  });
});

test('backupSingleServer refuses and preserves old backups when zip reports success but the archive fails integrity verification', async () => {
  await withTmpCwd(async () => {
    makeServer(101);
    fs.mkdirSync('backups/101', { recursive: true });
    fs.writeFileSync('backups/101/1000.zip', 'existing-good-backup');
    // code 0 writes a nonzero-size file (the fake spawn's default behavior),
    // simulating a truncated/corrupt archive that still landed on disk with
    // nonzero bytes (e.g. the process was killed mid-write) - stat alone
    // would wrongly call this a success; opts.unzipTestFails simulates the
    // integrity check (`unzip -t`) catching it.
    const queue = [{ code: 0 }];
    const { backups } = load(
      { spaceAvailable: 110 * GB, worldSize: 10 * GB, backupsFolderSize: 0 },
      queue,
      [],
      { unzipTestFails: true }
    );
    await assert.rejects(backups.backupSingleServer('101'), /integrity check/);
    assert.deepEqual(
      fs.readdirSync('backups/101'),
      ['1000.zip'],
      'the old backup must survive when the fresh archive fails integrity verification'
    );
  });
});

test('the scheduled cycle does not prune existing backups when zip reports success but the archive fails integrity verification', async () => {
  await withTmpCwd(async () => {
    makeServer(102);
    fs.mkdirSync('backups/102', { recursive: true });
    fs.writeFileSync('backups/102/1000.zip', 'old-1');
    fs.writeFileSync('backups/102/2000.zip', 'old-2');
    const queue = [{ code: 0 }];
    const { backups } = load(
      { spaceAvailable: 110 * GB, worldSize: 10 * GB, backupsFolderSize: 0 },
      queue,
      [],
      { unzipTestFails: true }
    );
    backups.triggerBackupCycle();
    await waitUntilIdle(backups);
    assert.deepEqual(
      fs.readdirSync('backups/102').sort(),
      ['1000.zip', '2000.zip'],
      'both pre-existing backups must survive a cycle whose "successful" zip failed integrity verification'
    );
  });
});

// ---------------------------------------------------------------------------
// runCycle: a server with no world folder at all must be skipped before
// admission ever runs, so it never spends this server's own backup history
// making room for a write that was never going to happen.
// ---------------------------------------------------------------------------

test('the scheduled cycle skips a server with no world folder without attempting a zip or touching its backups', async () => {
  await withTmpCwd(async () => {
    makeServer(98); // has a world folder -> keeps serverWorldsTotalSize > 0
    // Server 99 has a server record but no world folder at all.
    fs.mkdirSync('servers/99', { recursive: true });
    fs.writeFileSync('servers/99/server.json', JSON.stringify({ id: 99 }));
    fs.mkdirSync('backups/99', { recursive: true });
    fs.writeFileSync('backups/99/1000.zip', 'existing-good-backup');
    const calls = [];
    const queue = [{ code: 0 }]; // only ever consumed by server 98
    const { backups } = load({ spaceAvailable: 500 * GB, worldSize: 10 * 1024 * 1024, backupsFolderSize: 0 }, queue, calls);
    backups.triggerBackupCycle();
    await waitUntilIdle(backups);
    assert.equal(calls.length, 1, 'exactly one zip (server 98) should run; server 99 must be skipped before any admission/zip attempt');
    assert.equal(calls.some((p) => p.includes('/99/')), false, 'no zip should ever be attempted for a server with no world folder');
    assert.deepEqual(fs.readdirSync('backups/99'), ['1000.zip'], 'its existing backup must be untouched');
  });
});

// ---------------------------------------------------------------------------
// Concurrency: enforceGlobalCap is serialized across different servers/paths.
// ---------------------------------------------------------------------------

test('enforceGlobalCap handles concurrent calls safely and still enforces the cap correctly', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    fs.mkdirSync('backups/1', { recursive: true });
    fs.mkdirSync('backups/2', { recursive: true });
    fs.mkdirSync('backups/3', { recursive: true });
    fs.writeFileSync('backups/1/50.zip', 'a'.repeat(40)); // evictable (not server 1's newest)
    fs.writeFileSync('backups/1/100.zip', 'a'.repeat(40)); // server 1's newest -> protected
    fs.writeFileSync('backups/2/150.zip', 'a'.repeat(40)); // server 2's only/newest -> protected
    fs.writeFileSync('backups/3/250.zip', 'a'.repeat(40)); // server 3's only/newest -> protected
    // Total 160; cap 150 requires exactly one eviction (the 40-byte 50.zip).
    const [r1, r2] = await Promise.all([backups.enforceGlobalCap(150), backups.enforceGlobalCap(150)]);
    assert.equal(r1, undefined);
    assert.equal(r2, undefined);
    assert.equal(fs.existsSync('backups/1/50.zip'), false, 'the one evictable file must be gone');
    assert.equal(fs.existsSync('backups/1/100.zip'), true, 'server 1 newest must survive concurrent cap passes');
    assert.equal(fs.existsSync('backups/2/150.zip'), true, 'server 2 newest must survive concurrent cap passes');
    assert.equal(fs.existsSync('backups/3/250.zip'), true, 'server 3 newest must survive concurrent cap passes');
  });
});

test('manual backups for two different servers can complete concurrently without errors or interference', async () => {
  await withTmpCwd(async () => {
    makeServer(50);
    makeServer(51);
    const queue = [{ code: 0, delayMs: 20 }, { code: 0, delayMs: 10 }];
    const { backups } = load({ spaceAvailable: 500 * GB, worldSize: 10 * 1024 * 1024, backupsFolderSize: 0 }, queue, []);
    await Promise.all([backups.backupSingleServer('50'), backups.backupSingleServer('51')]);
    assert.equal(fs.readdirSync('backups/50').length, 1);
    assert.equal(fs.readdirSync('backups/51').length, 1);
  });
});

// ---------------------------------------------------------------------------
// planCapEviction: an in-progress backup must never be mistaken for "the
// protected newest" in place of the last backup that actually completed.
// ---------------------------------------------------------------------------

test('planCapEviction protects a server\'s newest *completed* backup, not a newer in-progress one, from eviction', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    const all = [
      // Server 1: an older completed backup, the real last-good completed
      // backup, and a newer in-progress replacement that might still fail.
      { serverId: '1', filename: '100.zip', timestamp: 100, size: 40 },
      { serverId: '1', filename: '300.zip', timestamp: 300, size: 40 },
      { serverId: '1', filename: '500.zip', timestamp: 500, size: 40, inProgress: true },
      // Server 2's only/newest backup.
      { serverId: '2', filename: '200.zip', timestamp: 200, size: 40 },
    ];
    // Total 160 > cap 100. Only 100.zip (server 1's oldest, not its newest
    // completed) is evictable; 300.zip (newest completed), 500.zip
    // (in-progress), and 200.zip (server 2's newest) are all protected, so
    // even after evicting everything evictable the node is still over cap.
    // Before the fix, 500.zip's higher timestamp would have been picked as
    // "the protected newest" for server 1, leaving 300.zip - the actual last
    // completed backup - eligible for eviction instead.
    const result = backups.planCapEviction(all, 100);
    const deletedFilenames = Array.from(result.toDelete, (b) => b.filename);
    assert.deepEqual(deletedFilenames, ['100.zip']);
    assert.equal(deletedFilenames.includes('300.zip'), false, 'the last completed backup must never be evicted in place of an in-progress one');
    assert.equal(result.overCap, true, 'the cap cannot be met without evicting a protected backup, and that must be reported');
    assert.equal(result.remainingSize, 120);
  });
});

// ---------------------------------------------------------------------------
// Shared mutation lock: admission, global cap enforcement, and post-success
// pruning all serialize behind one queue so none of them ever acts on a view
// of a server's backup directory that's stale relative to another.
// ---------------------------------------------------------------------------

test('admission and global cap enforcement never both end up deleting the last backup of a two-backup server', async () => {
  await withTmpCwd(async () => {
    fs.mkdirSync('backups/90', { recursive: true });
    fs.writeFileSync('backups/90/100.zip', 'a'.repeat(40)); // oldest
    fs.writeFileSync('backups/90/200.zip', 'a'.repeat(40)); // newest/last
    // spaceAvailable is below the reserve, so admitBackup will try to free
    // room by deleting server 90's own oldest backup; a concurrent cap pass
    // with a cap smaller than even one file alone would, on its own view,
    // also want to evict that same oldest file. Sharing one lock means
    // neither ever acts on a view that's stale relative to the other, and
    // the last backup must survive either way it interleaves.
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    const [admission] = await Promise.all([backups.admitBackup('90', 10 * GB), backups.enforceGlobalCap(40)]);
    assert.equal(admission.allowed, false);
    const remaining = fs.readdirSync('backups/90');
    assert.equal(remaining.length, 1, "server 90 must always keep at least its last backup, however admission and cap enforcement interleave");
    assert.deepEqual(remaining, ['200.zip'], 'the newest backup must be the one that survives');
  });
});

test('enforceGlobalCap reports the actual achieved total after an rm failure, not the optimistic plan', async () => {
  await withTmpCwd(async () => {
    const realError = quiet.error;
    const errors = [];
    quiet.error = (...args) => errors.push(args.join(' '));
    try {
      const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
      fs.mkdirSync('backups/93', { recursive: true });
      fs.mkdirSync('backups/94', { recursive: true });
      fs.writeFileSync('backups/93/50.zip', 'a'.repeat(40)); // evictable (not server 93's newest)
      fs.writeFileSync('backups/93/100.zip', 'a'.repeat(40)); // server 93's newest -> protected
      fs.writeFileSync('backups/94/150.zip', 'a'.repeat(40)); // server 94's only/newest -> protected
      // Total 120; cap 90 plans to evict the one evictable file (50.zip, 40
      // bytes), which would leave a planned 80 (under cap). Force that
      // specific deletion to fail, so the real total never actually drops.
      const realRm = fs.promises.rm;
      fs.promises.rm = async (p, ...rest) => {
        if (String(p).includes(path.join('backups', '93', '50.zip')) || String(p).includes('backups/93/50.zip')) {
          throw new Error('simulated rm failure');
        }
        return realRm(p, ...rest);
      };
      try {
        await backups.enforceGlobalCap(90);
      } finally {
        fs.promises.rm = realRm;
      }
      assert.equal(fs.existsSync('backups/93/50.zip'), true, 'the file whose deletion failed must still be present on disk');
      assert.ok(
        errors.some((m) => /still 120 bytes/.test(m)),
        `expected an over-cap report reflecting the real achieved total (120 bytes actually on disk), got: ${JSON.stringify(errors)}`
      );
    } finally {
      quiet.error = realError;
    }
  });
});

// ---------------------------------------------------------------------------
// listAllBackups/enforceGlobalCap: an inventory that couldn't be fully read
// must never be trusted as "the cap is met" or used to pick what to evict -
// fail closed and skip this cycle's enforcement instead, rather than act on
// (or silently approve) a total that's known to be wrong.
// ---------------------------------------------------------------------------

test('enforceGlobalCap skips enforcement and reports an error when a server backup directory cannot be read', async () => {
  await withTmpCwd(async () => {
    const realError = quiet.error;
    const errors = [];
    quiet.error = (...args) => errors.push(args.join(' '));
    try {
      const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
      fs.mkdirSync('backups/201', { recursive: true });
      fs.writeFileSync('backups/201/50.zip', 'a'.repeat(200)); // well over the cap on its own
      fs.mkdirSync('backups/202', { recursive: true });
      fs.writeFileSync('backups/202/60.zip', 'a'.repeat(40));
      const realReaddir = fs.promises.readdir;
      fs.promises.readdir = async (p, ...rest) => {
        if (String(p) === path.join('backups', '202') || String(p) === './backups/202') {
          throw Object.assign(new Error('simulated EACCES'), { code: 'EACCES' });
        }
        return realReaddir(p, ...rest);
      };
      try {
        await backups.enforceGlobalCap(100);
      } finally {
        fs.promises.readdir = realReaddir;
      }
      assert.deepEqual(fs.readdirSync('backups/201'), ['50.zip'], 'nothing must be evicted while the inventory is known to be incomplete');
      assert.ok(
        errors.some((m) => /incomplete/i.test(m)),
        `expected an "inventory incomplete" error, got: ${JSON.stringify(errors)}`
      );
    } finally {
      quiet.error = realError;
    }
  });
});

test('enforceGlobalCap skips enforcement and reports an error when ./backups itself cannot be read', async () => {
  await withTmpCwd(async () => {
    const realError = quiet.error;
    const errors = [];
    quiet.error = (...args) => errors.push(args.join(' '));
    try {
      const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
      fs.mkdirSync('backups/203', { recursive: true });
      fs.writeFileSync('backups/203/50.zip', 'a'.repeat(200));
      const realReaddir = fs.promises.readdir;
      fs.promises.readdir = async (p, ...rest) => {
        if (String(p) === './backups') {
          throw Object.assign(new Error('simulated EACCES'), { code: 'EACCES' });
        }
        return realReaddir(p, ...rest);
      };
      try {
        await backups.enforceGlobalCap(100);
      } finally {
        fs.promises.readdir = realReaddir;
      }
      assert.deepEqual(fs.readdirSync('backups/203'), ['50.zip'], 'nothing must be evicted when the top-level ./backups listing itself failed');
      assert.ok(errors.some((m) => /incomplete/i.test(m)), `expected an "inventory incomplete" error, got: ${JSON.stringify(errors)}`);
    } finally {
      quiet.error = realError;
    }
  });
});

test('a directory that vanished between readdir and stat is treated as gone, not as an incomplete inventory', async () => {
  await withTmpCwd(async () => {
    const realError = quiet.error;
    const errors = [];
    quiet.error = (...args) => errors.push(args.join(' '));
    try {
      const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
      fs.mkdirSync('backups/1', { recursive: true });
      fs.mkdirSync('backups/2', { recursive: true }); // listed, but its own readdir will report ENOENT
      fs.writeFileSync('backups/1/100.zip', 'a'.repeat(40));
      const realReaddir = fs.promises.readdir;
      fs.promises.readdir = async (p, ...rest) => {
        if (String(p) === path.join('backups', '2') || String(p) === './backups/2') {
          throw Object.assign(new Error('simulated ENOENT'), { code: 'ENOENT' });
        }
        return realReaddir(p, ...rest);
      };
      try {
        await backups.enforceGlobalCap(1000); // well under cap either way
      } finally {
        fs.promises.readdir = realReaddir;
      }
      assert.equal(errors.some((m) => /incomplete/i.test(m)), false, 'a plain ENOENT (really gone) must not be treated as an incomplete inventory');
    } finally {
      quiet.error = realError;
    }
  });
});

test('enforceGlobalCap counts real bytes from unrecognized files toward the cap, without deleting them', async () => {
  await withTmpCwd(async () => {
    const realError = quiet.error;
    const errors = [];
    quiet.error = (...args) => errors.push(args.join(' '));
    try {
      const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
      fs.mkdirSync('backups/204', { recursive: true });
      fs.writeFileSync('backups/204/100.zip', 'a'.repeat(40)); // server 204's only/newest -> protected, nothing evictable
      // Not one of our own "<timestamp>.zip" files - listAllBackups can't
      // identify or safely evict it, but its 200 bytes are real and must
      // still count toward whether the node is over cap.
      fs.writeFileSync('backups/204/leftover.tmp', 'b'.repeat(200));
      await backups.enforceGlobalCap(100); // 40 known + 200 unaccounted = 240, over cap
      assert.equal(fs.existsSync('backups/204/leftover.tmp'), true, 'an unrecognized file must never be deleted by the cap pass');
      assert.equal(fs.existsSync('backups/204/100.zip'), true, "the server's only backup must survive even though the node is over cap");
      assert.ok(
        errors.some((m) => /still 240 bytes/.test(m) && /doesn't recognize as backups/.test(m)),
        `expected an over-cap report that accounts for the unrecognized bytes, got: ${JSON.stringify(errors)}`
      );
    } finally {
      quiet.error = realError;
    }
  });
});

// ---------------------------------------------------------------------------
// getWorldTotalSize: a failed/empty measurement must refuse, not silently
// guess a safe-looking 1MB that could wrongly let admission through.
// ---------------------------------------------------------------------------

test('backupSingleServer refuses rather than guessing a 1MB world size when measurement reports 0 bytes', async () => {
  await withTmpCwd(async () => {
    makeServer(91);
    const calls = [];
    const { backups } = load({ spaceAvailable: 500 * GB, worldSize: 0, backupsFolderSize: 0 }, [], calls);
    await assert.rejects(backups.backupSingleServer('91'), /reliable world size/i);
    assert.equal(calls.length, 0, 'must never attempt a zip off of a guessed/unreliable world size');
  });
});

test('a failed world-size measurement still reconciles the global cap', async () => {
  await withTmpCwd(async () => {
    makeServer(92);
    const { backups } = load({ spaceAvailable: 500 * GB, worldSize: 0, backupsFolderSize: 0 }, [], []);
    const realReaddir = fs.promises.readdir;
    let sawBackupsListing = false;
    fs.promises.readdir = async (p, ...rest) => {
      if (p === './backups') sawBackupsListing = true;
      return realReaddir(p, ...rest);
    };
    try {
      await assert.rejects(backups.backupSingleServer('92'));
      assert.equal(sawBackupsListing, true, 'enforceGlobalCap must still run even though world-size measurement failed before any admission/zip attempt');
    } finally {
      fs.promises.readdir = realReaddir;
    }
  });
});

// ---------------------------------------------------------------------------
// runCycle's early-return ("no worlds found") path must still reconcile the
// global cap, just like the per-server loop's own unconditional finally.
// ---------------------------------------------------------------------------

test('the scheduled cycle still reconciles the global cap on a no-worlds-found cycle', async () => {
  await withTmpCwd(async () => {
    // A server exists (so getServerIds() succeeds) but its measured world
    // size is 0 -> getWorldsTotalSize() returns 0, taking runCycle's
    // early-return path before it ever reaches the per-server loop that
    // normally calls enforceGlobalCap() in its own finally block.
    makeServer(95);
    const { backups } = load({ spaceAvailable: 500 * GB, worldSize: 0, backupsFolderSize: 0 }, [], []);
    const realReaddir = fs.promises.readdir;
    let sawBackupsListing = false;
    fs.promises.readdir = async (p, ...rest) => {
      if (p === './backups') sawBackupsListing = true;
      return realReaddir(p, ...rest);
    };
    try {
      backups.triggerBackupCycle();
      await waitUntilIdle(backups);
      assert.equal(sawBackupsListing, true, 'enforceGlobalCap must still run on the no-worlds-found early-return path');
    } finally {
      fs.promises.readdir = realReaddir;
    }
  });
});

test('a cycle run with no ./servers directory at all still reconciles the global cap, without crashing', async () => {
  await withTmpCwd(async () => {
    // No makeServer() call at all, so ./servers never gets created.
    // getServerIds() used to let that ENOENT propagate straight out of
    // runCycle() uncaught; since triggerBackupCycle() never awaits cycle(),
    // that surfaced as an unhandled rejection instead of a logged, recovered
    // "no servers" cycle - and skipped reconciling the cap entirely.
    const { backups } = load({ spaceAvailable: 500 * GB, worldSize: 0, backupsFolderSize: 0 }, [], []);
    const realReaddir = fs.promises.readdir;
    let sawBackupsListing = false;
    fs.promises.readdir = async (p, ...rest) => {
      if (p === './backups') sawBackupsListing = true;
      return realReaddir(p, ...rest);
    };
    try {
      backups.triggerBackupCycle();
      await waitUntilIdle(backups);
      assert.equal(sawBackupsListing, true, 'enforceGlobalCap must still run even when ./servers does not exist at all');
    } finally {
      fs.promises.readdir = realReaddir;
    }
  });
});
