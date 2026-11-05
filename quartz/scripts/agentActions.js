const fs = require("fs");
const utils = require("../scripts/utils.js");
const readJSON = utils.readJSON;
const writeJSON = utils.writeJSON;
const mc = require("./mc.js");
const ftp = require("./ftp.js");
const restoreLib = require("../routes/server/restore.js");
const bootCheck = require("./bootCheck.js");

// The complete set of things an outside agent may ask this node to CHANGE.
//
// Everything else under /agent is a read, and that was a deliberate line:
// admin credentials prove who is asking, not that a write is safe to grant
// remotely. This module doesn't move that line so much as put a gate on it.
// Three properties make the difference:
//
//   1. It is a closed verb list, not a proxy. There is no "run this panel
//      route for me" - each verb below is a named, reviewed operation with a
//      fixed blast radius. Adding one is a code change someone reads.
//   2. Every verb has a preflight that runs first and separately. It reports
//      what the verb would do to this exact target right now, and refuses
//      ahead of time when the target doesn't exist or the operation makes no
//      sense in the current state. A caller can therefore show a human the
//      real consequence before anything happens - which is the whole design
//      of vega's approval queue on the other side.
//   3. Almost nothing here is autonomous. vega's MCP server cannot reach
//      these routes; it can only record a proposal for a human to approve,
//      and the approval is what calls this. The one exception is a verb
//      marked lowRisk: true, which routes/mcp.js also exposes as an MCP tool
//      an agent may call directly (still preflighted, still audit-logged).
//      That flag is for operations whose worst case is trivially undone and
//      touches no customer data - starting a stopped server qualifies,
//      stopping or restarting one (players get disconnected) does not.
//      server.clone is the second such verb, by the panel owner's explicit
//      decision: it only reads the source and writes only into a reserved
//      staff slot nothing else can occupy. server.killStaleStarting is a
//      separately requested exception with strict stale-state and listener checks;
//      it can still interrupt an unresponsive process.
//
// Verbs are deliberately narrow and reversible-ish. Deleting a server,
// deleting a backup, or anything that destroys customer data on one HTTP call
// is not here and should not be added - those stay in the panel behind a
// human who is looking at the screen.

/** A verb's preflight refusing outright. */
function refuse(reason) {
  return { ok: false, reason };
}

function serverExists(id) {
  return fs.existsSync(`servers/${id}/server.json`);
}

// mc.getState() returns strings - "false", "starting", "installing", "true",
// "stopping" - so a bare truthiness check reads a stopped server as running.
function isStopped(id) {
  const state = mc.getState(id);
  return !state || state === "false";
}

/** Loader caches that survive a software switch and break the next install. */
const LOADER_ARTIFACT_DIRS = ["libraries", ".fabric", "versions"];

function loaderArtifactPaths(id) {
  const found = [];
  for (const base of [`servers/${id}`, `servers/${id}/server`]) {
    for (const dir of LOADER_ARTIFACT_DIRS) {
      const target = `${base}/${dir}`;
      if (fs.existsSync(target)) found.push(target);
    }
  }
  return found;
}

function findAccountFile(accountSelector) {
  const stem = String(accountSelector || "").trim();
  if (!stem) return null;
  const direct = `accounts/${stem}.json`;
  if (fs.existsSync(direct)) return direct;

  // Fall back to a scan by billing email or internal id, matching what the
  // read routes accept - a caller holding one shouldn't need to know which.
  if (!fs.existsSync("accounts")) return null;
  const wanted = stem.toLowerCase();
  for (const file of fs.readdirSync("accounts")) {
    if (!file.endsWith(".json")) continue;
    const data = readJSON(`accounts/${file}`);
    if (!data) continue;
    if (String(data.email || "").toLowerCase() === wanted) return `accounts/${file}`;
    if (String(data.accountId || "") === stem) return `accounts/${file}`;
  }
  return null;
}

