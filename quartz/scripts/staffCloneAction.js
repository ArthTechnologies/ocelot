// "server.clone" for /agent/actions, exposed to MCP as the clone_server tool.
//
// Unlike every other write verb it is lowRisk: an agent calls it directly over
// MCP with no Vega proposal or human approval. That is a deliberate decision
// by the panel owner, and it rests on what the verb can and cannot do:
//
//   - it only READS the source server (no stop, save, restart or edit);
//   - it writes only into a reserved staff slot id range that no customer can
//     be assigned, in a folder that did not exist before;
//   - it cannot overwrite or delete anything, and a failed clone removes only
//     its own partial output;
//   - the clone is created stopped and carries none of the source's account,
//     billing or subdomain data.
//
// It does fill disk (bounded by the clone size limit, free-space check and slot
// count), which is why the engine in staffClone.js owns those limits. There is
// no preflight/proposal stage in front of a person: preflight() below is the
// same refusal check every verb runs, only ever answering "can this run now".

function createCloneAction(getEngine) {
  return {
    title: "Clone a server into a staff experiment slot",
    description:
      "Copies one customer server's on-disk data - world(s), mods/plugins, configs and the loader files needed to reproduce it - into a reserved, isolated STAFF SLOT that staff can inspect and experiment on, without touching the customer's server. " +
      "The source is only read: it is not stopped, saved, restarted or edited. The clone is created STOPPED and is never started automatically; start it with start_server (or server.verifyBoot) once the job is done, read it with the ordinary read tools using the returned cloneId, and look at its `clone` block in get_server_config for where it came from.\n" +
      "\n" +
      "This is a background job: it answers immediately with cloneId and jobId. Poll get_clone_progress (id = cloneId) until status is done or failed; list_server_clones shows every slot.\n" +
      "\n" +
      "LIVE SOURCES ARE NOT SNAPSHOTS: if the source is running, world files are being written while they are copied, so the copy can be inconsistent or half-saved. The job's result says whether the source was running and lists any files that changed during the copy (`consistency`, `changedDuringCopy`). Treat a clone of a running server as a best-effort copy for investigation, never as a backup - and prefer cloning a stopped server when the question is about its world.\n" +
      "\n" +
      "WHAT IS COPIED: everything under the server folder except logs, scratch/temp space, panel bookkeeping, session locks and the launcher jar (rebuilt on start). Symbolic links and non-regular files are never followed or copied and are listed under `skipped`. " +
      "WHAT IS NOT CARRIED OVER: the owner's account, allowed accounts, plan/Stripe entitlement, subdomain and any restart-intent record. The clone gets a fresh id and ports, adminServer/staffClone markers (so billing, backups, the watchdog and boot auto-start all skip it), at most 8 GB RAM and 2 CPU cores.\n" +
      "\n" +
      "LIMITS: the source may hold at most 16 GB, decimal (staffCloneMaxGB in config.txt; the clone starts under that limit plus 1 GB), 16 slots exist (staffCloneSlots), two jobs run at once, disk is reserved per job and the copy refuses (or stops, if the source grows while being copied) rather than leave less than a 5 GB margin. Clones are never deleted by agents or automatically; an operator frees a slot with the removeStaffClone console command. It refuses a source that is itself a clone or checker slot, a freed (trashbin) server, or one already being cloned.",
    params: { serverId: "The numeric id of the customer server to clone (the SOURCE, as in servers/{id}). Not a path." },
    optionalParams: { label: "Optional short note for staff, e.g. \"ticket #600 voice chat\" (max 60 characters; letters, numbers, spaces and _ . : # @ / - only)." },
    lowRisk: true,
    idempotent: false, // every call makes another clone
    mcpName: "clone_server",
    preflight(args) {
      return getEngine().preflight({ serverId: args.serverId, label: args.label });
    },
    execute(args, context, who) {
      const result = getEngine().start({ serverId: args.serverId, label: args.label }, who);
      if (!result.ok) throw new Error(result.reason);
      const job = result.job;
      return {
        done: true,
        cloneId: String(job.slotId),
        jobId: job.id,
        sourceId: job.sourceId,
        sourceState: result.sourceState,
        liveSource: result.sourceState !== "false",
        detail:
          `Cloning server ${job.sourceId} into staff slot ${job.slotId}. Poll get_clone_progress with id ${job.slotId}; ` +
          `when it is done the clone is stopped - start it with start_server.` +
          (result.sourceState !== "false"
            ? " The source is running, so this is a best-effort live copy, not a consistent snapshot."
            : ""),
      };
    },
  };
}

module.exports = { createCloneAction };
