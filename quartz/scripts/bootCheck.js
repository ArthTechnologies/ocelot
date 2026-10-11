// Background job bookkeeping for "did this server actually boot" checks,
// used by the server.verifyBoot agent action (scripts/agentActions.js) and
// its companion progress read route (routes/agent.js's
// GET /server/:id/bootCheck/progress). There's no customer-facing feature
// this attaches to - a boot check is purely a diagnostic an agent runs on
// someone's behalf - so unlike routes/server/restore.js's restoreJobs this
// has no router of its own to live inside. Same shape (a Map keyed by
// server id, a status, a retention window) for the same reason: a boot can
// take minutes, so the write that starts it has to return immediately and
// let the caller poll for the outcome.

const mc = require("./mc.js");

const JOB_RETENTION_MS = 1000 * 60 * 15; // same window restore.js's jobs use
const jobs = new Map(); // serverId -> job

function pruneJobs() {
  for (const [key, job] of jobs) {
    if (job.status === "running") continue;
    if (Date.now() - (job.finishedAt || job.startedAt) > JOB_RETENTION_MS) {
      jobs.delete(key);
    }
  }
}

function publicJob(job) {
  return {
    jobId: job.id,
    serverId: job.serverId,
    status: job.status, // "running" | "done"
    outcome: job.outcome, // null while running; see mc.js's waitForBootOutcome for the shape once done
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

// Starts the server and watches it until it comes online, crashes, or the
// check times out (scripts/mc.js's waitForBootOutcome). Returns the job
// immediately - the outcome lands on it asynchronously once the watch
// settles. Callers (scripts/agentActions.js) are expected to have already
// preflighted that the server exists, is stopped, and has no boot check
// already running for it - this does not re-check any of that itself.
function startBootCheck(serverId, options) {
  const id = String(serverId);
  pruneJobs();

  const job = {
    id: `bootcheck_${id}_${Date.now()}`,
    serverId: id,
    status: "running",
    outcome: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  jobs.set(id, job);

  mc.run(id, undefined, undefined, undefined, undefined, undefined, false);
  job.completion = mc.waitForBootOutcome(id, options).then((outcome) => {
    job.status = "done";
    job.outcome = outcome;
    job.finishedAt = Date.now();
    return outcome;
  });

  return job;
}

module.exports = { jobs, pruneJobs, publicJob, startBootCheck };