// { stem, data } for an account selector (file stem, billing email, or
// internal id) - stem is what routes/server/restore.js's exported functions
// call "email" throughout: not a literal email address, but the account
// file's name with ".json" stripped, e.g. "google:josephalikamoses@gmail.com".
// That's the same identity authenticate() in restore.js derives from a real
// customer's session headers; this is how an /agent caller supplies it
// instead, via findAccountFile()'s broader (email/id/stem) matching.
function resolveAccount(accountSelector) {
  const file = findAccountFile(accountSelector);
  if (!file) return null;
  const data = readJSON(file);
  if (!data) return null;
  return { file, data, stem: file.replace(/^accounts\//, "").replace(/\.json$/, "") };
}

const ACTIONS = {
  "node.refreshCode": require("./nodeRefreshAction.js").createRefreshAction(),
  "server.changeVersion": require("./serverVersionAction.js").createVersionAction(mc),
  // ---------------------------------------------------------------------
  // Server lifecycle
  // ---------------------------------------------------------------------
  "server.restart": {
    title: "Restart a server",
    description:
      "Stop a server and start it again. The ordinary first move for a server that is wedged, has a stale FTP mount, or picked up a config change that only applies at boot. Players online are disconnected.",
    params: { serverId: "The numeric server id." },
    preflight({ serverId }) {
      if (!serverExists(serverId)) return refuse(`No server ${serverId} exists on this node.`);
      const running = !isStopped(serverId);
      return {
        ok: true,
        currentState: running ? "running" : "stopped",
        effect: running
          ? `Server ${serverId} is running and will be stopped and started again. Anyone online is disconnected.`
          : `Server ${serverId} is not running, so this is just a start.`,
        reversible: true,
      };
    },
    execute({ serverId }) {
      return new Promise((resolve) => {
        mc.stopAsync(serverId, () => {
          mc.run(serverId, undefined, undefined, undefined, undefined, undefined, false);
          resolve({ done: true, detail: `Server ${serverId} was stopped and started again.` });
        });
      });
    },
  },

  "server.killStaleStarting": require("./staleStartKillAction.js").createStaleStartKillAction(mc),

  "server.start": {
    title: "Start a server",
    description:
      "Start a stopped server. Refuses if it is already running, starting, installing or stopping, so it never interrupts anything. Only asks the server to start - use server.verifyBoot or poll get_server_state/scan_server_log to see whether it actually came up.",
    params: { serverId: "The numeric server id." },
    // Starting a stopped server disconnects nobody and touches no files the
    // server wouldn't touch on any normal boot, and a stop undoes it - so an
    // agent may call this directly over MCP without a vega approval.
    lowRisk: true,
    mcpName: "start_server",
    preflight({ serverId }) {
      if (!/^\d+$/.test(String(serverId))) return refuse(`"${serverId}" is not a numeric server id.`);
      if (!serverExists(serverId)) return refuse(`No server ${serverId} exists on this node.`);
      if (!isStopped(serverId)) {
        return refuse(`Server ${serverId} is already "${mc.getState(serverId)}", not stopped - nothing to start.`);
      }
      return { ok: true, currentState: "stopped", effect: `Server ${serverId} will start.`, reversible: true };
    },
    execute({ serverId }) {
      mc.run(serverId, undefined, undefined, undefined, undefined, undefined, false);
      return { done: true, detail: `Server ${serverId} was asked to start.` };
    },
  },

  "server.stop": require("./serverStopAction.js").createStopAction(mc),

  // Copies a customer server into an isolated staff slot. lowRisk by the panel
  // owner's explicit decision - see the header of staffCloneAction.js for why
  // that holds (read-only on the source, writes only to a reserved id range).
  "server.clone": require("./staffCloneAction.js").createCloneAction(() => require("./staffClone.js").getDefault()),

  "geyser.probe": require("./geyserProbe.js").createProbeAction(() => require("./geyserProbe.js").getDefault()),

  "server.verifyBoot": {
    title: "Start a server and verify it boots successfully",
    description:
      "Starts a stopped server and watches it until it reaches an online state, crashes again, or times out - answering \"does this actually start, and if not, why\" in one call instead of hand-rolling a start + poll-getState + check-lastExit/logScan loop across several tool calls. Like server.restore, this is a background job: execute() starts the server and the watch, then returns a jobId right away - poll get_boot_check_progress (GET /agent/server/{id}/bootCheck/progress) for the outcome once it lands.\n" +
      "\n" +
      "job.outcome.status, once the job's status is \"done\":\n" +
      "  online        - it reached a fully online state. The boot succeeded.\n" +
      "  crashed       - it started (state went to starting/installing) and then stopped again before coming online. outcome.reason explains what kind of stop; outcome.lastExit carries the process's raw exit code/signal, and outcome.looksLikeOOM is true when the exit pattern (SIGKILL, or exit code 137) matches an out-of-memory kill rather than a config or mod problem - two very different next steps for a customer.\n" +
      "  never_started - the process never even entered a starting state within the launch grace period (90s, not configurable) - usually a port conflict or something wrong with the launch command itself, not something inside the server's own files.\n" +
      "  timed_out     - didn't reach online within the timeout (default 10 minutes; pass timeoutMs to raise it, capped at 20 minutes so a job can't run forever) - often just a large world or heavy modpack still loading, not necessarily a failure. Re-check get_server_state or scan_server_log afterwards to tell the two apart before reporting it as broken.\n" +
      "\n" +
      "For the actual WHY behind a crashed or timed_out result - real log lines, not just an exit code - follow up with scan_server_log, and with get_modpack_download_status/get_modpack_download_progress if a modpack install is involved (a download stuck mid-transfer is a very common cause here, and it shows up there, never in the exit code).\n" +
      "\n" +
      "Refuses outright if the server is already running (there's nothing to \"start\" - check get_server_state/scan_server_log for how it's doing right now instead) or if a boot check for this id is already in flight.",
    params: {
      serverId: "The numeric server id to start and watch.",
    },
    preflight({ serverId }) {
      if (!serverExists(serverId)) return refuse(`No server ${serverId} exists on this node.`);
      const state = mc.getState(serverId);
      if (state && state !== "false") {
        return refuse(
          `Server ${serverId} is already "${state}", not stopped. Stop it first, or just check get_server_state/scan_server_log if you want to know how it's doing right now.`
        );
      }
      const existing = bootCheck.jobs.get(String(serverId));
      if (existing && existing.status === "running") {
        return refuse(
          `A boot check for server ${serverId} is already running (job ${existing.id}). Poll get_boot_check_progress instead of starting a second one.`
        );
      }
      return {
        ok: true,
        currentState: "stopped",
        effect: `Server ${serverId} will be started and watched until it comes online, crashes, or times out (default 10 minutes).`,
        reversible: true,
      };
    },
    execute({ serverId, timeoutMs }) {
      const options = {};
      const parsedTimeout = parseInt(timeoutMs);
      if (Number.isFinite(parsedTimeout) && parsedTimeout > 0) {
        // Capped so a caller-supplied value can't leave a job (and the memory
        // it holds) running indefinitely.
        options.timeoutMs = Math.min(parsedTimeout, 20 * 60 * 1000);
      }
      const job = bootCheck.startBootCheck(serverId, options);
      return {
        done: true,
        jobId: job.id,
        detail: `Server ${serverId} was started; watching for it to come online. Poll get_boot_check_progress for the outcome.`,
      };
    },
  },

  "server.restore": {
    title: "Restore an expired or freed server",
    description:
      "Bring back a server whose lapsed subscription moved it to the trashbin (or, when there's no archive at all, carve out a fresh replacement slot for it) - the exact same flow routes/server/restore.js runs when a customer clicks \"Restore\" on their expired-server page. This calls that flow's own buildRestorePlan()/runRestore() functions rather than re-implementing them, so every nuance documented under \"Restoring an Expired Server\" in CLAUDE.md applies here unchanged. The ones worth knowing before proposing this:\n" +
      "\n" +
      "SLOT: the server's ORIGINAL id (servers/{serverId}) is only reused if it's still free or an abandoned empty folder. If another server, a live account reservation, or a restore already in flight holds that id, the job automatically finds the next untaken id in this node's slot range and restores there instead - it is NEVER refused just because the old slot is gone. Preflight surfaces this in advance as a warning (plan.slot.targetId / needsNewSlot) with the caveat that using a different slot changes the server's IP and releases any subdomain tied to the old one. This is re-verified a SECOND time, under a lock, at the instant the job actually claims a slot - a slot preflight reported free seconds earlier can be taken by another restore or a brand-new signup in the meantime, and it's the job's own re-check (not this preflight) that has the final say.\n" +
      "\n" +
      "WHEN IT REFUSES: only the \"archive\" (found in the trashbin) and \"missing\" (no archive AND no live server owned by this account - proceeds by creating a fresh one, since a slot with nothing recoverable in it isn't worth blocking on) kinds proceed. \"live\" (there's nothing to restore - it's already up) refuses as a no-op. \"conflict\" (a live server AND a trashbin archive both exist under this id - two copies of the customer's data) refuses outright and stays refused: resolving that is a judgment call about which copy to keep, which is exactly the kind of decision this codebase deliberately keeps behind a human in the panel (POST /server/restore/:id/conflict/resolve) rather than exposing as an agent verb. \"not_owned\" (id isn't on this account or any account sharing its billing email) also refuses outright.\n" +
      "\n" +
      "BILLING: on a provider-mode panel, restoring requires an active/trialing subscription (or free-tier slot allowance) covering it. past_due does NOT count as paid, on purpose - enforceSubscription() would just bin the server again on the very next sweep with no ended_at to measure a grace period from - so a payment that's merely stuck processing blocks with a distinct payment_pending reason instead of appearing to succeed and then expiring again in a day.\n" +
      "\n" +
      "WORLD DATA: the optional restoreWorld argument (default true - the safe reading of an unset value is \"keep the customer's world\") controls whether the archived world comes back. Passing restoreWorld: false does NOT delete anything - the old world is moved aside into trashbin/{id}-{owner}-world-{timestamp} and the server gets a fresh one, so getting this wrong costs a re-run, not data.\n" +
      "\n" +
      "SCOPE: resolved across the WHOLE group of accounts sharing this customer's billing email, same as every other trashbin-aware /agent route - the archive on disk is named after whichever login actually owned the server, which is not always the account handed to this verb.\n" +
      "\n" +
      "ASYNC: this is a background job, not an instant change - execute() only starts it (mirroring how the customer-facing POST /server/restore/:id itself answers 202 before the work is done) and returns a jobId immediately. Poll get_restore_progress (GET /agent/server/{id}/restore/progress) for its step-by-step status - it reads the SAME job map this starts, so a restore begun here is visible from the panel's own progress modal and vice versa.",
    params: {
      serverId: "The numeric server id to restore (its ORIGINAL id - the job decides on its own whether a different slot is actually needed; see the slot nuance above).",
      account: "Account file stem ({provider}:{identifier}), billing email, or internal account id of the (or a linked) owner. Use get_account_by_server first if only the server id is known.",
    },
    async preflight({ serverId, account }) {
      const resolved = resolveAccount(account);
      if (!resolved) return refuse(`No account on this node matches "${account}".`);

      const rawId = String(serverId);
      if (!/^\d+$/.test(rawId)) return refuse(`"${serverId}" isn't a numeric server id.`);

      let plan;
      try {
        plan = await restoreLib.buildRestorePlan(resolved.stem, resolved.data, rawId);
      } catch (err) {
        return refuse(`Could not build a restore plan for server ${rawId}: ${err.message}`);
      }

      if (!plan.canRestore) {
        return refuse(plan.blockers.map((b) => b.message).join(" "));
      }

      const slotNote =
        plan.slot.targetId && String(plan.slot.targetId) !== rawId
          ? ` Its original slot (#${rawId}) is currently taken, so it will be restored to the next free slot instead - #${plan.slot.targetId} - which changes its IP.`
          : ` It will be restored to its original slot, #${rawId}.`;
      const warningNote = plan.warnings.length
        ? ` Warnings: ${plan.warnings.map((w) => w.message).join(" ")}`
        : "";

      return {
        ok: true,
        currentState: plan.kind,
        effect:
          (plan.kind === "archive"
            ? `Server ${rawId} is sitting in the trashbin and will be moved back.`
            : `Server ${rawId} has no recoverable world data left, so a fresh server will be created in its place.`) +
          slotNote +
          warningNote,
        reversible: true,
        plan: restoreLib.publicPlan(plan),
      };
    },
    execute({ serverId, account, restoreWorld }) {
      const resolved = resolveAccount(account);
      const rawId = String(serverId);
      // Same default as the customer-facing route: an unset/non-false value
      // means "keep the world". Args arrive over HTTP/JSON, so both the
      // boolean and its stringified form are honoured.
      const keepWorld = !(restoreWorld === false || restoreWorld === "false");

      restoreLib.pruneJobs();
      const existing = restoreLib.restoreJobs.get(rawId);
      if (existing && existing.status === "running") {
        return {
          done: true,
          alreadyRunning: true,
          jobId: existing.id,
          detail: `A restore for server ${rawId} was already running; not starting a second one.`,
        };
      }
      // A finished job is history, not a result to replay - the same reason
      // the customer-facing POST discards it before starting a fresh one, so
      // a server that expired twice can actually be restored the second time.
      restoreLib.restoreJobs.delete(rawId);

      const job = restoreLib.createJob(rawId, resolved.stem);
      restoreLib.restoreJobs.set(rawId, job);
      // Deliberately not awaited - this mirrors POST /server/restore/:id,
      // which answers 202 immediately and lets the job run in the
      // background. The caller polls get_restore_progress for the outcome.
      restoreLib.runRestore(job, resolved.stem, resolved.data, rawId, keepWorld);

      return {
        done: true,
        jobId: job.id,
        detail: `Restore for server ${rawId} started (keeping ${keepWorld ? "its existing" : "a fresh"} world). Poll get_restore_progress for status.`,
      };
    },
  },

  // ---------------------------------------------------------------------
  // Repairs
  // ---------------------------------------------------------------------
  "server.setVoiceChatPort": require("./voiceChatPortAction.js").createVoicePortAction(mc),

  "server.clearLoaderArtifacts": {
    title: "Clear stale mod-loader install files",
    description:
      "Delete the libraries/, .fabric/ and versions/ caches under a server so the next start reinstalls its mod loader from scratch. This is the fix for a half-finished software or version switch, where the leftover cache makes the panel believe the new loader is already installed, the install step is skipped, and the server reports a bogus 'failed to install'. World data, plugins and mods are untouched.",
    params: { serverId: "The numeric server id." },
    preflight({ serverId }) {
      if (!serverExists(serverId)) return refuse(`No server ${serverId} exists on this node.`);
      const paths = loaderArtifactPaths(serverId);
      if (paths.length === 0) return refuse(`Server ${serverId} has no loader cache directories to clear.`);
      if (!isStopped(serverId)) {
        return refuse(`Server ${serverId} is running. Stop it first — deleting these directories under a live server corrupts the run.`);
      }
      return {
        ok: true,
        currentState: "stopped",
        effect: `Deletes ${paths.length} director${paths.length === 1 ? "y" : "ies"} (${paths.join(", ")}). They are rebuilt on the next start, which will take longer than usual.`,
        // Caches only - nothing here is customer data, so losing them costs
        // one slower boot rather than anything unrecoverable.
        reversible: true,
        paths,
      };
    },
    execute({ serverId }) {
      const paths = loaderArtifactPaths(serverId);
      for (const target of paths) fs.rmSync(target, { recursive: true, force: true });
      return { done: true, detail: `Cleared ${paths.length} loader cache director${paths.length === 1 ? "y" : "ies"}.`, paths };
    },
  },

  "server.remountFtp": {
    title: "Rebuild FTP mounts",
    description:
      "Rebuild this node's FTP mount table. Fixes the 'my files are empty over FTP' case, where a server folder was created after the last mount rebuild and the FTP container is holding a stale empty bind mount for it. Does not touch any server process or any file.",
    params: { serverId: "The numeric server id, used to check the mount is actually stale." },
    preflight({ serverId }) {
      if (!serverExists(serverId)) return refuse(`No server ${serverId} exists on this node.`);
      const mounted = ftp.isServerMounted(serverId);
      if (mounted) {
        return refuse(`Server ${serverId} is already mounted for FTP, so a rebuild would not change anything for it.`);
      }
      return {
        ok: true,
        currentState: "not mounted",
        effect: "Rebuilds the FTP mount table for every server on this node. Active FTP sessions are interrupted and can reconnect immediately. No server process and no file is touched.",
        reversible: true,
      };
    },
    async execute() {
      await ftp.startFtpServer();
      return { done: true, detail: "FTP mount table rebuilt." };
    },
  },

  // ---------------------------------------------------------------------
  // Account
  // ---------------------------------------------------------------------
  "account.resetPasswordAttempts": {
    title: "Give back password-reset attempts",
    description:
      "Set an account's used password-reset attempts back to zero. The self-service reset flow allows five, and a customer who has burned all five is locked out of it entirely with no way back except support. Grants nothing else — it does not change the password, clear the session token, or grant any access.",
    params: { account: "Account file stem ({provider}:{identifier}), billing email, or internal account id." },
    preflight({ account }) {
      const file = findAccountFile(account);
      if (!file) return refuse(`No account on this node matches "${account}".`);
      const data = readJSON(file);
      const attempts = data.resetAttempts || 0;
      if (attempts === 0) return refuse(`That account has not used any reset attempts, so there is nothing to give back.`);
      return {
        ok: true,
        currentState: `${attempts} of 5 attempts used`,
        effect: `Sets resetAttempts back to 0 for ${file.replace(/^accounts\//, "").replace(/\.json$/, "")}, letting them use the self-service password reset again.`,
        reversible: true,
      };
    },
    execute({ account }) {
      const file = findAccountFile(account);
      const data = readJSON(file);
      const before = data.resetAttempts || 0;
      data.resetAttempts = 0;
      writeJSON(file, data);
      return { done: true, detail: `resetAttempts went from ${before} to 0.` };
    },
  },

  "account.grantFreeServer": {
    title: "Grant a free server slot",
    description:
      "Add one to an account's freeServers count - the same field server creation gates on (`activeSubs + freeServers > servers.length`) and the one the duplicate-email migration credits. Only that JSON value changes: no server is created, restored, or started, and no subscription is touched.",
    params: { account: "Account file stem ({provider}:{identifier}), billing email, or internal account id." },
    preflight({ account }) {
      const file = findAccountFile(account);
      if (!file) return refuse(`No account on this node matches "${account}".`);
      const data = readJSON(file);
      const current = data.freeServers || 0;
      return {
        ok: true,
        currentState: `${current} free server slot${current === 1 ? "" : "s"}`,
        effect: `Sets freeServers to ${current + 1} for ${file.replace(/^accounts\//, "").replace(/\.json$/, "")}. Grants a slot allowance only - does not create or restore a server.`,
        reversible: true,
      };
    },
    execute({ account }) {
      const file = findAccountFile(account);
      const data = readJSON(file);
      const before = data.freeServers || 0;
      data.freeServers = before + 1;
      writeJSON(file, data);
      return { done: true, detail: `freeServers went from ${before} to ${data.freeServers}.` };
    },
  },
};

/** Descriptors for GET /agent/actions — the same shape /agent/catalog uses. */
function descriptors() {
  return Object.entries(ACTIONS).map(([verb, action]) => ({
    verb,
    title: action.title,
    description: action.description,
    lowRisk: !!action.lowRisk,
    params: Object.entries(action.params || {})
      .map(([key, description]) => ({ key, description, required: true }))
      .concat(Object.entries(action.optionalParams || {}).map(([key, description]) => ({ key, description, required: false }))),
  }));
}

function get(verb) {
  return ACTIONS[verb] || null;
}

/** Missing required params, so a caller gets one clear answer rather than a crash. */
function missingParams(action, args) {
  return Object.keys(action.params || {}).filter((key) => {
    const value = args ? args[key] : undefined;
    return value === undefined || value === null || String(value).trim() === "";
  });
}

/** Verbs an agent may run directly over MCP, without a human approval. */
function lowRiskActions() {
  return Object.entries(ACTIONS)
    .filter(([, action]) => action.lowRisk)
    .map(([verb, action]) => ({ verb, action }));
}

/**
 * Validate, preflight, audit-log and execute one verb. Shared by
 * POST /agent/actions/:verb/run and routes/mcp.js's low-risk action tools so
 * the two paths can't disagree about what gets refused or recorded.
 * Resolves to { status, body } - an HTTP status and a JSON body.
 */
async function runAction(verb, args, who, context) {
  const action = get(verb);
  if (!action) {
    return { status: 404, body: { error: `No such action "${verb}".`, reason: "unknown_action" } };
  }

  args = args || {};
  const missing = missingParams(action, args);
  if (missing.length) {
    return { status: 400, body: { error: `Missing required parameter(s): ${missing.join(", ")}`, reason: "missing_params" } };
  }

  let preflight;
  try {
    preflight = await action.preflight(args);
  } catch (err) {
    console.error(`[agent] preflight for ${verb} threw:`, err);
    return { status: 500, body: { error: "The preflight check itself failed, so nothing was run.", reason: "preflight_error" } };
  }

  if (!preflight.ok) {
    return { status: 409, body: { error: preflight.reason, reason: "preflight_refused", verb, ran: false } };
  }

  // Writes are worth a record whoever made them, including loopback callers -
  // unlike the read audit in routes/agent.js, which skips local traffic.
  console.log(`[agent] ACTION ${verb} by ${who || "local"} args=${JSON.stringify(args)}`);

  try {
    // `who` is the audit label ("<account> via mcp"); verbs that record their
    // own provenance (server.clone) take it as the third argument.
    const result = await action.execute(args, context, who);
    return { status: 200, body: { verb, title: action.title, ran: true, preflight, ...result } };
  } catch (err) {
    console.error(`[agent] action ${verb} threw:`, err);
    return { status: 500, body: { error: "The action failed while running.", reason: "execute_error", ran: true, done: false } };
  }
}

module.exports = { ACTIONS, descriptors, get, missingParams, lowRiskActions, runAction };
