const { execFile } = require('child_process');
const refreshCode = require('./refreshCode');

let runtime;
function configure(value) { runtime = value; }

function responseContext(res) {
  return {
    afterResponse(callback) {
      // finish means the response was handed to the socket; close also handles
      // a client disconnect after Git has already updated the files on disk.
      let scheduled = false;
      const schedule = () => {
        if (scheduled) return;
        scheduled = true;
        setImmediate(callback);
      };
      res.once('finish', schedule);
      res.once('close', schedule);
      if (res.destroyed) schedule();
    },
  };
}

function runGit(args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd: process.cwd(), encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no' },
    }, (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
  });
}

function describeBlocker(b) {
  const where = b.serverId ? ` (server/slot ${b.serverId})` : '';
  return `[${b.status}] ${b.kind}${where}: ${b.detail}`;
}

// Every reason a refresh cannot proceed, each with what it is, which server or
// job it concerns, and whether to wait (active), expect self-recovery
// (recovering) or investigate (needs_investigation).
function collectBlockers(current) {
  const found = [];
  const add = (kind, status, detail, serverId = null) => found.push({ kind, status, detail, serverId });
  const backups = current.backups.getProgressSummary();
  if (current.modpackChecker.isRunning()) add('modpack_check', 'active', 'A modpack check is running.');
  if (current.scraper.isRunning()) add('jar_scrape', 'active', 'A jar download/scrape is running.');
  if (backups.cycle.running) add('backup_cycle', 'active', 'A backup cycle is running.');
  for (const server of backups.servers.filter(item => item.status === 'in_progress')) {
    add('backup', 'active', 'A backup is in progress.', server.id !== undefined ? String(server.id) : null);
  }
  if (current.staffClone && current.staffClone.hasActiveJobs()) add('staff_clone', 'active', 'Wait for staff clone jobs to finish.');
  const probe = current.geyserProbe;
  if (probe) {
    if (typeof probe.blockers === 'function') found.push(...probe.blockers());
    else if (probe.hasActiveJobs()) add('geyser_probe', 'active', 'A Geyser probe is active or its cleanup is unresolved.');
  }
  return found;
}

// Synchronous check used by every refresh path: clears proven-stale states,
// then refuses with the structured blocker list if anything remains.
function gateRuntime(current, refresh, staleStates) {
  const cleared = staleStates.reconcile(current.mc);
  const blockers = collectBlockers(current);
  for (const item of cleared.blockers) {
    blockers.push({ kind: 'server_state', status: item.status, serverId: item.serverId,
      detail: `Server is ${item.state} and cannot be proven idle: ${item.reason}` });
  }
  if (blockers.length) throw new Error(refusalFor(blockers).reason);
  refresh.preflight(current.mc, current.ftp, current.config);
  return cleared.reconciled;
}
function refusalFor(blockers) {
  return { ok: false, blockers,
    reason: `Wait for ${blockers.length} blocker(s) to finish or be resolved before refreshing: ${blockers.map(describeBlocker).join('; ')}` };
}

// The operator console's `refreshCode` command: same evaluation and the same
// immediate recheck, with the snapshot and exit in one synchronous step.
function runLocalRefresh({ runtime: current, refresh = refreshCode, staleStates = require('./staleRuntimeStates'),
  exit = code => process.exit(code), log = console } = {}) {
  if (refresh.load()) throw new Error('An existing refresh handoff needs recovery first.');
  gateRuntime(current, refresh, staleStates);
  refresh.prepare(current.mc, current.ftp, current.config);
  log.log('Refreshing Quartz code; Minecraft and FTP containers remain running.');
  exit(75);
}

