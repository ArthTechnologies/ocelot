// The single, authoritative description of every read-only capability this
// node exposes under /agent.
//
// It used to live inside routes/mcp.js, which meant three hand-maintained
// copies of the same list existed across two repos: the routes themselves in
// routes/agent.js, the MCP tool entries here, and a mirrored catalog in
// vega's app/data/agent-functions.ts. They drifted - vega ended up
// advertising sixteen functions this node has never implemented. So the list
// lives here, one module required by everything that needs it:
//
//   - routes/mcp.js       turns each entry into an MCP tool
//   - routes/agent.js     serves the whole thing at GET /agent/catalog, so a
//                         remote consumer (vega) can discover what THIS node
//                         can do instead of hardcoding what some node could
//                         do at the time its own copy was written
//
// That last point is the one that matters at fleet scale: us-dallas-1, -2 and
// -3 do not upgrade in lockstep, so "what functions exist" is a per-node
// question with a per-node answer, and only the node can answer it.
//
// Every entry is a GET and every entry is a pure read. A route's path params
// are written {like_this}; they are substituted out of the tool's arguments,
// and every argument that isn't a path param becomes a query param, which is
// exactly the shape the /agent routes already take.
//
// Fields:
//   id          stable kebab-case identifier, shared with vega's catalog.
//               Never renamed - vega stores these in AI-generated resolution
//               steps, so a rename orphans historical records.
//   name        the MCP tool name.
//   title       "Category > Human Name"; the category prefix is what the
//               catalog endpoint splits on, so keep the " > " separator.
//   route       path under /agent, with {placeholders} for path params.
//   inputSchema JSON Schema for the tool's arguments.

const SERVER_ID = {
  type: "string",
  description: "The numeric server id, as it appears in servers/{id} and in the panel URL.",
};
const ACCOUNT_SELECTOR = {
  email: {
    type: "string",
    description: "The account's billing email.",
  },
  accountId: {
    type: "string",
    description:
      "The account's internal UUID, or its file stem in {provider}:{identifier} form (e.g. \"discord:6iq_\").",
  },
  account: {
    type: "string",
    description:
      "The account file stem, {provider}:{identifier} (e.g. \"discord:6iq_\"). For email/google accounts an externally-held id is often a lossy prefix of the real one - pass the full stem or use email instead.",
  },
};
const ACCOUNT_LOOKUP_NOTE =
  "Identify the account by any one of email, accountId or account.";

