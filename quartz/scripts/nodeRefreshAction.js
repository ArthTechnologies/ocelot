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

function createRefreshAction({ git = runGit, getRuntime = () => runtime, refresh = refreshCode,
  exit = code => process.exit(code), log = console } = {}) {
  let pending = false;

  function checkRuntime() {
    const current = getRuntime();
    if (!current) throw new Error('Quartz refresh runtime is not ready. Start with node run.js.');
    if (refresh.load()) throw new Error('An existing refresh handoff needs recovery first.');
    const backups = current.backups.getProgressSummary();
    if (current.modpackChecker.isRunning() || current.scraper.isRunning() || backups.cycle.running ||
        backups.servers.some(server => server.status === 'in_progress') ||
        (current.staffClone && current.staffClone.hasActiveJobs()) ||
        (current.geyserProbe && current.geyserProbe.hasActiveJobs())) {
      throw new Error('Wait for modpack checks, downloads, backups, staff clone jobs and Geyser probes to finish before refreshing.');
    }
    return current;
  }

  async function inspect() {
    try {
      const current = checkRuntime();
      // Read-only container validation. A proposal must not write the recovery checkpoint.
      refresh.preflight(current.mc, current.ftp, current.config);
      const branch = await git(['symbolic-ref', '--short', 'HEAD']);
      const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
      const dirty = await git(['status', '--porcelain', '--untracked-files=no']);
      if (dirty) return { ok: false, reason: 'The node has local tracked changes. Commit or resolve them before refreshing.' };
      const ahead = await git(['rev-list', '--count', '@{upstream}..HEAD']);
      if (Number(ahead) > 0) return { ok: false, reason: 'The node has local commits ahead of its upstream. Resolve them before refreshing.' };
      return { ok: true, branch, upstream, currentCommit: await git(['rev-parse', 'HEAD']), reversible: false,
        effect: `Runs git pull --ff-only on ${branch} from ${upstream}, then reloads Quartz while keeping Minecraft and FTP containers running. The panel/API is briefly unavailable. Does not install dependencies or build Observer.` };
    } catch (error) {
      return { ok: false, reason: error.message };
    }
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
        await git(['pull', '--ff-only']);
        const commit = await git(['rev-parse', 'HEAD']);
        // Recheck runtime state after the network operation, before acknowledging.
        const current = checkRuntime();
        refresh.preflight(current.mc, current.ftp, current.config);
        context.afterResponse(() => {
          try {
            const latest = checkRuntime();
            refresh.prepare(latest.mc, latest.ftp, latest.config);
            log.log(`Refreshing Quartz after git pull (${commit}); Minecraft and FTP containers remain running.`);
            // No event-loop gap between the final snapshot and exit.
            exit(75);
          } catch (error) {
            pending = false;
            log.error('node.refreshCode reload cancelled after git pull:', error.message);
          }
        });
        return { done: false, accepted: true, pulled: true, previousCommit: checked.currentCommit, commit,
          detail: 'Git pull completed. Quartz reload is queued after this response. Verify the node becomes available again; inspect node logs if reload is cancelled or startup fails.' };
      } catch (error) {
        pending = false;
        throw error;
      }
    },
  };
}

module.exports = { configure, responseContext, createRefreshAction };
