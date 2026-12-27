// Scheduled and manually requested throwaway boots. No account, entitlement or customer data is
// created: allocation uses the existing staff range and its reservation checks.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const RECORDS = 'logs/geyserProbes.json';
const MARKER = '.geyser-probe';
const SCAN_CURSOR = 'logs/geyserProbeScan.json';
const MAX_PROBES_PER_CYCLE = 2;
const PROBE_CRON = '45 */2 * * *';
const RECOVERY_RETRY_MS = 60 * 1000;
const LABEL = 'quartz.geyser-probe-job';
const EMPTY_FOLDER_GRACE_MS = 15 * 60 * 1000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Extra `docker run` arguments for a probe server. The name is reserved; the
// label records which probe job started the container, so a later recovery can
// prove ownership even when the throwaway folder and marker are gone.
function dockerRunArgs(server, id) {
  if (!server || server.geyserProbe !== true || !/^\d+$/.test(String(id))) return '';
  const job = typeof server.geyserProbeJob === 'string' && new RegExp(`^geyser_${id}_\\d+$`).test(server.geyserProbeJob)
    ? ` --label ${LABEL}=${server.geyserProbeJob}` : '';
  return ` --name quartz-geyser-probe-${id}${job}`;
}

function docker(args) {
  return new Promise((resolve, reject) => execFile('docker', args,
    { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 },
    (error, stdout, stderr) => {
      if (error && /No such (object|container)/i.test(stderr || '')) return resolve(null);
      if (error) return reject(new Error(`Docker ${args[0]} failed: ${String(stderr || error.message).trim().slice(0, 500)}`));
      resolve(stdout.trim());
    }));
}

// Carries why a probe cannot be cleaned automatically, so the refresh preflight
// can say whether to wait (active/recovering) or to investigate.
class ProbeBlocked extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function instructions(id) {
  return `Quartz will not remove this container. A human must first verify the exact container: run docker inspect quartz-geyser-probe-${id} and confirm State.Status is exited or created (never running or restarting), that it is the probe for slot ${id}, and that its only mount is servers/${id}. Only then remove it without force and without volumes: docker rm quartz-geyser-probe-${id}. If it is running or you are unsure, leave it and investigate; Quartz retries every minute and clears the block once the container is gone.`;
}

// Check the mount as well as the name: never delete a foreign container even
// if an operator has used the reserved name for something else.
async function removeContainer(id, runDocker = docker, stillOwned = () => true, proofJobId = null) {
  const name = `quartz-geyser-probe-${id}`;
  const raw = await runDocker(['inspect', name]);
  if (raw === null) return;
  const info = JSON.parse(raw)[0];
  if (!info || !/^[a-f0-9]{12,64}$/.test(info.Id || '') || !info.Mounts || !info.Mounts.some(m =>
    m.Source === path.resolve('servers', String(id)) && m.Destination === '/server')) {
    throw new ProbeBlocked('ownership', 'Reserved probe container has an invalid identity or foreign mount; left untouched.');
  }
  // Folder-less recovery: the folder marker cannot vouch for the container, so
  // require Docker's own record of the job that started it.
  if (proofJobId !== null) {
    const labels = (info.Config && info.Config.Labels) || {};
    if (info.Name !== `/quartz-geyser-probe-${id}` || labels[LABEL] !== proofJobId) {
      throw new ProbeBlocked('unproven', `Container quartz-geyser-probe-${id} has no ownership label for this probe job (it predates ownership recording).`);
    }
  }
  // Use the inspected immutable ID, not a name that could be reassigned while
  // stop is in progress. A failed graceful stop must not skip force removal.
  if (!stillOwned()) throw new ProbeBlocked('ownership', 'Probe slot ownership changed; container left untouched.');
  let stopError;
  try { await runDocker(['stop', '--time', '10', info.Id]); }
  catch (error) { stopError = error; }
  if (!stillOwned()) throw new ProbeBlocked('ownership', 'Probe slot ownership changed; container left untouched.');
  try { await runDocker(['rm', '-f', info.Id]); }
  catch (error) {
    throw new Error(`Force removal failed: ${error.message}${stopError ? `; graceful stop also failed: ${stopError.message}` : ''}`);
  }
  if (await runDocker(['inspect', info.Id]) !== null) {
    throw new Error('Probe container still exists after force removal.');
  }
}