const TOOLS = [
  {
    id: "node-player-counts", name: "get_node_player_counts",
    title: "Node > Get Player Counts",
    description: "Fresh node-local Java status-ping advertised counts for up to 100 numeric server directories, with stopped and unknown states distinct from zero. No player names or status text are returned. The total is null unless the entire node is covered and every count is known; use nextOffset for later pages. Results can change while sampling and status counts are server-reported.",
    route: "/node/player-counts",
    inputSchema: { type: "object", properties: { offset: { type: "integer", minimum: 0, description: "Zero-based server offset; defaults to 0." } } },
  },
  {
    id: "server-creation-survey", name: "survey_server_creation",
    title: "Server > Creation Failure Survey",
    description: "Read-only snapshot of server existence, customer access and creation blockers for the exact login account. No credentials or customer files are changed. Omitting creation inputs yields uncertainty when they matter.",
    route: "/server/{id}/creationSurvey",
    inputSchema: { type: "object", properties: { id: SERVER_ID,
      account: { type: "string", description: "Exact account file stem for the login being tested, e.g. email:person@example.com." },
      name: { type: "string", description: "Proposed server name." },
      software: { type: "string", description: "Proposed server software." },
      version: { type: "string", description: "Proposed server version." }
    }, required: ["id", "account"] },
  },
  {
    id: "server-joinability-survey", name: "survey_server_joinability",
    title: "Server > Joinability Survey",
    description: "Read-only Java status-ping and best-effort Bedrock RakNet Unconnected Ping evidence for one server, plus whitelist/Geyser config facts. Runs from this node itself (vantage: node-local) and CANNOT establish public/customer-side reachability. Never sends a login packet on either edition; only probes this server's derived game port or an identified published Bedrock port on 127.0.0.1. A SUCCESS result is not proof a player can join; a NO_RESPONSE result on UDP is not proof the port is closed. See the response's own `limitations` array.",
    route: "/server/{id}/joinabilitySurvey",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "server-sftp-survey", name: "survey_server_sftp",
    title: "Server > SFTP Connection Survey",
    description: "Authenticate to the node-local SFTP service as the selected account and compare its server directory listing with the local slot. Does not return credentials or file contents; a matching empty directory can be valid. Not a test of public reachability.",
    route: "/server/{id}/sftpSurvey",
    inputSchema: { type:"object", properties:{ id:SERVER_ID, account:{ type:"string", description:"Exact account file stem that lists this server." } }, required:["id","account"] },
  },
  // -------------------------------------------------------------------------
  // Billing
  // -------------------------------------------------------------------------
  {
    id: "clone-link",
    name: "get_clone_access_link",
    title: "Clone > Get Observer Access Link",
    description: "A navigation link for a human administrator to claim a staff clone in Observer and open its normal server page. Contains no credentials; the human must sign in as an administrator on this node.",
    route: "/server/{id}/clone/link",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "stripe-subscriptions",
    name: "get_stripe_subscriptions",
    title: "Billing > Get Stripe Subscriptions",
    description:
      "A person's complete Stripe subscription history and status (active, cancelled, past_due, trialing), with billing period, cancellation reason and per-item price/interval. Stripe makes a new customer for every new checkout, so one billing email can have several customers: this returns ALL of them under `customers` (oldest first, each with every subscription, status=all) and flattens the subscriptions too; check `customerCount`, `emailSearched` and `incomplete` before saying how many subscriptions someone has. Use this to answer whether a customer is actually paying, when they cancelled, or why a server expired. " +
      ACCOUNT_LOOKUP_NOTE +
      " A Stripe customerId can be passed directly to skip the account lookup.",
    route: "/stripe/subscriptions",
    inputSchema: {
      type: "object",
      properties: {
        ...ACCOUNT_SELECTOR,
        customerId: { type: "string", description: "A Stripe customer id (cus_...), used directly." },
      },
    },
  },

  // -------------------------------------------------------------------------
  // Account
  // -------------------------------------------------------------------------
  {
    id: "account-object",
    name: "get_account",
    title: "Account > Get Account Object",
    description:
      "One account's core fields: internal id, billing email, login type, the server ids it owns, free-slot count, last sign-in and admin flag. Never returns the password, salt or session token. " +
      ACCOUNT_LOOKUP_NOTE,
    route: "/account",
    inputSchema: { type: "object", properties: { ...ACCOUNT_SELECTOR } },
  },
  {
    id: "account-linked",
    name: "get_linked_accounts",
    title: "Account > Get Linked Accounts",
    description:
      "Every account file sharing this account's billing email - the duplicate email/Discord/Google signup case. Subscriptions and server ownership resolve across the whole email group, so check this before concluding a customer doesn't own or pay for something. " +
      ACCOUNT_LOOKUP_NOTE,
    route: "/account/linked",
    inputSchema: { type: "object", properties: { ...ACCOUNT_SELECTOR } },
  },
  {
    id: "account-customer-logs",
    name: "get_customer_logs",
    title: "Account > Get Customer Logs",
    description:
      "Read-only customer event log for an account: recorded attempts and outcomes (including failures, with HTTP status, message and error summary) of server creation, server deletion or trashing, and subscription changes (plan change, cancel, pause, resume), newest first. Use it to investigate what happened in the past. Only events after this logging shipped exist; unauthenticated checkout and referral-coupon calls are not recorded; secrets and payment details are redacted. By default includes every account sharing the billing email (set linked=false for one). " +
      ACCOUNT_LOOKUP_NOTE,
    route: "/account/logs",
    inputSchema: {
      type: "object",
      properties: {
        ...ACCOUNT_SELECTOR,
        linked: { type: "boolean", description: "Include accounts sharing the billing email (default true)." },
        event: { type: "string", description: "Filter by event, e.g. server.create, server.delete, server.trash, subscription.cancel." },
        outcome: { type: "string", description: "Filter by outcome: success, failure or aborted (attempt rows have phase \"attempt\")." },
        since: { type: "string", description: "Only entries at or after this ISO timestamp." },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Entries per account (default 100)." },
        offset: { type: "integer", minimum: 0, description: "Entries to skip per account, for paging." },
      },
    },
  },
  {
    id: "account-resetstate",
    name: "get_account_reset_state",
    title: "Account > Get Reset State",
    description:
      "Password-reset state for an account: how many reset attempts have been used, whether they're exhausted, whether a session token is currently set, and the Stripe customer's creation date (the value the self-service reset flow checks a customer's answer against). " +
      ACCOUNT_LOOKUP_NOTE,
    route: "/account/resetState",
    inputSchema: { type: "object", properties: { ...ACCOUNT_SELECTOR } },
  },
  {
    id: "account-servers",
    name: "get_owned_servers",
    title: "Account > Get Owned Servers",
    description:
      "The servers an account's file references, each joined against that server's own server.json - name, software, version, live run state - and flagged with ownerMismatch where the server records a different owner. Entries marked missing have no live folder (a freed or never-created slot); check trashed - a freed server's files usually still exist in the trashbin for a long time after expiry (nothing purges them automatically), so missing+trashed:true still has name/software/version/archivedAt filled in, and use get_trashed_server_info for the rest. missing+trashed:false means there is genuinely nothing on disk. " +
      ACCOUNT_LOOKUP_NOTE,
    route: "/account/servers",
    inputSchema: { type: "object", properties: { ...ACCOUNT_SELECTOR } },
  },
  {
    id: "account-byserver",
    name: "get_account_by_server",
    title: "Account > Get Account By Server",
    description:
      "The account owning a given server id, resolved from the server's own recorded owner and falling back to a scan of every account's server list. Still works after the server has been freed - it checks the trashbin archive when the live folder is gone, and the response's trashed/archivedAt fields say so. Use this when a ticket names only a server.",
    route: "/account/byServer",
    inputSchema: {
      type: "object",
      properties: { serverId: SERVER_ID },
      required: ["serverId"],
    },
  },
  {
    id: "account-impersonatelink",
    name: "get_admin_impersonate_link",
    title: "Account > Get Admin Impersonate Link",
    description:
      "The Observer admin-impersonate URL for an account - opening it signs you in to the panel as that customer. The URL embeds the account's live session token, so it is a credential: hand it only to the admin who asked, don't paste it into tickets or notes. Returns no_token if the account has never signed in. " +
      ACCOUNT_LOOKUP_NOTE,
    route: "/account/impersonateLink",
    inputSchema: { type: "object", properties: { ...ACCOUNT_SELECTOR } },
  },

  // -------------------------------------------------------------------------
  // Server
  // -------------------------------------------------------------------------
  {
    id: "server-backups", name: "get_server_backups", title: "Server > Get Backups",
    description: "Read-only inventory of this node's world-only ZIP backups for a server slot, newest first, with sizes, dates and current in-memory job progress. No keys or download URLs. Missing directories return an empty inventory; read failures are errors. Backups are keyed by reusable slot id, NOT customer: confirm ownership separately. Presence does not prove completion or restorability. Retention is space-based, with no recorded expiry. limit defaults to 50 (max 200); use nextOffset to paginate.",
    route: "/server/{id}/backups",
    inputSchema: { type: "object", properties: { id: SERVER_ID, limit: { type: "integer", minimum: 1, maximum: 200 }, offset: { type: "integer", minimum: 0, maximum: 1000000 } }, required: ["id"] },
  },
  {
    id: "server-backup-contents", name: "list_backup_contents", title: "Server > List Backup Contents",
    description: "Read-only ZIP directory listing for a backup timestamp returned by get_server_backups: paths and compressed/uncompressed sizes. Never downloads, extracts, restores, or reads file payloads. CRCs and restorability are NOT verified; paths are untrusted metadata. Refuses a known in-progress backup, unsafe identifiers and symlinks. limit defaults to 100 (max 500); use nextOffset to paginate, up to offset 100000.",
    route: "/server/{id}/backups/{timestamp}/contents",
    inputSchema: { type: "object", properties: { id: SERVER_ID, timestamp: { type: "string", description: "Exact timestamp from the backup inventory." }, limit: { type: "integer", minimum: 1, maximum: 500 }, offset: { type: "integer", minimum: 0, maximum: 100000 } }, required: ["id", "timestamp"] },
  },
  {
    id: "server-backup-progress", name: "get_backup_progress", title: "Server > Get Backup Progress",
    description: "Current in-memory backup job status, progress, counts and sanitized failure message for one server slot. Read only. Null means no retained state, not that no backup ran: success is kept only briefly and all state is lost on restart. No historical logs are persisted by the backup system.",
    route: "/server/{id}/backups/progress",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "server-state",
    name: "get_server_state",
    title: "Server > Get State",
    description:
      "A server's current run state (e.g. running, starting, false for stopped), read from the panel's live in-memory state rather than from disk.",
    route: "/server/{id}/state",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "server-restart-survey", name: "survey_server_restart",
    title: "Server > Restart and Storage Evidence",
    description: "Bounded, read-only server storage, startup limit, watchdog snapshot, scoped schedules, panel lifecycle observations and exact-mount Docker state/events. History may be missing and does not prove an initiator. No file contents or task commands are returned.",
    route: "/server/{id}/restartSurvey",
    inputSchema: { type:"object", properties:{ id:SERVER_ID }, required:["id"] },
  },
  {
    id: "server-lastexit",
    name: "get_server_last_exit",
    title: "Server > Get Last Exit Info",
    description:
      "How a server's process last exited - exit code and signal, including whether it looks like an out-of-memory kill. The first thing to check for \"it keeps stopping on its own\".",
    route: "/server/{id}/lastExit",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "server-terminaltail",
    name: "get_server_terminal_tail",
    title: "Server > Get Terminal Tail",
    description:
      "The last N characters of a server's raw console output, exactly as the process wrote it. Use get_server_console instead when you want it cleaned up the way the panel's terminal shows it.",
    route: "/server/{id}/terminalTail",
    inputSchema: {
      type: "object",
      properties: {
        id: SERVER_ID,
        chars: { type: "integer", description: "How many trailing characters to return (default 4000)." },
      },
      required: ["id"],
    },
  },
  {
    id: "server-console",
    name: "get_server_console",
    title: "Server > Get Console Stream",
    description:
      "The same console output as get_server_terminal_tail, run through the same simplification the panel's own terminal view uses. Reading this does not consume the panel's terminal cursor.",
    route: "/server/{id}/console",
    inputSchema: {
      type: "object",
      properties: {
        id: SERVER_ID,
        chars: { type: "integer", description: "How many trailing characters to read (default 4000)." },
      },
      required: ["id"],
    },
  },
  {
    id: "server-config",
    name: "get_server_config",
    title: "Server > Get Server Config",
    description:
      "A server's configuration: software, version, RAM/CPU overrides, subdomain, special plugins and datapacks - plus leftoverSignals, on-disk traces of a PREVIOUS server software (Bukkit/Paper config files, a non-empty plugins folder, extra world datapacks, stray loader jars) and any Paper version history. A server switched between stacks very often keeps booting against the old stack's files, which is a common silent cause of startup failure. Works on a freed server too - falls back to its trashbin archive when the live folder is gone (see trashed in the response).",
    route: "/server/{id}/config",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "server-loaderbuild",
    name: "get_server_loader_build",
    title: "Server > Get Loader Build Info",
    description:
      "For a Forge or NeoForge server: which loader build the launch command would pick, every build present on disk, and whether each has the unix_args.txt file the launch line points at. A missing arg file is why a modded server \"starts and immediately stops\". Works on a freed server too - falls back to its trashbin archive when the live folder is gone (see trashed in the response).",
    route: "/server/{id}/loaderBuild",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "server-fileexists",
    name: "get_server_file_existence",
    title: "Server > Get File Existence",
    description:
      "Whether one path under a server's folder exists, and its size and modified time. Path is relative to the server root and cannot escape it. Works on a freed server too - falls back to its trashbin archive when the live folder is gone (see trashed in the response).",
    route: "/server/{id}/fileExists",
    inputSchema: {
      type: "object",
      properties: {
        id: SERVER_ID,
        path: { type: "string", description: "Path relative to the server folder, e.g. \"logs/latest.log\"." },
      },
      required: ["id", "path"],
    },
  },
  {
    id: "server-listdir",
    name: "list_server_directory",
    title: "Server > List Directory",
    description:
      "The immediate contents of one directory under a server's folder - name, file/dir, size, modified time - non-recursive, capped at 500 entries. Use it to see what is actually on disk: mods, datapacks, crash reports, leftover config. Defaults to the server root. Works on a freed server too - falls back to its trashbin archive when the live folder is gone (see trashed in the response).",
    route: "/server/{id}/listDir",
    inputSchema: {
      type: "object",
      properties: {
        id: SERVER_ID,
        path: {
          type: "string",
          description: "Directory relative to the server folder, e.g. \"mods\". Omit for the server root.",
        },
      },
      required: ["id"],
    },
  },
  {
    id: "server-filetext",
    name: "read_server_text_file",
    title: "Server > Read Text File",
    description:
      "A bounded read of one plain-text config or log file under a server's folder. Only text-shaped extensions are allowed (.log .txt .properties .yml .yaml .json .mcmeta .toml .cfg .conf .ini .sh .bat), plus gzipped rotated logs (.log.gz, e.g. \"logs/2026-09-20-3.log.gz\" - list_server_directory on \"logs\" shows which older logs exist). A .log.gz is decompressed for you; totalBytes/returnedBytes then describe the decompressed text. When the content is larger than maxBytes the LAST maxBytes are returned, so a log tail is what you get by default. Works on a freed server too - falls back to its trashbin archive when the live folder is gone (see trashed in the response).",
    route: "/server/{id}/fileText",
    inputSchema: {
      type: "object",
      properties: {
        id: SERVER_ID,
        path: {
          type: "string",
          description: "File relative to the server folder, e.g. \"server.properties\" or \"logs/2026-09-20-3.log.gz\".",
        },
        maxBytes: {
          type: "integer",
          description: "Bytes to return, from the end of the file (from the end of the decompressed text for a .log.gz; default 20000, capped at 200000).",
        },
      },
      required: ["id", "path"],
    },
  },
  {
    id: "server-logscan",
    name: "scan_server_log",
    title: "Server > Scan Latest Log",
    description:
      "Purpose-built for \"why won't this server start\": the tail of logs/latest.log, plus every error / fatal / stacktrace frame / \"can't proceed\" / \"failed to\" line found in its last megabyte, plus the name and time of the newest crash report. Works on a freed server too - falls back to its trashbin archive when the live folder is gone (see trashed in the response).",
    route: "/server/{id}/logScan",
    inputSchema: {
      type: "object",
      properties: {
        id: SERVER_ID,
        lines: { type: "integer", description: "How many trailing log lines to return (default 80, capped at 400)." },
      },
      required: ["id"],
    },
  },
  {
    id: "server-trashinfo",
    name: "get_trashed_server_info",
    title: "Server > Get Trashed Server Diagnostics",
    description:
      "World size, player count, last-modified date and integrity warnings (missing_world, missing_jar, missing_server_json) for a server, checking its trashbin archive when the live folder is gone. Freeing a server moves its whole folder to a trashbin archive rather than deleting it, and nothing purges that archive automatically - so this works right up until someone actually deletes it by hand. Use get_owned_servers or get_account_by_server first to confirm a server is trashed (not gone outright), then call this for the detail. trashed:false means the server is actually live; trashed:true means everything here came from its archive.",
    route: "/server/{id}/trashInfo",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "server-bootcheck-progress",
    name: "get_boot_check_progress",
    title: "Server > Get Boot Check Progress",
    description:
      "Outcome of a \"did this server actually start\" watch job in flight or just finished, started by the restore-server-style verify-boot agent action. `status` is running until the watch settles, then done with `outcome` filled in: online (it came up), crashed (started and then stopped again - outcome.lastExit has the raw exit code/signal and outcome.looksLikeOOM flags an out-of-memory kill), never_started (never even entered a starting state - usually a port conflict or launch-command problem), or timed_out (didn't come online within the timeout - often just a large world or modpack still loading, not necessarily broken). Not found once nothing was ever started for this id or its 15-minute retention window has passed.",
    route: "/server/{id}/bootCheck/progress",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "clone-list",
    name: "list_server_clones",
    title: "Clone > List Staff Clones",
    description:
      "Every staff clone slot on this node - the experiment copies made by clone_server. Each slot is free, copying (with its job), ready (stopped or running, with a `clone` block saying which server it was copied from, when, by whom, and how consistent the copy is), unavailable, or foreign. Also reports the slot range, how many are free, the size/RAM/concurrency limits and any configuration problem. A ready clone is an ordinary server for every other read tool and for start_server: pass its cloneId as the server id. Clones are never deleted by agents or automatically - when no slot is free an operator has to free one.",
    route: "/clones",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    id: "clone-progress",
    name: "get_clone_progress",
    title: "Clone > Get Clone Progress",
    description:
      "Progress and outcome of a clone_server job, by the cloneId it returned: status (running, done, failed, interrupted), phase (scanning, copying, finalizing), files/bytes copied of the total, and once finished the result - `consistency` (source-stopped-no-change-observed, or live-copy-not-a-consistent-snapshot when the source was running or files changed during the copy), changedDuringCopy, vanishedDuringCopy, skipped (links, excluded logs/scratch files, with reasons), notes and a plain caveat. A finished clone is stopped. A failed job lists its reason and leaves no partial clone behind; a restart mid-copy shows as interrupted. 404 when no job was ever recorded for that id.",
    route: "/server/{id}/clone/progress",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "The cloneId returned by clone_server (the staff slot id)." } },
      required: ["id"],
    },
  },
  {
    id: "server-restore-plan",
    name: "get_restore_plan",
    title: "Server > Get Restore Plan",
    description:
      "Whether a freed/expired server can be restored right now, and how - the same plan the customer's own 'Restore' button acts on. `kind` is archive (recoverable from the trashbin), live (nothing to do), conflict (both a live server AND a trashbin archive exist for this id - needs a human to pick one before anything else can proceed), missing (no archive and no live server - a restore would create a fresh empty one), or not_owned (this id isn't on the account or any of its linked accounts). `canRestore` plus `blockers` explain why not (a conflict needing manual resolution, no active subscription, a payment stuck processing, no free slot anywhere on this node) as distinct from merely `warnings` (restorable, but its original slot is taken so it will land on a DIFFERENT slot id with a different IP, or a subdomain tied to the old slot needs re-claiming). A read only - reserves nothing, and the slot it reports free can be claimed by someone else before an actual restore runs.",
    route: "/server/{id}/restore/plan",
    inputSchema: { type: "object", properties: { id: SERVER_ID, ...ACCOUNT_SELECTOR }, required: ["id"] },
  },
  {
    id: "server-restore-progress",
    name: "get_restore_progress",
    title: "Server > Get Restore Job Progress",
    description:
      "Step-by-step status (verify, subscription, slot, data, world, account, access, billing, finalize) of a restore job in flight for this server id, however it was started - by the restore-server agent action or by the customer clicking Restore in the panel, since both share the exact same job. Each step is pending/running/done/skipped/failed/cancelled with a plain-language detail once it settles (e.g. \"Original slot was taken - assigned slot #50032\"). Not found once nothing is running for this id or its 15-minute retention window has passed - a finished job isn't kept around to replay.",
    route: "/server/{id}/restore/progress",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },

  // -------------------------------------------------------------------------
  // Modpack
  // -------------------------------------------------------------------------
  {
    id: "modpack-status",
    name: "get_modpack_download_status",
    title: "Modpack > Get Download Status",
    description:
      "Whether a modpack download for this server is currently active, and whether it has settled. A server stuck on \"starting\" is often still downloading.",
    route: "/server/{id}/modpack/status",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "modpack-progress",
    name: "get_modpack_download_progress",
    title: "Modpack > Get Download Progress",
    description: "Per-mod and archive download progress counters for a server's in-flight modpack install.",
    route: "/server/{id}/modpack/progress",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "modpack-modfilterstats",
    name: "get_modpack_mod_filter_stats",
    title: "Modpack > Get Mod Filter Stats",
    description:
      "From the last install: how many mods the pack declared, how many were installed, which were removed as client-only, and which were disabled as conflicting. A pack that boots with far fewer mods than expected is not a healthy pack.",
    route: "/server/{id}/modpack/modFilterStats",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "modpack-manualmods",
    name: "get_pending_manual_mods",
    title: "Modpack > Get Pending Manual Mods",
    description:
      "Mods whose authors blocked third-party downloading, which the panel therefore cannot fetch and which are holding this server's boot until the customer uploads them. Empty when nothing is held.",
    route: "/server/{id}/modpack/manualMods",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "modpack-installerjar",
    name: "get_installer_jar_availability",
    title: "Modpack > Get Installer Jar Availability",
    description:
      "Whether this panel has the loader installer jar for a given loader and Minecraft version in its own asset pool. Distinguishes \"the panel is missing a jar\" from \"the customer's pack is broken\".",
    route: "/modpack/installerJar",
    inputSchema: {
      type: "object",
      properties: {
        loader: { type: "string", description: "Loader name, e.g. \"forge\", \"neoforge\", \"fabric\"." },
        version: { type: "string", description: "Minecraft version, e.g. \"1.21.1\"." },
      },
      required: ["loader", "version"],
    },
  },
  {
    id: "modpack-checks",
    name: "get_modpack_check_results",
    title: "Modpack > Get Automated Check Results",
    description:
      "Results of the scheduled modpack-checker sweep (weekly): the most-downloaded Forge modpacks, each booted on a throwaway reserved slot, with whether it actually reached an online state. Use this to tell \"this modpack is known-broken independent of anything the customer did\" apart from a customer-specific install problem. `running`/`progress` report a sweep in flight (one can take hours). All filters (status/platform/projectId/loader/gameVersion) are optional and just narrow the response - they don't change what was checked. Passing BOTH platform and projectId returns that one pack's full record including consoleTail (the raw boot output) and firstFailure (why an early retried attempt failed); without that pair, consoleTail is stripped from every entry to keep a listing across up to 60 packs a reasonable size - look up the specific pack for the detail.",
    route: "/modpack/checks",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Filter to one status: \"passed\", \"failed\", or \"skipped\"." },
        platform: { type: "string", description: "Filter to one platform, e.g. \"cf\" (CurseForge)." },
        projectId: { type: "string", description: "Filter to one pack's project id. Combine with platform for that pack's full record (including consoleTail)." },
        loader: { type: "string", description: "Filter to one loader, e.g. \"forge\"." },
        gameVersion: { type: "string", description: "Filter to one Minecraft version, e.g. \"1.20.1\"." },
        limit: { type: "integer", description: "Max results to return after filtering (default 100, capped at 500)." },
      },
    },
  },
  {
    id: "modpack-checkone",
    name: "run_modpack_check",
    title: "Modpack > Run Single Check",
    description:
      "Boots exactly one modpack on this node's reserved recheck slot and records a far richer result than the weekly sweep keeps. Read it back with get_modpack_check_results (platform+projectId+gameVersion) once running goes false; start with `diagnostics.summary.hint`, a plain-language read of everything below. `diagnostics` holds: `summary` (hint, installSettled, lastInstallStep and how long nothing happened after it, exceptions thrown inside the install pipeline, the archive download's size vs Content-Length / HTTP statuses / throughput, the slowest step, and the archive's central-directory integrity); `installTrace` (mc.js's timestamped step-by-step record of the install - every curl attempt with response headers per redirect hop, every exec with command, duration, exit code/signal and output tails, extraction/copy file counts, manifest classification, where it settled or threw); `timeline` (a sample every 5s: phase, archive bytes, temp/ and mods/ contents, install settled?, last install step, load, free memory); `slotSnapshot` (taken just before cleanup wipes the slot: bounded file tree, archive integrity via unzip -Z -t, unzip binary version, processes still touching the slot, disk and inode usage, system memory/load, the install record); `processErrors` (unhandled rejections/uncaught exceptions anywhere in the panel during the attempt - these used to be swallowed silently); `panelLog` (the panel's own console lines mentioning this slot); plus timings, per-mod downloadProgress/failedMods, archiveDownloadProgress, lastExit/looksLikeOOM, a 20000-char consoleTail on every outcome, and `attemptHistory` with the same for attempt 1 if it retried. Fire-and-forget: answers started:true immediately (409 if a check is already running - one recheck slot, shared with the weekly sweep). Watch it mid-run with get_modpack_checkone_progress. Never touches a customer server.",
    route: "/modpack/checkOne",
    inputSchema: {
      type: "object",
      properties: {
        platform: { type: "string", description: "\"cf\" (CurseForge) or \"mr\" (Modrinth)." },
        projectId: { type: "string", description: "The pack's project id on that platform." },
        gameVersion: { type: "string", description: "Minecraft version to check, e.g. \"1.20.1\"." },
        loader: { type: "string", description: "Loader name, e.g. \"forge\". Carried through for display; not required to resolve the pack." },
        name: { type: "string", description: "Pack name, carried through for display while the check runs." },
        slug: { type: "string", description: "Pack slug, carried through for display while the check runs." },
      },
      required: ["platform", "projectId", "gameVersion"],
    },
  },
  {
    id: "modpack-checkone-progress",
    name: "get_modpack_checkone_progress",
    title: "Modpack > Get Single Check Progress",
    description:
      "Whether a check started by run_modpack_check (or the admin dashboard's recheck button, or the weekly sweep - they all share one running flag and recheck slot) is in flight right now, plus the same progress shape (phase, currentPacks, counts) the admin dashboard polls during a batch run. For a single recheck, `live` shows it mid-run: current phase and elapsed time, a fresh `latestSample` of the slot (archive bytes, temp/ and mods/ contents, install settled?, last install step and ms since it), the recent `timeline`, the tail of the `installTrace`, and any `processErrors` so far - enough to see where an install is stuck without waiting for it to time out. running:false means nothing is in flight and the result has already landed in logs/modpackChecks.json - read it with get_modpack_check_results.",
    route: "/modpack/checkOne/progress",
    inputSchema: { type: "object", properties: {} },
  },

  // -------------------------------------------------------------------------
  // Infrastructure
  // -------------------------------------------------------------------------
  {
    id:"node-instance-status", name:"get_node_instance_status", title:"Node > Quartz Instance Status",
    description:"Read-only node-name presence and bounded local Quartz process inspection. Reports observed independent supervisors and autorestart launchers, including positive findings with incomplete visibility. Also returns capacity (the dashboard's own /info/capacity calculation; agentNumServers is the separate get_node_capacity count): status ok/at_capacity/over_capacity/unknown, atCapacity (numServers >= maxServers, as the dashboard) and overCapacity (numServers > maxServers); unavailable or invalid data is unknown. Unknown is not healthy. A configured name is not identity validation; process arguments and configuration are not exposed.",
    route:"/node/instance-status", inputSchema:{type:"object",properties:{}},
  },
  {
    id: "node-port-survey",
    name: "get_node_port_survey",
    title: "Node > Survey Port Usage",
    description: "Read-only bounded node survey of configured service ports, expected launch mappings, Docker-published ports and host network-namespace sockets. A published port does not prove an active service. Reports partial visibility, protocol-specific potential overlaps, and pagination; cross-page and unobserved allocations need separate review.",
    route: "/node/port-survey",
    inputSchema: { type: "object", properties: {
      offset: { type: "integer", minimum: 0, description: "Server-page offset (default 0)." },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum servers per page (default 25)." },
    } },
  },
  {
    id: "node-capacity",
    name: "get_node_capacity",
    title: "Node > Get Capacity",
    description: "This node's maximum server count versus how many server folders currently exist on it.",
    route: "/node/capacity",
    inputSchema: { type: "object", properties: {} },
  },

  // -------------------------------------------------------------------------
  // Geyser
  // -------------------------------------------------------------------------
  {
    id: "geyser-compat",
    name: "get_geyser_compat",
    title: "Geyser > Get Compatibility Log",
    description:
      "Also returns probes: the 20 most recent scheduled or manually requested Geyser probe jobs with outcome, lookup, and cleanedUp. The software/version/build verdict matrix this node has learned by watching real boots: whether a Paper or Spigot server's console said the installed Geyser build started cleanly or failed to enable (see scripts/geyserCompat.js). Node-level, not scoped to any one server. With no filters, returns the whole log as recorded - keyed by \"{software}-{version}\" then by Geyser build, each with its status (\"ready\" or \"notready\") and when it was recorded. Pass both software and version to also get `lookup`: the exact {build, status} shape the customer-facing GET /info/geyser returns for TODAY's installed Geyser build against that software+version (status \"unknown\" when nothing has booted that combination with the current build yet, build null if no Geyser jar is currently installed).",
    route: "/geyser/compat",
    inputSchema: {
      type: "object",
      properties: {
        software: { type: "string", description: "Server software, e.g. \"paper\" or \"spigot\". Only used together with version, to fill in `lookup`." },
        version: { type: "string", description: "Minecraft version, e.g. \"1.21.1\". Only used together with software, to fill in `lookup`." },
      },
    },
  },

  // -------------------------------------------------------------------------
  // FTP
  // -------------------------------------------------------------------------
  {
    id: "ftp-mountstatus",
    name: "get_ftp_mount_status",
    title: "FTP > Get Mount Status",
    description:
      "Whether a server's folder exists on disk versus whether it is in the FTP container's live mount list. likelyStaleMount means the folder exists but wasn't there at the last FTP rebuild, so the container is holding an empty bind mount and needs a restart - the usual cause of \"my FTP is empty\".",
    route: "/server/{id}/ftp/mountStatus",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    id: "ftp-keystatus",
    name: "get_ftp_key_status",
    title: "FTP > Get Access Key Status",
    description:
      "Whether a server currently has a live FTP access key. Reports existence only - the key value is never returned.",
    route: "/server/{id}/ftp/keyStatus",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },

  // -------------------------------------------------------------------------
  // Code
  // -------------------------------------------------------------------------
  {
    id: "code-layout",
    name: "get_code_layout",
    title: "Code > Get File Layout",
    description:
      "A map of the panel's own source: every .js file under routes/ and scripts/ (recursively, so routes/server/*.js and scripts/security/*.js are included), plus the top-level entry scripts (run.js, setup.js) - each with its size and modified time. Use this to find where something lives before asking get_code_file_source for it. This is the panel's own code, never customer data.",
    route: "/code/layout",
    inputSchema: { type: "object", properties: {} },
  },
  {
    id: "code-file",
    name: "get_code_file_source",
    title: "Code > Get Source File",
    description:
      "The raw source of one .js file from the same set get_code_layout enumerates - run.js, setup.js, or anything under routes/ or scripts/. Never servers/ or accounts/. maxBytes defaults to 100000 and caps at 300000 (comfortably fits even the largest file in the project); use offset to page through anything larger.",
    route: "/code/file",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path from the project root, e.g. \"routes/agent.js\" or \"scripts/mc.js\".",
        },
        offset: { type: "integer", description: "Byte offset to start reading from (default 0)." },
        maxBytes: { type: "integer", description: "Bytes to return from offset (default 100000, capped at 300000)." },
      },
      required: ["path"],
    },
  },
];
const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));
const TOOLS_BY_ID = new Map(TOOLS.map((tool) => [tool.id, tool]));

