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
      // The real `zip` binary writes the target file itself before exiting -
      // simulate that on a successful close (code 0/12) and on the
      // explicit "leaves a partial file" failure case; a plain failure with
      // no flag simulates zip never managing to write anything.
      const writesFile = outcome.leavePartialFile || (!outcome.error && (outcome.code === 0 || outcome.code === 12));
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

function load(disk, spawnQueue, spawnCalls) {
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
          execFileAsync: async () => ({ stdout: '' }),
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
// planPreZipRetention: refusing to start, and never wiping the last backup
// before a replacement has actually succeeded.
// ---------------------------------------------------------------------------

test('planPreZipRetention refuses to start when there are zero or negative slots, without marking anything for deletion', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    const existing = ['100.zip', '200.zip', '300.zip'];
    for (const slots of [0, -1, -5]) {
      const result = backups.planPreZipRetention(existing, slots);
      assert.equal(result.allowed, false, `slots=${slots} must refuse to start`);
      assert.equal(result.toDelete.length, 0, `slots=${slots} must not delete any existing backup`);
    }
  });
});

test('planPreZipRetention always keeps at least one existing backup until the replacement succeeds', async () => {
  await withTmpCwd(async () => {
    const { backups } = load({ spaceAvailable: 0, worldSize: 0, backupsFolderSize: 0 }, [], []);
    // Exactly 1 slot: the new backup being written needs the slot, so 0 of the
    // existing ones should survive the pre-zip trim target - but since only 1
    // already exists, the floor at 1 means it is NOT deleted pre-zip.
    const oneExisting = backups.planPreZipRetention(['100.zip'], 1);
    assert.equal(oneExisting.allowed, true);
    assert.equal(oneExisting.toDelete.length, 0, 'the only existing backup must survive pre-zip even with just 1 slot');

    // 5 existing backups, 3 slots -> keep (3-1)=2 before zip, delete the 3 oldest.
    const many = backups.planPreZipRetention(['100.zip', '200.zip', '300.zip', '400.zip', '500.zip'], 3);
    assert.equal(many.allowed, true);
    assert.deepEqual(Array.from(many.toDelete), ['100.zip', '200.zip', '300.zip']);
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
    await assert.rejects(backups.backupSingleServer('40'), /[Nn]ot enough free disk space/);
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
    // Only 1 slot: planPreZipRetention must not delete the existing backup
    // pre-zip (floor-of-1 rule), so it is still there when the zip fails.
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