function createGeyserProbe(deps) {
  const { slots, compat, bootCheck, getConfig, getState } = deps;
  const dockerCli = deps.docker || docker;
  const remove = deps.removeContainer || ((id, stillOwned, proofJobId) => removeContainer(id, dockerCli, stillOwned, proofJobId));
  const inspectContainer = deps.inspectContainer || (id => dockerCli(['inspect', `quartz-geyser-probe-${id}`]));
  const pause = deps.sleep || sleep;
  const slotContainers = deps.slotContainers || (async id => {
    const out = await dockerCli(['ps', '-aq', '--no-trunc', '--filter', `volume=${path.resolve('servers', String(id))}`]);
    return out ? out.split(/\s+/).filter(Boolean) : [];
  });
  const ownedByAccount = deps.ownedByAccount || (id => {
    for (const file of fs.existsSync('accounts') ? fs.readdirSync('accounts') : []) {
      if (!file.endsWith('.json')) continue;
      let account; try { account = JSON.parse(fs.readFileSync(`accounts/${file}`, 'utf8')); } catch (_) { return true; /* unreadable: assume owned */ }
      if (Array.isArray(account.servers) && account.servers.some(entry => String(entry).split(':')[0] === String(id))) return true;
    }
    return false;
  });
  const otherSlotJobs = deps.otherSlotJobs || (() => false);
  const now = deps.now || Date.now;
  const problems = new Map(); // slot id -> { status, code, detail }
  let initialized = !deps.recoveryRequired;
  let active = false;
  let scanning = false;
  let recovering = false;
  let recoveryFailed = false;
  const inFlight = new Set();
  let retryScheduled = false;
  const schedule = deps.scheduleRecovery || ((fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
  });
  function scheduleRetry() {
    if (retryScheduled) return;
    retryScheduled = true;
    schedule(() => {
      retryScheduled = false;
      // recover() reschedules itself if cleanup still cannot be verified.
      void recover();
    }, RECOVERY_RETRY_MS);
  }
  function list() {
    try { const records = JSON.parse(fs.readFileSync(RECORDS, 'utf8')); return Array.isArray(records) ? records : []; }
    catch (_) { return []; }
  }
  function save(job) {
    fs.mkdirSync('logs', { recursive: true });
    const records = list().filter(record => record.jobId !== job.jobId);
    records.push({ ...job });
    // Never let history trim an unfinished record: it is the ownership proof
    // recovery needs when the throwaway folder is gone.
    const open = records.filter(record => !record.cleanedUp && ['running', 'cleanup_failed'].includes(record.status));
    const history = records.filter(record => !open.includes(record)).slice(-20);
    fs.writeFileSync(RECORDS, JSON.stringify([...history, ...open], null, 2));
  }
  function preflight({ software, version } = {}) {
    const no = reason => ({ ok: false, reason });
    if (!['paper', 'spigot'].includes(software) || typeof version !== 'string' ||
        !/^\d+(?:\.\d+){1,2}$/.test(version)) return no('Use paper or spigot and a numeric Minecraft version.');
    if (!initialized || active || recovering || recoveryFailed) return no('Wait for the current probe or recover interrupted probe cleanup first.');
    if (getConfig().dockerMode !== 'true') return no('Geyser probes require Docker mode.');
    if (deps.scraperRunning && deps.scraperRunning()) return no('Wait for the jar scrape to finish before probing.');
    const lookup = compat.lookup(software, version);
    if (!lookup.build) return no('No stamped Geyser build is installed.');
    if (lookup.status !== 'unknown') return no('This combination already has a verdict for the installed Geyser build.');
    let jars;
    try { jars = fs.readdirSync('assets/jars'); } catch (_) { return no('No cached server jars are available.'); }
    if (!jars.some(jar => jar === `${software}-${version}.jar` ||
        (jar.startsWith(`${software}-${version}-`) && jar.endsWith('.jar')))) return no('The requested server jar is not cached.');
    if (!fs.existsSync('assets/jars/floodgate-spigot.jar')) return no('The Floodgate plugin is not cached.');
    const slot = slots.peekFreeSlot();
    if (!slot.ok) return slot;
    if (getState(String(slot.id)) !== 'false') return no('The free staff slot still has a live runtime; recover it first.');
    const space = (deps.statfs || fs.statfsSync)('servers');
    if (Number(space.bavail) * Number(space.bsize) < 6e9) return no('A probe needs at least 6 GB of free disk space.');
    return { ok: true, slotId: String(slot.id), build: lookup.build, reversible: true,
      effect: `Boots ${software} ${version} with Geyser ${lookup.build} in throwaway staff slot ${slot.id} (2 GB RAM, 2 CPU cores), then removes its container and files. No customer server is touched.` };
  }
  function owns(id, jobId) {
    const root = `servers/${id}`;
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const server = JSON.parse(fs.readFileSync(`${root}/server.json`, 'utf8'));
    return server.geyserProbe === true && fs.readFileSync(`${root}/${MARKER}`, 'utf8') === jobId;
  }
  async function cleanup(id, jobId) {
    if (!owns(id, jobId)) throw new Error('Probe slot ownership changed; files and container left untouched.');
    await remove(id, () => owns(id, jobId));
    if (!owns(id, jobId)) throw new Error('Probe slot ownership changed during cleanup; files left untouched.');
    fs.rmSync(`servers/${id}`, { recursive: true });
  }
  async function run(job) {
    try {
      const boot = bootCheck.startBootCheck(job.serverId, { timeoutMs: 10 * 60 * 1000 });
      job.outcome = await boot.completion;
      // Paper's online line can precede Geyser's enable line. Give the plugin
      // a bounded extra window, without interpreting a timeout as incompatibility.
      for (let i = 0; i < 15; i++) {
        job.lookup = compat.lookup(job.software, job.version);
        if (job.lookup.status !== 'unknown' || job.outcome.status !== 'online') break;
        await pause(2000);
      }
    } catch (_) {
      job.error = 'The probe could not finish its boot check.';
    } finally {
      try { await cleanup(job.serverId, job.jobId); job.cleanedUp = true; }
      catch (error) { job.error = error.message; recoveryFailed = true; }
      job.status = job.cleanedUp ? 'done' : 'cleanup_failed';
      job.finishedAt = Date.now();
      try { save(job); } finally { active = false; inFlight.delete(job.serverId); if (recoveryFailed) scheduleRetry(); }
    }
  }
  function start(args) {
    const checked = preflight(args);
    if (!checked.ok) return checked;
    const id = checked.slotId;
    const job = { jobId: `geyser_${id}_${Date.now()}`, serverId: id,
      software: args.software, version: args.version, build: checked.build,
      status: 'running', startedAt: Date.now(), finishedAt: null, cleanedUp: false, outcome: null, lookup: null };
    // Durable ownership first: the record (and the container label derived from
    // geyserProbeJob) outlive the folder, so a missing folder never strands the
    // container. A record without a folder or container is recovered as clean.
    save(job);
    try {
      // mkdir is exclusive and synchronous, shared with the clone allocator.
      fs.mkdirSync(`servers/${id}`);
    } catch (error) {
      const records = list().filter(record => record.jobId !== job.jobId);
      fs.writeFileSync(RECORDS, JSON.stringify(records, null, 2));
      throw error;
    }
    try {
      fs.writeFileSync(`servers/${id}/${MARKER}`, job.jobId);
      fs.writeFileSync(`servers/${id}/server.json`, JSON.stringify({ id, name: 'Geyser compatibility probe', geyserProbeJob: job.jobId,
        software: args.software, version: args.version, addons: [], specialPlugins: ['geyser'],
        specialDatapacks: [], allowedAccounts: '', adminServer: true, geyserProbe: true,
        ramOverrideGB: 2, cpuCoresOverride: 2, dataVersion: 1,
        pendingFirstRun: { software: args.software, version: args.version, addons: [], cmd: [] } }));
    } catch (error) {
      fs.rmSync(`servers/${id}`, { recursive: true });
      const records = list().filter(record => record.jobId !== job.jobId);
      fs.writeFileSync(RECORDS, JSON.stringify(records, null, 2));
      throw error;
    }
    active = true;
    inFlight.add(id);
    job.completion = run({ ...job }).catch(() => { recoveryFailed = true; active = false; scheduleRetry(); });
    return { ok: true, job };
  }
  async function scan() {
    if (scanning || !initialized || active || recovering || recoveryFailed) return { started: 0, skipped: true };
    scanning = true;
    let started = 0;
    try {
      const build = compat.lookup('paper', '').build;
      if (!build) return { started };
      // Only cached Paper/Spigot jars: deduplicate variants, newest versions
      // first. A persisted cursor rotates even failed/unknown attempts, so a
      // combo that never emits a verdict cannot starve the rest of the list.
      const combos = new Map();
      for (const jar of fs.readdirSync('assets/jars')) {
        const match = /^(paper|spigot)-(\d+(?:\.\d+){1,2})(?:-[\w.-]+)?\.jar$/.exec(jar);
        if (match) combos.set(`${match[1]}-${match[2]}`, { software: match[1], version: match[2] });
      }
      const candidates = [...combos.entries()].sort((a, b) =>
        b[1].version.localeCompare(a[1].version, 'en', { numeric: true }) || a[0].localeCompare(b[0]));
      let cursor;
      try { cursor = JSON.parse(fs.readFileSync(SCAN_CURSOR, 'utf8')); } catch (_) { cursor = {}; }
      const previous = cursor && cursor.build === build ? candidates.findIndex(([key]) => key === cursor.last) : -1;
      for (let offset = 1; offset <= candidates.length && started < MAX_PROBES_PER_CYCLE; offset++) {
        const [key, args] = candidates[(previous + offset) % candidates.length];
        const lookup = compat.lookup(args.software, args.version);
        if (lookup.build !== build) break; // next scrape/build starts a fresh rotation
        if (lookup.status !== 'unknown') continue;
        const result = start(args); // same isolation, resource checks and cleanup as manual probes
        if (!result.ok) break; // no slot, active scrape or other preflight refusal: retry next cycle
        started++;
        try {
          fs.writeFileSync(SCAN_CURSOR, JSON.stringify({ build, last: key }));
        } finally {
          // Even cursor persistence failure must wait for the launched job's cleanup.
          await result.job.completion;
        }
        if (recoveryFailed) break;
      }
      return { started };
    } finally { scanning = false; }
  }
  // Remove a leftover EMPTY folder, only when nothing can own it: no marker, no
  // files (so no customer data), no account entry, no container, no live
  // runtime and no in-flight job. rmdir (not rm -r) cannot delete a file that
  // appears between the check and the removal.
  async function reclaimEmptyFolder(id, record) {
    const root = `servers/${id}`;
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.readdirSync(root).length) return false;
    if (!record) {
      // No probe record: only an old empty folder inside the staff range, with
      // no staff clone job running, can be a probe's leftover reservation.
      if (!slots.isSlotId || !slots.isSlotId(id) || otherSlotJobs() || now() - stat.mtimeMs < EMPTY_FOLDER_GRACE_MS) return false;
    }
    if (inFlight.has(id) || getState(id) !== 'false' || ownedByAccount(id)) return false;
    if (await inspectContainer(id) !== null || (await slotContainers(id)).length) return false;
    if (fs.readdirSync(root).length || inFlight.has(id)) return false;
    fs.rmdirSync(root);
    return true;
  }
  function block(id, code, message) {
    problems.set(String(id), { status: code === 'transient' ? 'recovering' : 'needs_investigation', code, detail: message });
  }
  async function recover() {
    if (recovering || active) { if (recoveryFailed) scheduleRetry(); return; }
    recovering = true;
    recoveryFailed = false;
    problems.clear();
    try {
      for (const id of fs.readdirSync('servers')) {
        if (!/^\d+$/.test(id) || inFlight.has(id)) continue;
        const root = `servers/${id}`;
        // No marker means this feature has no authority to delete a non-empty folder.
        if (!fs.existsSync(`${root}/${MARKER}`)) {
          const record = list().find(item => String(item.serverId) === id && !item.cleanedUp && ['running', 'cleanup_failed'].includes(item.status));
          let empty = false;
          try { empty = fs.lstatSync(root).isDirectory() && fs.readdirSync(root).length === 0; } catch (_) { /* gone */ }
          if (!empty) continue;
          try {
            if (await reclaimEmptyFolder(id, record) && record) {
              record.cleanedUp = true; record.status = 'interrupted'; delete record.error; record.finishedAt = now(); save(record);
            }
          } catch (error) { recoveryFailed = true; block(id, 'transient', error.message); }
          continue;
        }
        const jobId = fs.readFileSync(`${root}/${MARKER}`, 'utf8');
        if (!new RegExp(`^geyser_${id}_\\d+$`).test(jobId) || !owns(id, jobId)) {
          recoveryFailed = true;
          block(id, 'ownership', 'Probe slot ownership changed; files and container left untouched.');
          const record = list().find(item => String(item.serverId) === id && !item.cleanedUp);
          if (record) { record.status = 'cleanup_failed'; record.error = 'Probe slot ownership changed; files and container left untouched.'; save(record); }
          continue;
        }
        const job = list().find(record => record.jobId === jobId) || { jobId, serverId: id };
        try { await cleanup(id, jobId); job.cleanedUp = true; job.status = 'interrupted'; delete job.error; }
        catch (error) { recoveryFailed = true; job.status = 'cleanup_failed'; job.error = error.message; block(id, error.code || 'transient', error.message); }
        job.finishedAt = Date.now();
        save(job);
      }
      // A missing slot is clean once Docker confirms the reserved name is absent,
      // or is a container this exact job labelled. Anything else stays blocked.
      for (const job of list().filter(item => ['running', 'cleanup_failed'].includes(item.status) && !item.cleanedUp)) {
        const id = String(job.serverId);
        try {
          if (!/^\d+$/.test(id) || !new RegExp(`^geyser_${id}_\\d+$`).test(job.jobId)) throw new ProbeBlocked('invalid', 'Invalid probe record; cleanup cannot be verified.');
          if (inFlight.has(id)) continue;
          const absent = () => {
            try { fs.lstatSync(`servers/${id}`); return false; }
            catch (error) { if (error.code === 'ENOENT') return true; throw error; }
          };
          if (!absent()) throw new ProbeBlocked('ownership', 'Probe slot holds files that are not a recorded probe; left untouched.');
          if (await inspectContainer(id) !== null) {
            if (ownedByAccount(id) || getState(id) !== 'false') throw new ProbeBlocked('ownership', 'The probe slot is now used by another server; container left untouched.');
            // Labelled by this job: remove it, still requiring the exact mount.
            await remove(id, () => absent() && !ownedByAccount(id), job.jobId);
          }
          if (!absent()) throw new ProbeBlocked('ownership', 'Probe slot appeared during cleanup verification; left untouched.');
          if (await inspectContainer(id) !== null) throw new ProbeBlocked('transient', 'Probe container still exists after removal.');
          job.cleanedUp = true; job.status = 'interrupted'; delete job.error; job.finishedAt = Date.now();
        } catch (error) {
          recoveryFailed = true; job.status = 'cleanup_failed';
          const code = error.code && ['unproven', 'ownership', 'invalid'].includes(error.code) ? error.code : 'transient';
          job.error = code === 'unproven' ? `${error.message} ${instructions(id)}` : error.message;
          block(id, code, job.error);
        }
        save(job);
      }
    } catch (error) {
      recoveryFailed = true;
      block('*', 'transient', error.message);
      console.error('[geyserProbe] Cleanup recovery failed:', error.message);
    } finally { recovering = false; initialized = true; if (recoveryFailed) scheduleRetry(); }
  }
  // Structured view for the refresh preflight: which slot, and whether to wait
  // (active/recovering) or to investigate.
  function blockers() {
    const found = [];
    if (active || scanning) found.push({ kind: 'geyser_probe', serverId: [...inFlight][0] || null, status: 'active', detail: 'A Geyser probe is running; it removes itself when finished.' });
    if (!initialized || recovering) found.push({ kind: 'geyser_probe', serverId: null, status: 'recovering', detail: 'Interrupted probe cleanup is still being verified.' });
    for (const [id, problem] of problems) found.push({ kind: 'geyser_probe', serverId: id === '*' ? null : id, status: problem.status, detail: problem.detail });
    if (recoveryFailed && !problems.size) found.push({ kind: 'geyser_probe', serverId: null, status: 'recovering', detail: 'Probe cleanup failed and will be retried.' });
    return found;
  }
  return { preflight, start, scan, list, recover, blockers, hasActiveJobs: () => !initialized || active || scanning || recovering || recoveryFailed };
}
function createProbeAction(getEngine) {
  return {
    title: 'Probe an unobserved Geyser combination',
    description: 'Approval required. Boots a fresh Paper or Spigot server with the installed Geyser build in an isolated staff slot, without customer accounts or billing. Only combos with unknown compatibility and cached jars can be probed. One probe at a time, 2 GB RAM and 2 CPU cores, up to ten minutes plus 30 seconds for Geyser. Console observations record compatibility; a crash or timeout alone stays unknown. Container and files are removed on completion; interrupted jobs are cleaned up on Quartz startup and failed cleanup is retried while Quartz runs. Poll get_geyser_compat.probes for outcome and cleanedUp. Cleanup failures retain the marked slot and block further probes/code refresh until recovery succeeds.',
    params: { software: 'paper or spigot', version: 'Cached numeric Minecraft version, e.g. 26.3' },
    preflight: args => getEngine().preflight(args),
    execute(args) {
      const result = getEngine().start(args);
      if (!result.ok) throw new Error(result.reason);
      return { done: true, jobId: result.job.jobId, serverId: result.job.serverId,
        detail: 'Probe started. Poll get_geyser_compat.probes for the verdict and cleanup result.' };
    },
  };
}
let shared;
function getDefault() {
  if (!shared) {
    const utils = require('./utils.js');
    shared = createGeyserProbe({ recoveryRequired: true, slots: require('./staffClone.js').getDefault(),
      compat: require('./geyserCompat.js').createGeyserCompat(), bootCheck: require('./bootCheck.js'),
      getConfig: utils.getConfig, getState: id => require('./mc.js').getState(id),
      otherSlotJobs: () => require('./staffClone.js').getDefault().hasActiveJobs(),
      scraperRunning: () => require('./scraper.js').isRunning() });
  }
  return shared;
}
// Same unattended system-task pattern as checkModpacks. Offset after the :00
// scrape and :30 Paper updates; two serial probes bound each two-hour cycle.
function registerSchedule(schedules, getEngine = getDefault) {
  schedules.registerFunction('probeGeyserCompat', async () => getEngine().scan());
  if (!schedules.readSchedules().systemTasks.some(task => task.command === 'probeGeyserCompat')) {
    schedules.createSystemTask(null, 'Probe Geyser Compatibility', 'function', PROBE_CRON, 'probeGeyserCompat');
  }
}
module.exports = { dockerRunArgs, ProbeBlocked, createGeyserProbe, createProbeAction, getDefault, removeContainer, registerSchedule };