/** Path params, in the order they appear in the route. */
function pathParams(route) {
  return [...route.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
}

/**
 * One entry rendered for an outside consumer: the same information the MCP
 * tool carries, but flattened into the shape a caller needs to actually build
 * the HTTP request (which params go in the path, which in the query) without
 * having to interpret JSON Schema itself.
 */
function describe(tool) {
  const inPath = new Set(pathParams(tool.route));
  const props = (tool.inputSchema && tool.inputSchema.properties) || {};
  const required = new Set((tool.inputSchema && tool.inputSchema.required) || []);
  const sep = tool.title.indexOf(" > ");

  return {
    id: tool.id,
    name: tool.name,
    category: sep === -1 ? "Other" : tool.title.slice(0, sep),
    label: sep === -1 ? tool.title : tool.title.slice(sep + 3),
    title: tool.title,
    description: tool.description,
    method: "GET",
    path: `/agent${tool.route}`,
    params: Object.keys(props).map((key) => ({
      key,
      in: inPath.has(key) ? "path" : "query",
      required: required.has(key),
      description: props[key] && props[key].description ? props[key].description : null,
    })),
  };
}

module.exports = {
  TOOLS,
  TOOLS_BY_NAME,
  TOOLS_BY_ID,
  pathParams,
  describe,
  /** The whole catalog, as GET /agent/catalog serves it. */
  descriptors() {
    return TOOLS.map(describe);
  },
};