function createRefreshAction({ git = runGit, getRuntime = () => runtime, refresh = refreshCode,
  exit = code => process.exit(code), log = console, staleStates = require('./staleRuntimeStates') } = {}) {
  let pending = false;

  function currentRuntime() {
    const current = getRuntime();
    if (!current) throw new Error('Quartz refresh runtime is not ready. Start with node run.js.');
    if (refresh.load()) throw new Error('An existing refresh handoff needs recovery first.');
    return current;
  }
  const refusal = refusalFor;

  // Read-only view. Stale starting/stopping/installing states proven idle are
  // reported but do not block: execution clears them and rechecks.
  function review(current) {
    const blockers = collectBlockers(current);
    const stale = staleStates.inspect(current.mc);
    for (const item of stale.filter(entry => !entry.proven)) {
      blockers.push({ kind: 'server_state', status: item.status, serverId: item.serverId,
        detail: `Server is ${item.state} and cannot be proven idle: ${item.reason}` });
    }
    return { blockers, reconcilable: stale.filter(entry => entry.proven) };
  }

  async function inspect() {
    try {
      const current = currentRuntime();
      const { blockers, reconcilable } = review(current);
      if (blockers.length) return refusal(blockers);
      // Read-only container validation. A proposal must not write the recovery checkpoint.
      refresh.preflight(current.mc, current.ftp, current.config, { skipServers: reconcilable.map(item => item.serverId) });
      const branch = await git(['symbolic-ref', '--short', 'HEAD']);
      const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
      const dirty = await git(['status', '--porcelain', '--untracked-files=no']);
      if (dirty) return { ok: false, reason: 'The node has local tracked changes. Commit or resolve them before refreshing.' };
      const ahead = await git(['rev-list', '--count', '@{upstream}..HEAD']);
      if (Number(ahead) > 0) return { ok: false, reason: 'The node has local commits ahead of its upstream. Resolve them before refreshing.' };
      const staleNote = reconcilable.length
        ? ` Clears stale panel states first (proven idle: ${reconcilable.map(item => `server ${item.serverId} ${item.state}`).join(', ')}); no process is killed.` : '';
      return { ok: true, branch, upstream, currentCommit: await git(['rev-parse', 'HEAD']), reversible: false,
        staleStates: reconcilable.map(({ serverId, state }) => ({ serverId, state })),
        effect: `Runs git pull --ff-only on ${branch} from ${upstream}, then reloads Quartz while keeping Minecraft and FTP containers running. The panel/API is briefly unavailable. Does not install dependencies or build Observer.${staleNote}` };
    } catch (error) {
      return { ok: false, reason: error.message };
    }
  }

  // Synchronous gate used right before the pull, after it, and in the reload tick.
  function gate() {
    const current = currentRuntime();
    return { current, cleared: gateRuntime(current, refresh, staleStates) };
  }

  return {
    title: 'Pull and refresh the node codebase',
    description: 'Approval required through Vega. Runs git pull --ff-only on this node\'s configured upstream and reloads Quartz using the supervised refreshCode handoff. Keeps running Minecraft and FTP containers. Requires Docker mode, a supervised launcher, a clean tracked Git checkout, and idle downloads, backups, installations and FTP rebuilds. Does not install dependencies or build Observer. Submit node.refreshCode with empty args through propose_hosting_action. The response acknowledges the refresh request; verify node availability after reload.',
    params: {},
    preflight() {
      return pending ? { ok: false, reason: 'A node codebase refresh is already in progress.' } : inspect();
    },
    async execute(args, context) {
      if (pending) throw new Error('A node codebase refresh is already in progress.');
      if (!context || typeof context.afterResponse !== 'function') throw new Error('Node refresh requires an HTTP response handoff.');
      pending = true;
      try {
        const checked = await inspect();
        if (!checked.ok) throw new Error(checked.reason);
        // Clear proven-stale states and recheck everything immediately before pulling.
        const { cleared } = gate();
        await git(['pull', '--ff-only']);
        const commit = await git(['rev-parse', 'HEAD']);
        // Recheck runtime state after the network operation, before acknowledging.
        gate();
        context.afterResponse(() => {
          try {
            const { current: latest } = gate();
            refresh.prepare(latest.mc, latest.ftp, latest.config);
            log.log(`Refreshing Quartz after git pull (${commit}); Minecraft and FTP containers remain running.`);
            // No event-loop gap between the final snapshot and exit.
            exit(75);
          } catch (error) {
            pending = false;
            log.error('node.refreshCode reload cancelled after git pull:', error.message);
          }
        });
        return { done: false, accepted: true, pulled: true, previousCommit: checked.currentCommit, commit, clearedStaleStates: cleared,
          detail: 'Git pull completed. Quartz reload is queued after this response. Verify the node becomes available again; inspect node logs if reload is cancelled or startup fails.' };
      } catch (error) {
        pending = false;
        throw error;
      }
    },
  };
}

module.exports = { configure, responseContext, createRefreshAction, collectBlockers, runLocalRefresh };
