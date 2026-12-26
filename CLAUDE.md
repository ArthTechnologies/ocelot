# CLAUDE.md - Arth Panel

This file provides guidance to Claude Code when working with code in this repository.

## Overview

**Arth Panel** is a lightweight self-hosted Minecraft server management platform consisting of two main components:

- **Quartz** (Backend): Node.js/Express API server for managing servers, authentication, payments, and real-time monitoring
- **Observer** (Frontend): SvelteKit + TailwindCSS web interface for users to manage their Minecraft servers

This monorepo structure keeps both projects in sync and allows coordinated development.

---

## Git Workflow Standards

**File Changes Only**
- Never commit files - only modify them, unless the user explicitly asks for a commit in that request
- Outside of an explicit request, user handles all commits
- Focus exclusively on code changes

**Remote Operations**
- Never push to remote unless explicitly asked
- When user requests a push:
  - Ask for permission first
  - Specify which branch will be pushed
  - Confirm before proceeding
- For wider git operations (branch creation, history changes, rebases):
  - Ask permission and clarify intent first
  - Specify affected branches

**Branch Naming**
- Use format: `claude/feature-name`
- Example: `claude/backup-fix`, `claude/auth-improvement`

**Branch Creation & Tracking**
- When creating a feature branch, ensure it tracks the correct remote branch
- **CRITICAL**: New branches created by Claude must use: `git checkout -b claude/feature-name origin/claude/feature-name`
- Do NOT let a feature branch track `origin/main` - this causes commits to push to main instead of the feature branch
- Verify tracking with: `git branch -vv` (should show `[origin/claude/feature-name]`, not `[origin/main]`)
- If tracking is wrong, fix with: `git branch --set-upstream-to=origin/claude/feature-name claude/feature-name`
- Example of what went wrong: A `claude/backup-fix` branch that tracked `origin/main` caused commits to appear on main remotely while appearing on the feature branch locally

**Merge to Main**
- If merging to main: Always create PR first
- User unlikely to request this, but standard if asked

**Commit Messages**
- Current format acceptable if user requests commits (unlikely)
- Format: "Brief description of changes"

---

## Project Structure

```
ocelot/
├── quartz/          # Backend API server (Node.js/Express)
├── observer/        # Frontend web interface (SvelteKit)
├── quartz.sh        # Root-only host setup script for a Quartz node
└── mycelium.md      # Lessons from agent-driven support investigations
```

---

## Quartz Backend

### Overview

Quartz is the backend API server that handles:
- Server management and control
- User authentication (email, Discord and Google OAuth)
- Stripe payment processing
- File management, mods/plugins, and terminal access
- Read-only support tooling for agents (`/agent`, `/mcp`) and approval-gated actions

One Quartz process runs one hosting node. There is no central service: each node has its own `accounts/`, `servers/` and `config.txt`.

### Tech Stack

- **Runtime**: Node.js 18, CommonJS
- **Framework**: Express.js
- **Storage**: JSON files on disk — there is **no database**. `mysql`, `mysql2` and `@mysql/xdevapi` are in `package.json` but nothing uses them.
- **Real-time**: none. The terminal, player list and progress endpoints are polled over HTTP. `socket.io` is in `package.json` but unused.
- **Minecraft servers**: one `docker run eclipse-temurin:<java>` container per server, driven through `docker attach` stdin/stdout (no RCON)
- **Payments**: Stripe
- **File access**: SFTP through a single shared `atmoz/sftp` container (`scripts/ftp.js`)

### Development Commands

```bash
cd quartz            # Quartz must run with quartz/ as its working directory
npm i
node run             # Entry point is run.js; listens on process.env.PORT or 4000
```

`npm run server` points at a nonexistent `index.js`, and `npm test` runs `vitest`, which has no specs. Real tests are `quartz/tests/*.node.cjs` (see [Testing](#testing)).

### Project Structure

```
quartz/
├── run.js              # Entry point: supervisor + worker, config merge, migrations, Express, stdin commands
├── setup.js            # Initial setup wizard
├── start.sh            # Production launcher (screen + autorestart + hourly chown of servers/)
├── routes/             # All mounted at the root — there is no /api prefix
│   ├── accounts.js     # /accounts — email/Discord/Google signup, signin, reset
│   ├── info.js         # /info — dashboard server list, error codes 100–106, billing info
│   ├── node.js         # /node — node info, cross-node data dump (forwardingSecret)
│   ├── dashboard.js    # Legacy port-4001 dashboard; not mounted (use /admin)
│   ├── checkout.js     # /checkout — Stripe payment processing
│   ├── curseforge.js   # /curseforge — CurseForge proxy
│   ├── referrals.js    # /referrals
│   ├── translate.js    # /translate — DeepL
│   ├── admin.js        # /admin — admin dashboard/lookup endpoints (verifyAdmin)
│   ├── modpackChecks.js # /modpack-checks — public verified-modpack list
│   ├── agent.js        # /agent — read-only endpoints for agents and support tooling
│   ├── mcp.js          # /mcp — MCP server exposing /agent as tools
│   └── server/
│       ├── index.js    # /server — reserve/claim/new, control, mods, modpacks, subdomains
│       ├── restore.js  # /server/restore — expired-server restore flow (mounted before /server)
│       ├── access.js   # /server/:id/access — whitelist/ban/kick
│       ├── files.js    # File manager (paths use * as separator)
│       ├── settings.js # Settings, startup flags, icon
│       ├── terminal.js # Console read/write
│       ├── proxy.js    # Velocity/Waterfall networks
│       └── scheduler.js # User scheduled tasks
├── scripts/
│   ├── mc.js           # Core: server run/stop/kill, install, modpacks, console, players (~136KB)
│   ├── supervisor.js   # Supervisor that respawns the worker on exit code 75
│   ├── refreshCode.js  # Hot code reload handoff (reattach to running containers)
│   ├── utils.js        # readJSON/writeJSON, getConfig, hasAccess, subscription enforcement
│   ├── files.js        # File system operations, simplifyTerminal
│   ├── ftp.js          # SFTP container management
│   ├── backups.js      # Zip backups (+ backupState.js, backupInspection.js)
│   ├── schedules.js    # Cron scheduler (user + system tasks)
│   ├── scraper.js      # Server jar scraping into assets/jars
│   ├── stats.js, commands.js # CPU/memory/disk stats, stale container cleanup
│   ├── stripe.js       # Stripe helpers
│   ├── accountLinking.js # Cross-login-method account lookup/linking helpers
│   ├── freeSlots.js    # Which servers free slots cover
│   ├── modpackChecker.js # Automated boot-check of popular modpacks
│   ├── staffClone.js   # Staff server clones: copy a customer server into an isolated experiment slot (+ staffCloneAction.js, staffCloneSlots.js)
│   ├── customerLog.js  # Per-account customer event log (logs/customerlogs/); read by /agent/account/logs
│   ├── diagnostics.js  # Ring buffers of swallowed errors and console lines
│   ├── logPrefix.js    # Derives the [script] tag on every console line
│   ├── agentCatalog.js # Tool list shared by /mcp and /agent/catalog
│   ├── agentActions.js # Closed verb list for /agent/actions (+ nodeRefreshAction.js, serverVersionAction.js)
│   ├── migrations.js   # One-off data migrations over the JSON files
│   └── security/
│       ├── pathtraversal.js # resolveInServer and friends
│       └── rce.js      # execFile/curl helpers, input validators, file-access keys
├── tests/              # node:test suites (*.node.cjs)
├── assets/             # data.json, schedules.json, jars/, template/config.txt, mod filter lists
├── config.txt          # key=value settings (rebuilt from assets/template/config.txt on boot)
├── accounts/           # One JSON file per login method
├── servers/            # One folder per Minecraft server, bind-mounted into its container
├── trashbin/           # Servers moved out after their subscription lapsed (never auto-purged)
├── backups/            # Zip backups per server
└── logs/               # subscriptions.json, modpackChecks.json, crash.txt, customerlogs/<accountId>.json, …
```

### How Quartz Works (read before changing code)

Most mistakes in this repo come from assuming a conventional Express + database app. These are the conventions the code actually follows.

**Storage**
- All state is JSON on disk: `accounts/{type}:{identifier}.json`, `servers/{id}/server.json`, `assets/data.json` (server states, `tempToken`), `assets/schedules.json`, `logs/*.json`. Read and write through `utils.readJSON`/`utils.writeJSON`. There is no locking, so keep each read-modify-write synchronous — don't `await` between the read and the write.
- `readJSON` never throws: a missing or corrupt file returns `{}`. In auth code, `token === account.token` is therefore true when both the header and the account are missing. Check that the token is a non-empty string, or use `utils.hasAccess`.
- Several routers read `assets/data.json` once at require time. That object is a boot-time snapshot — re-read the file inside the handler, and never write the snapshot back.
- `account.servers` holds ids as strings and may include `"{id}:freed"` markers. `server.allowedAccounts` is a **comma-separated string**, not an array. Compare normalized ids; `JSON.stringify(list).includes(id)` matches `5` inside `15`.
- `accounts.tsv`/`servers.tsv` are legacy mirrors still written by `writeAccount`/`writeServer`. JSON is the source of truth.

**Process and config**
- The working directory must be `quartz/`; every path is relative.
- `node run.js` is a supervisor that forks itself as the worker (`QUARTZ_WORKER=1`). A worker exiting with code **75** is respawned and reattaches to the still-running containers (`scripts/refreshCode.js`); this is how `refreshCode` and the `node.refreshCode` action hot-reload code. Startup code must work both on a cold boot and on a reattach.
- Requiring a module has side effects: `utils.js` constructs Stripe from `config.txt`, `mc.js` starts intervals, `security/rce.js` generates keys, routers read `assets/data.json`. Circular requires (`utils` ↔ `accountLinking`, `utils` ↔ `ftp`) are broken with lazy `require()` inside functions — don't hoist them.
- `config.txt` values are all **strings** (`config.mode === "provider"`, `JSON.parse(config.dockerMode)`, `parseInt(config.idOffset)`). It is rebuilt from `assets/template/config.txt` on every boot, keeping only template keys, so a new key must be added to the template.
- `unhandledRejection`/`uncaughtException` are logged and swallowed, so a thrown promise looks like a hang rather than a crash.

**Servers**
- `mc.getState(id)` returns strings: `"false"`, `"starting"`, `"installing"`, `"true"`, `"stopping"`, and `"disconnected"` after a failed reattach. Compare explicitly; `if (mc.getState(id))` is always truthy.
- `mc.run()` takes positional arguments and treats an undefined `isNew` as `true`, which overwrites `server.properties` from templates. Restarts must pass `false` as the 7th argument: `run(id, undefined, undefined, undefined, undefined, undefined, false)`. `run()` silently returns unless the state is `"false"`.
- Creating a server (`POST /server/new/:id`) does **not** start it. The create-page choices (software, version, addons, modpack) are saved in `server.json` as `pendingFirstRun`; the first `run()` of that server (the Start button, or any other start) applies them as a brand-new install (`isNew` true) and clears the marker. Anything that reads a freshly created server before its first start must tolerate a missing `server.properties`.
- The game port is `10000 + id`, recomputed and restamped into `server.properties` and plugin configs on every start (`+66` map web port, `+33` voice chat UDP). Never persist a port or hand-edit one in a file.
- The console is an in-memory string per server; a server is online once that buffer contains `Done (`. The online player list is parsed inside `readTerminal()`, which shares one read cursor — read-only consumers should use `getTerminalTail()`.

**Security**
- Auth is the `username` header (the account file stem, e.g. `email:a@b.com` or `discord:name`) plus the `token` header. Solo mode (`mode=solo`) skips auth. Admin routes additionally require `adminAccess: true`.
- File-route paths use `*` as the directory separator (`/server/5/files/read/world*level.dat`). Resolve them with `security/pathtraversal.js` `resolveInServer()`; `sanitizePath` alone is not a boundary.
- Never build shell strings from user input. Use `security/rce.js` (`execFileAsync`, `curl`, `assertNumericId`, `isSafeStartupFlags`, `isAllowedURL`).

**Modes** (`config.txt` `mode`): `solo` (no accounts or payments), `user` (accounts, no payments), `provider` (accounts + Stripe, with subscription enforcement that stops and bins unpaid servers).

### Key Features

#### Server Management
- Create, start, stop, and delete Minecraft servers
- Manage server properties (difficulty, MOTD, player limits)
- Real-time player online/offline tracking
- Terminal access and command execution

#### Player Access (Whitelist / Blacklist)
`routes/server/access.js`, mounted at `/server/:id/access`, backs the Players panel's access controls. Every answer is derived from the files Minecraft itself owns — `server.properties`, `whitelist.json`, `banned-players.json`, `banned-ips.json`, `ops.json` — so a change made from the console, over FTP or by a plugin shows up in the panel without the panel having recorded it.
- The panel's two "modes" are just the two states of `white-list`, and the UI names them that way — **Whitelist Off** (`white-list=false`, everyone in except the banned) and **Whitelist On** (`white-list=true`, nobody in except the listed) — rather than inventing a "Blacklist Mode" that sounds like a feature you switch on. `GET /` reports that plus the whitelist, ban list, attempted joins, ops and Bedrock support; the rest are `POST /mode`, `POST|DELETE /whitelist`, `POST /kick`, `POST /ban`, `POST /unban`.

**A running server owns these files.** It holds the whitelist and ban list in memory and rewrites them whenever they change, so a file edit under a live server is ignored or clobbered on its next save. Every mutation therefore has two paths — a console command while the server is up, a direct file edit while it's down:
- **Whitelist add/remove goes through the file on both paths**, then `whitelist reload`. Not `whitelist add <name>`, because that makes the *server* do the name lookup and the server only knows how to ask Mojang — which fails outright for every Bedrock player. Resolving the entry panel-side and asking the server to re-read the file works identically for both platforms.
- **Ban prefers the command when running**, because `ban` both writes `banned-players.json` and disconnects the player with the reason on their screen; a file edit would leave them playing until they next logged out. Offline, the entry is built by hand in Minecraft's exact shape (`created` as `yyyy-MM-dd HH:mm:ss Z`, `expires: "forever"`) or the server discards the file on its next boot. An offline ban needs a uuid, so it's only offered for players already in `usercache.json`.
- **Kick has no file to fall back to** — it only exists as an instruction to a live process, so it 409s on a stopped server.
- **Turning the whitelist on kicks the non-whitelisted players explicitly.** `whitelist on` alone only turns new arrivals away at the door; whether it also removes the players already in the world is decided by `enforce-whitelist`, and that is read out of `server.properties` **once at boot**. The file write therefore cannot reach a running server, so a mid-session switch would otherwise leave everyone connected until they happened to log out — which reads as the switch not having worked. `enforce-whitelist` is still written for the next boot.
- Names and reasons are stripped of newlines before reaching `writeTerminal` — a `\n` in a reason field would otherwise run whatever followed it as a second console command. Not a privilege boundary (the same account has full console access via `/server/:id/terminal`), but a player named on a ban screen shouldn't be able to smuggle one in.

**Bedrock players are first-class here.** Geyser lets them connect; Floodgate gives them a Java-side identity, and both are detected separately because the distinction decides what can be offered — no Floodgate means no reliable way to turn a gamertag into a uuid, so the Bedrock add option is disabled rather than failing later.
- A Bedrock player is identified by *either* signal, since a whitelist entry can carry one without the other: a name starting with Floodgate's `username-prefix` (read back out of `plugins/floodgate/config.yml`, default `.` — it's configurable, so it can't be hardcoded), or a uuid starting `00000000-0000-0000-`. That uuid is synthesized from the player's Xbox XUID rather than issued by Mojang.
- The prefix is stripped for display (`displayName`) but kept on `name`, which is what every command and file entry has to use.
- Adding one resolves the gamertag through Geyser's global API (`api.geysermc.org/v2/utils/uuid/bedrock_or_java/:name?prefix=`), which applies the prefix and the space-to-underscore rewrite itself. `platform` is passed explicitly by the UI rather than guessed, because a gamertag and a Java username can be the same string.

**Attempted joins are read out of the server's own log, not inferred.** `usercache.json` only holds people who actually got in, so it cannot tell "tried to join and was refused" apart from "joined before the whitelist went up" — the only honest source is the line the server writes when it turns someone away (`Disconnecting <name> (/<ip>): You are not white-listed on this server!`; vanilla writes `white-listed`, Paper `whitelisted`, and older versions print the whole `GameProfile` — all three are matched). Only the tail of `logs/latest.log` is read, memoised on size+mtime so a 15s poll doesn't re-parse a quarter-megabyte for nothing.
- **The time is passed through verbatim and only the date is reconstructed.** That timestamp is on the *Minecraft server's* clock, which under Docker is usually UTC while the panel host is not; rebuilding an absolute time from it silently shifts every entry by the offset between the two. The parser therefore returns `lastAttemptTime` as printed plus `lastAttemptDaysAgo` (counted back from the log's mtime, incremented whenever the clock appears to jump forward while walking newest-first, which can only mean an earlier day), and the frontend renders the date from the anchor and the time as-is.
- **Filtering the list has to match on name, not uuid.** Modern servers log a bare name with no uuid, so a uuid-only check against the whitelist would keep showing someone under "attempted joins" immediately after you let them in.
- `POST /whitelist` takes an optional `uuid`: when the panel already knows the identity (a usercache entry, or a profile the log recorded) it skips the lookup entirely, which also means letting someone in still works when Mojang is unreachable. A malformed uuid falls through to the normal lookup rather than being written.

Frontend: `PlayerList.svelte` (mode badge doubles as the button), with `AccessModeModal.svelte` explaining and switching the two modes and `PlayerActionModal.svelte` confirming kick/ban/unban/unwhitelist. Each mode gets one collapsed-by-default section — **Banned** while the whitelist is off, **Attempted joins** while it's on — since both are things you check when someone complains, not things you watch. A player who isn't whitelisted is kept out of the main roster while the whitelist is on and appears in that section instead, with an **Allow** button; rows label themselves apart by what's actually known (`N attempts · last Aug 18, 16:00` from the log, versus `Has played here, but isn't whitelisted` from usercache). The list also shows whitelisted players who have **never joined** — otherwise adding someone appears to do nothing until they first log in.

#### Authentication
- Email + password registration/login
- Discord OAuth integration
- Token-based API authentication
- Account management

**One email = one account.** Accounts live in `accounts/{type}:{identifier}.json` (`email:`, `google:`, `discord:` — Discord keys by username, not email), but every account stores its billing email in the `email` field, which is what links them.
- All three signup paths in `routes/accounts.js` call `findConflictingAccount()` before creating an account. If the email already exists under a *different* login method, signup is refused with `{ token: -1, duplicateAccount: true, existingLoginMethod, reason }` and the frontend tells the user which method to sign in with. Sign-in paths are never blocked.
- `scripts/accountLinking.js` holds the shared helpers (`findAccountsByEmail`, `groupAccountsByEmail`, `parseAllowedAccounts`, `isAllowedAccount`) used by both the signup guards and the migration.
- Accounts that were already duplicated before this rule are linked by the `mergeDuplicateEmailAccounts` migration, which grants every account in an email group access to every live server the group owns. Access requires *both* the server id in `account.servers` and the account id in the server's `allowedAccounts` string — same contract as `/server/:id/allowAccount` and `utils.hasAccess`.
- The migration also credits `freeServers` by the number of servers it adds to each account. Server creation is gated on `subs + freeServers > servers.length` ([server/index.js](quartz/routes/server/index.js)), so growing `servers.length` without this would strip slots from users who had already paid. This deliberately leaves some merged users slightly ahead — the trade was chosen over the support load of under-crediting.
- A `{id}:freed` entry means the server was moved to `trashbin/` and its numeric id released for reuse, so folder existence alone never proves ownership — always check `server.accountId` before sharing a server.

**Subscription state resolves per email, not per account file.** `logs/subscriptions.json` records subscriptions against the account file that *owns* each server, so a linked account would otherwise see a different answer than its sibling. Anything answering "is this paid for?" must widen to the email group via a `getLinkedAccountFiles(accountName, accountData)` lookup — `routes/info.js` keeps a local copy so the request path carries no dependency on the linking module; `scripts/utils.js` uses the shared one:
- `routes/info.js` matches `sub.owner` against the whole group, so the expired-server card (code 106) shows on both logins instead of only the owner's.
- The same list resolves `trashbin/{id}-{owner}` lookups, since those folders are named after the owning account — without it a linked account reports 104 ("data deleted") for data sitting safely in trashbin.
- `utils.js` writes the `{id}:freed` marker to every linked account holding the id, so both logins land on code 100 rather than one falling through to a bare 101.
- `utils.js` requires `accountLinking` **lazily inside the function** — `accountLinking` imports `readJSON` from `utils.js`, so a top-level import there would create a cycle.
- **A plain (non-`:freed`) entry with no live `servers/{id}/server.json` also gets checked against trashbin**, not just marked-freed ones. Normally this "no live folder" case means a freshly reserved slot still waiting on `/server/new` (code 101, "not created yet") — but if `trashbin/{id}-{owner}` exists for any linked login, that plain entry is data that was binned without the marker being set (a manual trashbin move, a migration edge case, an old `/support/serverRecovery` attempt that didn't finish (that route and `/support/listExpiredServers` were removed as dead code — nothing in Observer called them)). `routes/info.js` reports it the same way as the `:freed`+no-live case (code 100) instead of "not created yet," so the user lands on `/expired/{id}` instead of being pointed at server creation for data that already exists, and heals the entry to `{id}:freed` on the account file so the next request takes the already-tested `:freed` branch directly. A live server.json always wins first, so this can never misfire against an id that's actually in use.

#### Restoring an Expired Server
The expired-server card links to `/expired/{id}` (Observer) for every error code, including 103 — Nav no longer short-circuits a 103 card into `BugResolverModal` directly; it renders the same clickable card as 100/104/105/106 and lets the expired page take it from there. The page walks the user through three checks — subscription, slot, world data — and then restores the server through `routes/server/restore.js`, mounted at `/server/restore` (moved from the now-deleted `routes/support.js`, which also carried two dead `/listExpiredServers` and `/serverRecovery` endpoints that were dropped in the move — nothing in Observer called them). `run.js` registers this mount *before* `/server` itself, since `routes/server/index.js`'s own `/:id/...` routes would otherwise get first crack at matching `/server/restore/...` requests. Endpoints back it, all resolving state across the **whole email group** (`accountLinking.getLinkedAccountFiles`), since the archive folder is named after the account that owned the server and the `:freed` marker may sit on the sibling login:
- `GET /server/restore/:id/plan` — preflight. Returns `kind`, `canRestore`, `blockers[]`, `warnings[]`, plus `slot`, `data` and `subscription` detail. The page drives its slot step and the enabled state of the Restore button from this; the per-step endpoints only explain *why*.
- `POST /server/restore/:id` — starts a job and returns it immediately (202). Body `{ restoreWorld }` (defaults to `true` — the safe reading of a missing field is "keep the customer's world").
- `GET /server/restore/:id/progress` — the job's nine steps with per-step `status`/`detail`, polled ~1s by `RestoreAccessModal.svelte`.
- `GET /server/restore/:id/conflict` / `POST /server/restore/:id/conflict/resolve` — the `kind: conflict` pair. Backs `BugResolverModal.svelte`, which the expired page opens when the plan reports `conflict`.
- `GET /server/restore/world-info/:id` / `GET /server/restore/available-slot` — world stats and free-slot lookup for the page's other two steps. Both keep a bare (non-`:id`-prefixed) path since they don't share the `/:id/...` shape the other four do.

`kind` is the whole taxonomy, derived from what actually exists on disk rather than the error code the card showed:
- `live` — server still in `servers/{id}`, owned by the group (error 106/105). Nothing moves; the restore clears `expired`/`markedExpired` and refreshes the subscription log.
- `archive` — a `trashbin/{id}-{owner}` copy (error 100). Moved back into a slot.
- `conflict` — both exist (error 103). Blocked; `GET/POST /server/restore/:id/conflict[/resolve]` (via `BugResolverModal`) has to resolve it first.
- `missing` — neither (error 104). Blocked.
- `not_owned` — the group doesn't list the id at all.

Nuances worth keeping:
- **The plan is rebuilt inside the job.** The page's answers are minutes old and the slot it saw free may since have been handed out by `/server/reserve`. Slot selection and the folder move run under a promise-chain lock, and the chosen id goes into a `pendingSlots` set for the life of the job — the folder a restore creates would otherwise look like an abandoned empty folder to the next restore seconds later.
- **A restored server may not get its old id back.** If `servers/{id}` now belongs to someone else, the archive is moved to the next free slot: `server.json`'s `id` is rewritten, schedules are remapped (`schedules.remapServerId`), `backups/{old}` is renamed, and the stale plain entry is dropped from the group's accounts. Ports need no rewriting — `mc.js` recomputes `10000 + id` and restamps `server.properties`, BlueMap and the Geyser config on every run — but `server.subdomain` is cleared, because its SRV record points at the old port and `subdomainCleanup` collects records no live server claims.
- **`logs/subscriptions.json` must be rewritten, or the restore undoes itself.** `info.js` decides "expired" from that file, so a server restored against a stale entry shows as expired again on the next page load. The job removes the group's entries for the id and writes a fresh one in the exact shape `checkSubscriptions()` produces.
- **Free slots count as paid everywhere, not just at creation.** `scripts/freeSlots.js`'s `freeSlotCoveredServers(accountFiles)` returns which of an email group's live servers its `freeServers` cover (MAX across the group, lowest ids first). `routes/info.js` treats those as subscribed (no 105/106 card) and `utils.enforceSubscription` skips stopping/binning them. Before this, a customer on free slots alone was restorable but still shown expired and binned on the next daily sweep.
- **Stripe timestamps in `logs/subscriptions.json` are unix seconds.** Compare them as `ts * 1000` against `Date.now()`. `enforceSubscription` and `info.js` used to compare raw seconds to milliseconds, so the 24-hour "just started" check never fired and the 7-day grace period was always already over — a cancelled server was binned on the first sweep. With no `ended_at` (past_due/unpaid), `current_period_end` is the grace reference.
- **Only `active`/`trialing` count as paid.** `past_due` is tempting — the customer hasn't cancelled — but `enforceSubscription()` treats anything else as lapsed and, with no `ended_at` to measure a grace period from, would bin the server again on the very next sweep. It gets its own `payment_pending` blocker.
- **Restoring can't hand out a server the group isn't paying for.** `activeSubs + freeServers` must cover the group's live servers *plus* the one being restored (`freeServers` is the **max** across the group, not the sum — the duplicate-email migration credited each account separately).
- **"Don't bring back my old world" moves the world aside, never deletes it** — into `trashbin/{id}-{owner}-world-{ts}`. A mis-tapped toggle shouldn't cost someone their base. If the server is somehow still running, it's killed first.
- **A finished job is history, not a result to replay.** `POST` reuses only a *running* job; a completed one is discarded so a server that expired twice actually restores the second time.
- An archive with no `server.json` is refused **before** the move, so the files aren't left in a slot nothing points at.
- `/server/restore/world-info/:id` and `/server/restore/:id/conflict` check that `servers/{id}` actually belongs to the account group before reporting on it. A freed id can be reassigned, and both used to report the *new* owner's world size, mod count and player count — and the conflict resolver's "keep the archived version" would have renamed that customer's live folder out from under them.

#### Update Modals and Geyser Readiness
Both version modals (`Updates.svelte`, the newest-version button, and `Versions.svelte`, Change Version) render one checklist, `ui/ReadinessList.svelte`, whose module script also builds the rows. Rows carry status only (Ready / Not Ready / Unknown, plus an Experimental badge on the server software when the target jar's variant isn't `release`); there are no explanatory sentences. A worldgen mod is Ready only if its own `<mod>-<version>-*.zip` exists, and every mod must be Ready. A Not Ready worldgen mod or missing server jar blocks the update; an experimental build, Geyser Not Ready or a world-format downgrade need the "Update anyway" checkbox. Geyser Unknown is neutral, except that experimental Paper (the same non-release jar variant as its software badge) shows Not Ready until an actual Geyser verdict is recorded. This is a display fallback only; the compatibility log and `/info/geyser` retain Unknown.

Geyser readiness is learned from real boots, because GeyserMC publishes no supported-version list. `scripts/geyserCompat.js` reads each Paper/Spigot boot's console in `mc.js`: `Started Geyser on` or the complete Geyser-Spigot initialization line is Ready, and a failed enable or listener bind is Not Ready, and only the first verdict per boot is kept in `logs/geyserCompat.json`, keyed by `software-version` and the Geyser build decoded from the stamped `assets/jars/geyser-spigot-*.jar`. `GET /info/geyser?software=&version=` returns `{build, status}` for the current build, `unknown` until a server of that version has booted with it. The Geyser row is shown only for servers with Geyser installed (`specialPlugins` from `GET /server/:id`).

#### Probing Unobserved Geyser Combinations
Quartz registers the unattended `probeGeyserCompat` system function and creates its task once at `45 */2 * * *` (node-local scheduler time), after the :00 jar scrape and :30 Paper auto-updates. Each cycle scans cached numeric Paper/Spigot versions and calls the probe engine directly, without agent dispatch or approval, for at most two unknown combos sequentially. Known verdicts are skipped; variants are deduplicated. `logs/geyserProbeScan.json` stores the current build and last attempted combo, rotating failed/unknown attempts across cycles and resetting to newest versions for a new Geyser build. Overlapping scans, resource/preflight refusals and cleanup failures stop or skip a cycle. There is no boot on a customer HTTP request.

`geyser.probe` is an approval-only `/agent/actions` verb, discovered through Vega; it is not a direct MCP write tool. Supply `{ "software": "paper", "version": "26.3" }` (Paper or Spigot, cached numeric version). It refuses a known verdict for the current stamped Geyser build, missing server/Geyser/Floodgate jars, non-Docker mode, active jar scrapes, an occupied/misconfigured staff range, or less than 6 GB free disk. One probe runs at a time, using an exclusively created folder in the existing staff clone range, without an account, entitlement, subdomain or customer capacity entry. A `geyserProbe: true` marker plus `adminServer` keeps it out of billing, backups, watchdog retries and boot auto-start; its ports still derive from its fresh slot id.

`scripts/geyserProbe.js` provisions a fresh server with Geyser and calls `bootCheck.startBootCheck()`. The existing `mc.js` console observer writes the same `logs/geyserCompat.json` verdict as a customer boot. A boot crash or timeout alone does **not** mean Geyser is incompatible: the verdict stays Unknown unless the plugin emits a supported verdict line. The check allows ten minutes to boot and, after Online, up to thirty seconds for a Geyser line. The container gets at most 2 GB Java RAM plus the existing 0.1 GB overhead and 2 pinned CPU cores (testing mode can lower RAM).

Execution acknowledges a background job with `{done: true, jobId, serverId, detail}`; this is action dispatch completion, not proof of a successful boot. Poll `get_geyser_compat`, which now also returns `probes`: the latest 20 records in `logs/geyserProbes.json`, with `jobId`, `serverId`, `software`, `version`, `build`, `status`, `startedAt`, `finishedAt`, `cleanedUp`, `outcome` and `lookup` (plus `error` on failure). `status` is Running, Done, Interrupted or Cleanup Failed (`running`, `done`, `interrupted`, `cleanup_failed`). A completed boot outcome and lookup are independent: an Online server can still leave Geyser Unknown. Ready records plugin startup evidence only; it does not test Bedrock connectivity.

Completion verifies the named probe container and its server mount, attempts a graceful stop, then force-removes the inspected container ID even when stop fails. It verifies container absence before removing the folder carrying the job marker. No cleanup kills by port. Quartz retries unresolved cleanup at startup and every minute while running. Missing or changed ownership evidence keeps cleanup and code refresh blocked; errors are reported in probe records. Code refresh remains refused until recovery is verified.

#### Payments (Provider Mode)
- Stripe integration for server subscriptions
- Pricing tiers (Basic, Modded)
- Subscription management
- Billing portal

#### Flexible Billing and Pausing Subscriptions
New checkouts (`routes/checkout.js`) send `subscription_data.billing_mode = { type: "flexible" }` (via `stripe-modern` pinned to `2025-06-30.basil`, with or without the 14-day trial). Existing **classic** subscriptions are never migrated. Stripe's *true* pause (`subscriptions.pause`/`resume`, status `paused`) only works on flexible subscriptions that are active, `charge_automatically`, have no trial, schedule or scheduled cancel; the rules live in `scripts/subscriptionPause.js` (`pauseBlockReason`, `resumeBlockReason`), and the calls use the `pauseStripe` client pinned to `2026-09-30.endive` in `routes/info.js`.
- `GET /info/billing` adds `billing_mode`, `paused`, `paused_at`, `can_pause`, `pause_blocked_reason` per subscription.
- `POST /info/billing/pause|resume` `{ subscriptionId }`: non-empty token required, ownership via `findOwnedSubscription`, 400 with the block reason when ineligible, 402 when the resume payment fails (stays paused). Both sync `logs/subscriptions.json` immediately (`utils.syncSubscriptionsForEmail`).
- A paused subscription has no auto-resume (no `resumes_at`). Resume starts a new cycle and bills immediately.
- `enforceSubscription` treats `paused` as lapsed-but-kept: the server is **stopped, never moved to trashbin** (free-slot-covered servers are left alone). `/info/servers` reports error 106 with `subscriptionCause: "paused"`, which Observer links to `/billing` rather than `/expired/{id}`. `restore.js` is not paused-aware.

#### Customer Event Logs
`scripts/customerLog.js` keeps one JSON array per account at `logs/customerlogs/<accountId>.json` (created lazily on the first event; `/logs` is gitignored) so support can investigate what happened in the past. Each action writes an `attempt` entry and then one `outcome` entry (`success`, `failure` or `aborted`) sharing an `attemptId`, with `durationMs`, `httpStatus`, the response `message` and a summarized `error` (name/type/code/decline_code/message/requestId + 4 stack lines).
- Events: `server.create` (`POST /server/new/:id`, with branch/capacity/plan notes), `server.delete` (`DELETE /server/:id`; also written for `via: "account-delete"` when `/accounts/{email,discord,google}` DELETE removes a login's servers), `server.trash` (system-initiated, `via: "subscription-enforcement"`, from `moveServerToTrashbin`), and `subscription.changePlan|cancel|pause|resume` (`routes/info.js`).
- Route handlers wrap the response with `begin(...).trackResponse(res)` so every early return is recorded without touching each exit. Deletes write to both the acting and owning account. Only **authenticated** actions are logged, so a stranger cannot fill someone's log; failed logins are not logged. `routes/checkout.js` (session creation) and `routes/referrals.js` (coupon update by email) have no account and are not logged. Solo mode / accounts with no `accountId` are skipped.
- `record()` never throws and never blocks a customer action. It validates the id (`^[A-Za-z0-9_-]{1,128}$`, so no path traversal), does a synchronous read-modify-write and an atomic temp-file rename, sets an unreadable file aside as `<id>.corrupt-<ts>.json`, and caps the array at 1000 entries. Across processes sharing the directory it takes an `O_EXCL` `<file>.lock` around the read-modify-write (waits up to 500ms, takes over a lock older than 10s); on timeout the entry is dropped with a `console.error` rather than blocking the customer. The supervisor normally runs one worker at a time, so overlap is unlikely; network filesystems (NFS) are not guaranteed.
- **accountId collisions.** `accountId` encodes only the first 7 login characters, so two customers on one node can share an id (and one file). Every entry is tagged with `account` (the account file stem). Readers filter to the requested stem; entries without a stem (legacy/ownerless) are shown only when the id is unique among `accounts/*.json`; shared ids add `sharedAccountId: true` and a note. The filename keeps the accountId. Linked-account reads go per linked stem. A deleted account looked up by exact `acc_…` id can still return entries from several stems. `findOwnerStem()` resolves the owner stem for deletes.
- `sanitize()` drops secret-looking keys (password, token, salt, secret, card, cvc, iban, payment_method, authorization, cookie, …), masks Stripe keys/`whsec_`/`*_secret_*`/Bearer/JWT strings and bounds depth, key count and string length. Never log whole request bodies, account objects or Stripe objects into it. Cancel records `reasonProvided`, not the reason text.
- Read-only access is `get_customer_logs` / `GET /agent/account/logs`, behind the normal `agentAuth`. There is no customer-facing endpoint and no Observer UI. Nothing is backfilled for events before this shipped.

#### Mods & Plugins
- CurseForge and Modrinth integration
- Automatic mod/plugin downloading and installation
- Modpack support with automatic extraction

**Server packs are what customers actually install.** When a CurseForge modpack version has a paired server pack — the file's `serverPackFileId`, falling back to the older `alternateFileId` only when `serverPackFileId` is absent (a file can carry both, pointing at two different server packs; `serverPackFileId` is the more complete one) — `ModpackVersion.svelte` silently swaps the install's `downloadUrl`/`versionId` over to it and shows a "Server Pack" badge — the client-pack file the version row nominally represents is never downloaded. Server packs bundle every jar directly and carry **no `manifest.json`**, so `downloadModpack()` takes its no-manifest branch: nothing is fetched per-mod, no `curseforge.index.json` is written (so the in-place update flow can't detect the installed version), and mods sit under their original filenames rather than `cf_{id}_CFMod.jar`. This also means the manual-mod hold never engages — mods whose authors disabled third-party API downloads arrive pre-bundled (packs like DawnCraft ship them with permission), which is why a pack can look "17 mods blocked" through the client manifest yet install completely for customers.

After a modpack install, `mc.js` filters the `mods/` folder twice, in this order:
1. `deleteClientSideMods()` — **deletes** anything matching `assets/clientsidemods.txt`, an unconditional list of client-only mods.
2. `resolveModConflicts()` — **renames to `.jar.disabled`** anything matching a rule in `assets/modconflicts.json`, whose format is `[{ "disable": "radium", "whenPresent": ["modernfix", "improvedmobs"], "reason": "..." }]`. Use this list for mods that only break in the presence of another mod; the rename (rather than a delete) lets an admin restore the jar from the Files tab.

Both match on the file name lowercased with `-`/`_` stripped, so a bare token like `radium` also catches `Radium-mc1.18.2-0.12.2.jar`. Conflict rules only consider live `.jar` files, so a jar already renamed to `.jar.disabled` is neither a trigger nor a target and re-running the check is a no-op. Both run only on the modpack install path — mods uploaded manually afterwards are not filtered. They run on **every** branch of that path, including the no-manifest (server pack) branch, where the jars arrive pre-bundled from the zip rather than downloaded per-mod; a server pack ships client-only mods just as a client pack does. Both are safe no-ops when `mods/` is absent, which is what a failed download or unzip leaves behind on that same branch.

**The CurseForge manifest branch can't rely on `deleteClientSideMods()` at all.** Every mod on that path is saved as `cf_{projectID}_CFMod.jar` (see `downloadModpack()` in `mc.js`), so the post-download filename match never sees the mod's real name — for years this meant client-only mods installed via the standard manifest flow were never actually stripped. `assets/clientsidemodids.txt` (`name<TAB>curseforgeProjectId`, generated by resolving each `clientsidemods.txt` entry to its CurseForge project) fixes this at the source: `loadClientSideModProjectIds()` loads it once per `downloadModpack()` call, and the per-mod download loop checks `file.projectID` against it *before* calling `fetchCurseForgeDownloadUrl()` — a match is skipped outright, so the jar is never fetched at all rather than downloaded and then deleted. Skips are recorded into the same `modFilterStats[id].removedClientSide` list `deleteClientSideMods()` populates (now reset once at the top of `downloadModpack()` rather than inside `deleteClientSideMods()` itself, so the two don't clobber each other), so the checker's `expected`/`removedClientSide` accounting is unaffected. `clientsidemodids.txt` is necessarily incomplete — plenty of `clientsidemods.txt` entries have no confident CurseForge match — so `deleteClientSideMods()` still runs afterward as the filename-based catch-all for the modrinth and server-pack branches, where real filenames are preserved.

#### Mods CurseForge Won't Serve (Manual Mod Hold)
A CurseForge author can switch off third-party downloading for their mod, and the panel then has no way to fetch it — `/v1/mods/{id}/files/{fileId}/download-url` answers 403, or 200 with no `data`. Rather than booting a modpack with mods silently missing, `run()` **parks the server before startup** and asks the user to supply those jars.
- **Detection is two-sided.** Before the download loop, `fetchCurseForgeModMeta()` bulk-fetches every mod in the manifest via `POST /v1/mods` (chunked at 100 ids per request — CurseForge doesn't document a cap, so this doesn't assume one) and reads `allowModDistribution`. An explicit `false` skips the per-file lookup entirely. This is purely an optimization, though: `fetchCurseForgeDownloadUrl()` is still the source of truth, so a mod this precheck misses (or gets wrong) is still caught the moment its real download is attempted, via `isThirdPartyBlockedReason` on the failure reason. The flag is per **project**, and a specific file can behave differently than the project-level default.
- Only a distribution block holds a server. Rate limits, CDN failures and 404s stay ordinary `failedMods` entries — a retry can fix those, and demanding a manual upload for a flaky run would be wrong.
- Mods on `clientsidemods.txt` are dropped from the list: `deleteClientSideMods()` would bin them straight after the upload.
- `whenClearToBoot(id, engaged, start)` is the gate. `engaged` is only true when **this** `run()` call started the download (`modpackURL` set and `isNew`), so restarts and the modpack checker (which downloads separately and then calls `run()` with `modpackURL` undefined) can never inherit a stale hold. When engaged it also waits for the download to finish before booting at all, even with nothing blocked — previously the forge/neoforge installer or a Fabric spawn could win the race against a still-downloading pack and boot with an incompletely-populated `mods/`, the same failure mode called out for Fabric in the modpack-checker section above. This closes it for every loader, not just Fabric, and for real customer installs, not just the checker. A download that never settles releases after 30 minutes rather than parking the server forever.
- `getPendingManualMods(id)` only reports a pack once it's actually been **announced** by `whenClearToBoot` — not merely once `downloadModpack()` has finished. `POST /:id/modpack` (reinstalling a modpack on an already-running server, used by `ModpackVersion.svelte`'s in-place update flow) calls `downloadModpack()` directly, without going through `run()`/`whenClearToBoot` at all, so a blocked mod found there is silently missing on the next boot — same as before this feature existed — rather than surfacing a "waiting on mods" modal for a server that was never actually held and has already started.
- While held, the console carries one line the frontend keys on:
  `[Arth Hosting] This server has the following mods that need to be downloaded manually: {"mods":[…]}`
  Each entry has `projectId`, `fileId`, `name`, `fileName`, `logoUrl`, `pageUrl` and `downloadUrl`. **Keep this string stable** — `Terminal.svelte` matches it verbatim and dispatches a `manualModsRequired` window event with the parsed list. State stays `starting` throughout.
- Releasing is `resumeManualMods(id)` (the upload happened) or `releaseManualModsHold(id)` (the user gave up). `stop`/`stopAsync`/`kill`/`killAsync` all release — a held server has no process to send `stop` to, so its state would otherwise never settle back to `false`.
- API: `GET /server/:id/manual-mods` returns the pending list (empty when nothing is held); `POST /server/:id/manual-mods` takes a multer `files` array, writes the jars into `servers/{id}/mods/`, and calls `resumeManualMods`. It deliberately accepts **zero** files — that's the user starting without a mod they couldn't get, and refusing would leave stopping as the only way off the hold. There's no `run()` call on that path; the boot is already waiting inside `whenClearToBoot`.
- Frontend: `ManualModsModal.svelte` (opened from the window event, with a 10s poll of the endpoint as a tab-independent backstop) lists each mod with its CurseForge download link and matches staged files back to the expected `fileName`.

#### Multi-Node Support (Ocelot)
Each node is a fully independent Quartz instance with its own `accounts/`, `servers/` and `config.txt` — no shared state, no central registry and no load balancing. Nodes differ by `nodeName`, `address` and a non-overlapping `idOffset`/`maxServers` id range; `/server/reserve` hands out ids from that range. The public panel host is `{nodeName}.{apex}` (`utils.panelNodeHost`).
- Observer pins a user to one node by storing `localStorage.userNode`, which becomes its `apiurl`. The per-server `usingOcelot`/`getServerNode()` routing in `req.ts` is effectively dead: `PUBLIC_USING_OCELOT` sets `usingOcelot = false`.
- Support tooling (Vega/Resolve, the Arth Hosting MCP connectors) talks to each node's `/agent` and `/mcp` separately.

#### Panel Console Logging
The console wrapper at the top of `run.js` prints `[timestamp] [tag] message`, where the tag is derived from the **call site** by `scripts/logPrefix.js` — `[mc]`, `[info]`, `[server/files]`, `[quartz]` for run.js, package name for node_modules. Nothing needs to opt in, so new scripts and routes are tagged automatically.
- Do **not** add a second console wrapper. Dedup keys on the raw message; a wrapper that prepends to the message would make every line from a file look like a repeat of the last. Tagging is folded into the existing wrapper for this reason.
- `console.warn`/`console.error` are tagged but never deduped.
- **Never echo a server's console into the panel's.** Server output already goes to `terminalOutput[id]` (which the frontend reads) and, on a crash, to `logs/crash.txt`. Log the *fact* of a failure with the server id, not its output.
- Account objects must never be logged — they carry `password`, `salt` and `token`.

#### Automated Modpack Checks
`scripts/modpackChecker.js` boots the most-downloaded modpacks `SLOT_COUNT` (currently **3**) at a time and records whether each reaches an online state. The slots drain a shared work queue (each pulls the next pack the moment its current one settles — a slow pack doesn't stall the other slots), and `progress.currentPacks` is **slot-indexed** with `null` for a drained slot, each entry carrying its own `phase`; the stream endpoint and both admin components skip the nulls. Runs **weekly** (Sunday 04:15) as the `checkModpacks` system task, or on demand via the `checkModpacks` console command. Results land in `logs/modpackChecks.json`.
- Coverage: Forge (CurseForge) only, on every version in `FORGE_GAME_VERSIONS` — `1.18.2, 1.12.2, 1.20.1, 1.16.5` — ranked and fetched **per version**. `topForgeModpacks` pages CurseForge's ranked search (`TOP_N`=12 candidates per page) until `TARGET_CHECKED_PER_VERSION` (**15**) packs actually resolve to something checkable, not just discovered — a single fixed-size page used to leave a version with only however many of its top candidates survived `resolveForgePack` (no file for that version, distribution disabled, a Forge tag that turned out to be a false positive), often well under the target. Paging stops early if CurseForge runs out of results, or after `MAX_CANDIDATES_PER_VERSION` (**60**) candidates looked at, so a version genuinely thin on Forge packs can't page forever. Unresolvable candidates are still kept in the results (as `skipped`, with a reason) for visibility — they just don't count toward the target. That's up to ~60 packs checked per run across all four versions, each of which can take two attempts, which is why the schedule is weekly rather than 12-hourly. `run.js` rewrites the cron of an existing `checkModpacks` task on boot, so panels created before the switch move to weekly on their next restart. Fabric is no longer in the batch run, but `resolveFabricPack` is kept so the admin recheck button (`checkOneModpack`) still works on old `mr` rows in the log.
- Ranking is by download count: CurseForge `sortField=6` (TotalDownloads, **not** 2/Popularity, which blends recency and relevance).
- **Forge packs are checked as their server pack when one exists**, mirroring the customer flow (see the server-pack note under Mods & Plugins): `resolveForgePack` walks the fetched file list (newest first) and installs the newest file whose `serverPackFileId` (or `alternateFileId` when no `serverPackFileId` is set) resolves to a server pack — even when the very latest file has none — marking the pack (and its result's `mods` object) `serverPack: true`. If no server pack resolves, it falls back to the newest client file rather than skipping the check. Because a server pack has no manifest, the checker can't wait on the index-file rewrite — `waitForModpackInstall` instead polls `mc().isModpackDownloadSettled(id)`, a flag on the per-server download record that every `downloadModpack()` exit path sets. Finishes name the record they belong to, so a download abandoned by an earlier timed-out pack can't settle a newer install in the shared slot. Server-pack results report `expected`/`manifest` as 0 with the real `installed` count (an empty `mods/` after extraction is an outright failure), and the admin modal labels them accordingly. `installed` counts live `.jar` files *after* the client-side/conflict filters have run on the bundle, so `removedClientSide`/`disabledByConflict` are real numbers on server-pack rows too and the log line and modal report them.
- Every pack object and result carries `gameVersion`; the log adds `gameVersions` (versions actually covered) alongside the legacy single `gameVersion` field.
- Uses **`SLOT_COUNT` reserved server slots** — ids `modpackCheckServerId` (config.txt, default `50000`) through `+ SLOT_COUNT - 1`, so raising the constant claims more consecutive ids — each wiped between packs. A slot is refused at startup if it falls inside `[idOffset, idOffset + maxServers)` — the range `/server/reserve` hands to customers — or if `10000 + id + 66` isn't a valid port; the run refuses if *any* slot fails that check, naming the offenders.
- Each slot is deliberately **smaller than a customer server**: `CHECK_RAM_GB` (5) via `ramOverrideGB` and `CHECK_CPU_CORES` (1) via `cpuCoresOverride`, both read by `run()` in `mc.js`. Three slots at one core each is roughly the footprint two four-core slots had, so the higher concurrency doesn't cost the customer servers sharing the box more CPU than before. One core does mean slower boots, which trades against `START_TIMEOUT_MS`.
- `cpuCoresOverride` is a general `server.json` field, not a checker-only one: `run()` pins every server to four threads from a rotating pool unless it asks for fewer, clamped to the thread count the machine actually reports.
- Its `server.json` carries `adminServer: true` (so the subscription sweeper won't bin it) and `modpackCheck: true` (so `backups.js` won't back up a throwaway world).
- **Install and boot are deliberately sequential.** `run()` normally kicks off `downloadModpack()` and spawns the server concurrently; for Fabric there's no installer step to mask that, so a half-installed pack could reach "Done" and be recorded as a pass. The checker downloads first, waits for the index file to be rewritten with `currentVersionDateAdded` (which only happens after every mod download settles), then calls `run()` with `modpackURL` undefined.
- A missing `assets/jars/<loader>-<version>-*.jar` is reported as `skipped`, not `failed` — the loader jar is the panel's problem, not the pack's. Checked per pack version, so a panel with a Forge 1.18.2 jar but no 1.12.2 one skips only the 1.12.2 packs.
- A failed attempt is **retried once**, killing the container and wiping the slot in between. Per-attempt timeouts are unchanged, so a failing pack costs up to twice the wall time. `attempts` and `firstFailure` are recorded on the result. `skipped` never retries.
- **A single on-demand recheck (`checkOneModpack`, `isSingleRecheck: true`) records far richer data than the batch sweep does for the same pack** — the weekly sweep stays lean; a targeted recheck should explain its own failure. On that path the result's `diagnostics` carries: `summary` (a plain `hint` plus installSettled, the last install step and how long nothing followed it, pipeline exceptions, archive size vs Content-Length, the slowest step, archive central-directory integrity); `installTrace` (from `scripts/diagnostics.js`, written by `mc.js` — every curl attempt with per-hop response headers, every exec with command/duration/exit code/signal/output tails via `tracedExec`, extraction and copy counts, manifest classification, where the install settled, threw, or had a stale finish ignored); `timeline` (a slot sample every 5s — phase, archive bytes, temp/ and mods/ counts, settled?, last step, load, free memory — downsampled to 120 when stored); `slotSnapshot` (taken *before* cleanup: bounded file tree, `unzip -Z -t` on the archive, `unzip -v`, processes whose args touch the slot, `df -Pk`/`df -Pi`, memory/load, the install record); `processErrors` and `panelLog` (see below); plus timings, per-mod `downloadProgress`/`failedMods`, `archiveDownloadProgress`, `lastExit`/`looksLikeOOM`, and `attemptHistory` when it retried. `consoleTail` is 20000 chars on every outcome. `getLiveDiagnostics()` serves the in-flight view (`GET /agent/modpack/checkOne/progress` → `live`). List views (`/agent/modpack/checks` without platform+projectId, `GET /admin/modpack-checks`) strip `diagnostics`/`attemptHistory`.
- **Swallowed errors are recorded, not just printed.** `run.js`'s process-wide `unhandledRejection`/`uncaughtException` handlers log and carry on — which keeps one bad callback from taking customer servers down, but also made a pipeline that threw halfway look exactly like a hang. `scripts/diagnostics.js` keeps bounded in-memory ring buffers of those errors and of every panel console line (fed from the console wrapper at the top of `run.js`), readable over `/agent` via a single recheck's `processErrors`/`panelLog` (filtered to lines mentioning the slot id). `diagnostics.js` has no dependencies on purpose — `run.js` requires it before anything else loads.
- **`exec` in `mc.js` must stay module-level.** `downloadModpack()` and `finishServerPackInstall()` call it; the only other declaration is block-scoped inside `run()`. For a long time it wasn't module-level, so every server-pack and `.mrpack` install threw `exec is not defined` at its unzip step, the rejection was swallowed (above), `temp/` sat empty, the install never settled, and the checker reported "didn't finish downloading within 6 minutes" — for 0 of 62 packs. Callbacks in that pipeline now go through `tracedExec`/`failInstall`, so a throw is traced and settles the install immediately instead of stalling it.
- Results carry `mods: { expected, installed, manifest, removedClientSide, disabledByConflict }`. CurseForge serves nothing for mods whose authors disabled third-party downloads, so a pack can install partially and still boot — a pass with far fewer mods than expected is not a healthy pack. `manifest` is what the pack declared; `expected` is that minus the mods the panel itself removed (`clientsidemods.txt`) or disabled (`modconflicts.json`), because those downloaded fine and counting them as missing made every modded pack look like a partial install. `installed` counts live `.jar` files, so a `.jar.disabled` is excluded from both sides.
- The two filters run inside `downloadModpack`, *synchronously* right after the index file is written — and that write is the checker's completion signal, so the filtering is always finished before the checker looks at `mods/`. They record what they took out in `mc.js`'s `modFilterStats`, read back via `getModFilterStats(id)`; `runAttempt` calls `resetModFilterStats(id)` so a retry can't inherit the previous attempt's numbers.
- `GET /admin/modpack-checks` serves the log behind the existing `verifyAdmin` middleware, plus `running`, live `progress`, and `forgeGameVersions`. This drives the admin Modpack Checker modal and stays admin-only since it also carries `consoleTail` and per-mod debug stats. (Search results no longer show a per-pack pass/fail badge for admins — only the public verified checkmark.)
- `GET /modpack-checks` (`routes/modpackChecks.js`) is the public, unauthenticated counterpart: it serves the same `results` array trimmed to `platform, projectId, gameVersion, status, checkedAt` — nothing sensitive — and drives the green "verified" checkmark on a modpack search result (`verified` prop on `ModpackResult.svelte`, populated via `verifiedByPack` in `Modpacks.svelte`) for every visitor, not just admins.
- The **Modpack Checker** button on the admin dashboard opens `ModpackChecksModal.svelte`, which renders the results grouped by loader + game version (with per-row console tail on expand) or, while a run is in flight, its live progress — polling the same endpoint every 5s until `running` goes false.
- Because a Forge pack can now be checked on several versions, `Modpacks.svelte` de-duplicates results per `platform:projectId` (`verifiedByPack`, built by the `buildChecksMap` helper), preferring the result matching the server's own version and otherwise the most recent.

#### Agent Routes (`/agent`)
- **Port survey:** `GET /agent/node/port-survey?offset=0&limit=25` / MCP `get_node_port_survey` is a read-only, paginated snapshot of up to 2,000 numeric server slots (maximum 50 per page). It reports jar-name detection and selected numeric config fields without returning raw files, expected Docker launch mappings, observed Docker port bindings when available, and sockets visible in Quartz's own network namespace. It compares predicted mappings across the scanned fleet, configured port values within the current page, and Docker-reported published overlaps. These are potential overlaps, not proof of a running listener or an actual bind conflict: TCP/UDP and bind addresses matter, the process namespace may not be the host, and container-internal listeners and external reservations are not inspected. Check `partial`, per-source status, pagination and truncation before drawing conclusions. Existing `/agent` and `/mcp` authentication and loopback/solo behavior apply unchanged.
- Endpoints in `routes/agent.js`, mounted at `/agent`. Originally meant to be called only by a local AI agent (e.g. Claude Code) working on this repo; now also reachable over the network by any caller presenting valid admin credentials — the intended non-local consumers are the Resolve customer support app and the "god" desktop admin tool, not Observer or any other client.
- Gated by an `agentAuth` middleware (`routes/agent.js`) with paths in:
  - **Loopback** — any request whose socket is `127.0.0.1`/`::1` is trusted outright, same as before this existed. Since `run.js` never sets `trust proxy`, `req.socket.remoteAddress` can't be spoofed via `X-Forwarded-For`.
  - **Solo mode** — no `adminAccess` flag is ever set on a solo install's one account (same reasoning as `routes/admin.js`'s `verifyAdmin`), so a non-local request is let through unauthenticated, same as every other `/admin/*` route already is in solo mode.
  - **Admin username/token** — in provider mode, a non-local request needs the same `username`/`token` headers `routes/admin.js`'s `verifyAdmin` checks (a real admin account with `adminAccess: true`, and `token` matching the account's stored token). Every non-local request is logged (`[agent] <accountFile> <method> <path>`) as an audit trail, since this grants network access to customer accounts, Stripe data and live server console output.
- `/agent`'s own endpoints are read-only by convention, with one explicit carve-out (`/agent/actions/*`, below) — they exist to give an agent (local or admin-authenticated) visibility into live data (Stripe, accounts, servers) without it needing DB/API credentials of its own. This did not change when network access was added — admin credentials prove *who*, not that write access is suddenly safe to grant remotely.
- Every endpoint carries a `// UI: "Category > Name"` comment directly above its handler in `routes/agent.js` — this is the display name/grouping a future consumer (e.g. the Resolve customer support app) should use to represent the route, plus a plain-language description and which file(s) the data is actually sourced from (a live file, or in-memory state that was never persisted). Keep this comment in sync with the route.
- **Trashbin fallback.** A freed server (subscription lapsed, moved to `trashbin/{id}-{owner}` by `enforceSubscription()` — see [Restoring an Expired Server](#restoring-an-expired-server) above) isn't actually gone: nothing in this codebase purges `trashbin/` automatically, so its files typically sit there indefinitely. Every server-scoped `/agent` route resolves its target through `resolveServerRoot(id)` (`routes/agent.js`), which checks `servers/{id}` first and falls back to the account's trashbin archive — found the same way `routes/server/restore.js`'s `resolveGroup()`/`findArchives()` does, just starting from a bare id instead of a customer's session. Every affected response carries a `trashed` boolean (and `account/servers`/`account/byServer` also carry `archivedAt`) so a caller can tell "reading live data" from "reading an archive." Only runtime-only data (state, terminal output, FTP mount, last exit reason) can't be recovered this way — that's in-memory and dies with the process regardless of what happens to its files on disk. `get_trashed_server_info` (below) is purpose-built for the trashed case: world size, player count, last-modified date, integrity warnings.
- Current endpoints:
  - Billing
    - `GET /agent/stripe/subscriptions?email=|accountId=|customerId=|account=` — "Billing > Get Stripe Subscriptions". Stripe API, resolved via the account's `stripeCustomerId`.
  - Account
    - `GET /agent/account?email=|accountId=|account=` — "Account > Get Account Object". `accounts/{type}:{identifier}.json`.
    - `GET /agent/account/linked?email=|accountId=|account=` — "Account > Get Linked Accounts". `scripts/accountLinking.js` across `accounts/*.json`.
    - `GET /agent/account/logs?email=|accountId=|account=&linked=&event=&outcome=&since=&limit=&offset=` — "Account > Get Customer Logs" (MCP `get_customer_logs`). Reads `logs/customerlogs/<accountId>.json` (see [Customer Event Logs](#customer-event-logs)). Includes every account sharing the billing email unless `linked=false`; an exact `acc_…` accountId whose account file was deleted still returns its log.
    - `GET /agent/account/resetState?email=|accountId=|account=` — "Account > Get Reset State". `accounts/{type}:{identifier}.json` + Stripe API (`getCustomerCreationDate`).
    - `GET /agent/account/servers?email=|accountId=|account=` — "Account > Get Owned Servers". `accounts/{type}:{identifier}.json` joined against `servers/{id}/server.json`, falling back to `trashbin/{id}-{owner}/server.json` when the live folder is gone (see Trashbin fallback above) — `missing: true` alone no longer means the data is gone, check `trashed`/`archivedAt`.
    - Account lookups (all four above + Stripe subscriptions) resolve a caller-supplied identifier in this order: the account **file stem** `{provider}:{identifier}` (e.g. `discord:6iq_`) passed as `account=` — or as `accountId=` when it has the `x:y` shape — then a raw `data.accountId` UUID, then an exact `data.email`. The stem path exists because external callers (the Resolve support app, the "god" tool) hold an id that decodes to `{node}*{provider}:{username}`, never the internal UUID. **Caveat:** for `email`/`google` accounts the decoded `username` is a lossy prefix of the real identifier (`wrennuin@gmail.com` → `…email:wrennui`), so the stem won't match — those callers must pass the full `acc_…` string (it often equals `data.accountId` verbatim) or the billing `email=`. A missed lookup returns `404 { error, reason: "account_not_found" }` — distinct from an unrouted path so a caller can tell "wrong identifier" from "endpoint missing".
    - `GET /agent/account/impersonateLink?email=|accountId=|account=` — "Account > Get Admin Impersonate Link". The Observer `/admin-impersonate` URL for the account. Unlike every other route it **returns the account's live session token**, so treat the URL as a credential: hand it only to the admin who asked. Returns `no_token` if the account has never signed in.
    - `GET /agent/account/byServer?serverId=` — "Account > Get Account By Server". `servers/:id/server.json` `accountId`, falling back first to `trashbin/{id}-{owner}/server.json` (Trashbin fallback above) then to a scan of `accounts/*.json` `servers` arrays. For a ticket that only names a server, live or freed.
  - Server
    - `GET /agent/server/:id/state` — "Server > Get State". In-memory `scripts/mc.js` state.
    - `GET /agent/server/:id/lastExit` — "Server > Get Last Exit Info". In-memory `scripts/mc.js` `lastExitInfo`.
    - `GET /agent/server/:id/terminalTail?chars=` — "Server > Get Terminal Tail". In-memory `scripts/mc.js` `terminalOutput`.
    - `GET /agent/server/:id/console?chars=` — "Server > Get Console Stream". Same terminal output, simplified via `scripts/files.js`; does not consume `mc.readTerminal()`'s shared cursor.
    - `GET /agent/server/:id/config` — "Server > Get Server Config". `servers/:id/server.json`, plus `leftoverSignals` (Bukkit/Paper config files, non-empty `plugins/`, extra `world/datapacks/` folders, stray loader jars) and `paperVersionHistory` from lightweight fs checks under `servers/:id/` — surfaces a half-finished server-software switch. Trashbin fallback applies (see above); response carries `trashed`.
    - `GET /agent/server/:id/loaderBuild` — "Server > Get Loader Build Info". Filesystem listing under `servers/:id/libraries/net/...`, via `mc.pickLoaderBuild()`/`mc.usesLoaderArgFile()`. Trashbin fallback applies; response carries `trashed`.
    - `GET /agent/server/:id/fileExists?path=` — "Server > Get File Existence". Filesystem check under `servers/:id/...`, path-traversal-checked via `scripts/security/pathtraversal.js`. Trashbin fallback applies; response carries `trashed`.
    - `GET /agent/server/:id/listDir?path=` — "Server > List Directory". Non-recursive listing (name/type/size/mtime, ≤500 entries) of one dir under `servers/:id/...`, path-traversal-checked. `path` defaults to the server root. Trashbin fallback applies; response carries `trashed`.
    - `GET /agent/server/:id/fileText?path=&maxBytes=` — "Server > Read Text File". Bounded read (default 20KB, cap 200KB, returns the **last** `maxBytes` so a log tail is the default) of one text-shaped file (`.log .txt .properties .yml .yaml .json .mcmeta .toml .cfg .conf .ini .sh .bat`) under `servers/:id/...`, path-traversal-checked. Any other extension is refused. Also reads rotated `.log.gz` logs (`logs/2026-09-20-3.log.gz`): they are gunzipped in memory and sliced like a plain file, so `totalBytes`/`returnedBytes`/`truncatedStart` describe the decompressed text and the response adds `compressed: true` and `compressedBytes`. Only `.log.gz` is accepted, not arbitrary `.gz`, and an archive over 8MB compressed or inflating past 32MB is refused (413) rather than read; a corrupt one is a 422. Trashbin fallback applies; response carries `trashed`.
    - `GET /agent/server/:id/logScan?lines=` — "Server > Scan Latest Log". Tail of `logs/latest.log` (default 80 lines, cap 400) + error/fatal/stacktrace/"can't proceed" lines from its last ~1MB (≤120) + newest `crash-reports/*.txt` name+mtime. For "why won't this server start". Trashbin fallback applies; response carries `trashed`.
    - `GET /agent/server/:id/backups?limit=&offset=` — "Server > Get Backups". World-only ZIP inventory under `backups/{id}/`, newest first, with sizes, dates and in-memory job progress (`scripts/backupInspection.js`). Keyed by reusable slot id, not customer — confirm ownership separately.
    - `GET /agent/server/:id/backups/:timestamp/contents?limit=&offset=` — "Server > List Backup Contents". ZIP directory listing of one backup; never extracts or restores. Refuses an in-progress backup, unsafe identifiers and symlinks.
    - `GET /agent/server/:id/backups/progress` — "Server > Get Backup Progress". In-memory backup job state; lost on restart, and `null` doesn't mean no backup ran.
    - `GET /agent/server/:id/bootCheck/progress` — "Server > Get Boot Check Progress". Outcome of a `server.verifyBoot` watch job (`online`, `crashed`, `never_started`, `timed_out`), kept for 15 minutes.
    - `GET /agent/server/:id/restore/plan?email=|accountId=|account=` — "Server > Get Restore Plan". The same `buildRestorePlan()` the customer's Restore button uses (see [Restoring an Expired Server](#restoring-an-expired-server)). Reserves nothing.
    - `GET /agent/server/:id/restore/progress` — "Server > Get Restore Job Progress". The nine-step status of a restore job, whichever side started it; kept for 15 minutes.
    - `GET /agent/server/:id/trashInfo` — "Server > Get Trashed Server Diagnostics". World size, player count, last-modified date (`getLastModified`) and integrity warnings (`getWarnings`: `missing_world`, `missing_jar`, `missing_server_json`) for a server, live or trashed — same logic as `routes/server/restore.js`'s restore-plan helpers, duplicated locally since that file is a router built around an authenticated customer session, not a library. Source: `servers/:id/...` or `trashbin/{id}-{owner}/...`, resolved via `resolveServerRoot()`.
  - Modpack
    - `GET /agent/server/:id/modpack/status` — "Modpack > Get Download Status". In-memory `scripts/mc.js` download state.
    - `GET /agent/server/:id/modpack/progress` — "Modpack > Get Download Progress". In-memory `scripts/mc.js` progress state.
    - `GET /agent/server/:id/modpack/modFilterStats` — "Modpack > Get Mod Filter Stats". In-memory `scripts/mc.js` `modFilterStats`, reflecting `servers/:id/mods/`.
    - `GET /agent/server/:id/modpack/manualMods` — "Modpack > Get Pending Manual Mods". In-memory `scripts/mc.js` manual-mod-hold state.
    - `GET /agent/modpack/installerJar?loader=&version=` — "Modpack > Get Installer Jar Availability". `assets/jars/` directory listing.
    - `GET /agent/modpack/checks?status=&platform=&projectId=&loader=&gameVersion=&limit=` — "Modpack > Get Automated Check Results". The weekly sweep's log (see Automated Modpack Checks above). `platform`+`projectId` together return that one pack's full record including `consoleTail`. Source: `scripts/modpackChecker.js`'s `readLog()`.
    - `GET /agent/modpack/checkOne?platform=&projectId=&gameVersion=&loader=&name=&slug=` — "Modpack > Run Single Check". Same job the admin dashboard's recheck button runs (`scripts/modpackChecker.js`'s `checkOneModpack()`), reachable over `/agent` — see the richer-diagnostics note under Automated Modpack Checks above. Fire-and-forget: answers `{started: true}` immediately, 409 if the shared recheck slot is already busy. Never touches a customer server.
    - `GET /agent/modpack/checkOne/progress` — "Modpack > Get Single Check Progress". `running`/`progress` for a check started by the route above (or the admin button, or the weekly sweep — one shared flag), plus `live` for a single recheck (phase, fresh slot sample, recent timeline, install-trace tail, process errors so far). Read the finished result back with `GET /agent/modpack/checks` once `running` is false.
  - Clone
    - `GET /agent/clones` — "Clone > List Staff Clones". Every staff clone slot (free / copying / ready / unavailable / foreign), each ready clone's `clone` block (source id, label, who, when, consistency), the slot range, limits and any configuration problem. Source: `scripts/staffClone.js` over `servers/{id}/server.json`, the in-memory jobs and `logs/staffClones.json`.
    - `GET /agent/server/:id/clone/progress` — "Clone > Get Clone Progress". Status, phase, file/byte progress and final result (consistency, files changed during the copy, everything skipped and why) of the clone job for slot `:id`. 404 when no job was recorded.
  - Infrastructure
    - `GET /agent/node/capacity` — "Node > Get Capacity". `assets/data.json` + live `servers/` count.
    - "Node > Get Health Status" is **not implemented** — no heartbeat/health data exists anywhere yet to read.
  - FTP
    - `GET /agent/server/:id/sftpSurvey?account=<account-stem>` — `survey_server_sftp` uses the active SFTP credential internally, verifies the container host key, authenticates on loopback and compares `/server` listing names with the host folder. It returns no credentials or file contents. Results are snapshots; empty directories can be valid and public reachability is not tested.
    - `GET /agent/server/:id/restartSurvey` — `survey_server_restart`: bounded logical disk use, actual startup and UI limits, watchdog snapshot, scoped schedules, sanitized recent panel events, and Docker state/events for exact server mounts. History can be missing, no initiator is inferred, and no commands or file contents are returned. Docker evidence requires Docker CLI access.
    - `GET /agent/server/:id/ftp/mountStatus` — "FTP > Get Mount Status". `servers/:id/server.json` existence vs. the in-memory mount list `scripts/ftp.js` builds on each `startFtpServer()` call.
    - `GET /agent/server/:id/ftp/keyStatus` — "FTP > Get Access Key Status". In-memory `scripts/security/rce.js` `fileAccessKeys` (existence only, never the key value).
  - Code
    - `GET /agent/code/layout` — "Code > Get File Layout". Filesystem listing of the panel's own source: every `.js` file under `routes/` and `scripts/` (recursively — `routes/server/*.js` and `scripts/security/*.js` are included), plus the top-level entry scripts (`run.js`, `setup.js`), each with size and modified time. Deliberately scoped away from `servers/` and `accounts/` — that's customer data, already behind `fileText`/`listDir` and its own path-traversal checks — this is a map of the panel's own code, not a general file browser.
    - `GET /agent/code/file?path=&offset=&maxBytes=` — "Code > Get Source File". Raw source of one `.js` file from the exact set `/code/layout` enumerates — `run.js`, `setup.js`, or anything under `routes/`/`scripts/` — refused otherwise (wrong extension, outside the allowlist, or a traversal attempt) with one 400. `maxBytes` defaults to 100000, caps at 300000 (comfortably fits every file in the project, including `scripts/mc.js` at ~114KB); `offset` pages through anything that doesn't fit in one call.
  - Discovery
    - `GET /agent/catalog` — every read-only capability **this** node exposes, as machine-readable descriptors (id, category, path, which params go in the path vs the query). Source: `scripts/agentCatalog.js`, the same module `routes/mcp.js` builds its tools from, so the catalog can't describe a tool set the node doesn't serve. Exists because nodes don't upgrade in lockstep — "which functions exist" is a per-node question and only the node can answer it. vega consumes this (`lib/agent-catalog.server.ts`) instead of hardcoding a list, which is what it used to do, and which drifted into advertising sixteen endpoints no node has ever implemented.
- When adding a new agent endpoint: add it to `routes/agent.js` (inherits `agentAuth` automatically), give it a `// UI: "Category > Name"` comment describing what it returns and its source file(s), keep it read-only unless there's a specific reason not to, add a matching tool entry to `scripts/agentCatalog.js` (which both `/mcp` and `/agent/catalog` read), and document it in this list

#### Agent Actions (`/agent/actions`)
The only routes under `/agent` that change anything. Defined in `scripts/agentActions.js` as a **closed verb list, not a write proxy** — each verb is a named, reviewed operation with a fixed blast radius, and adding one is a code change someone reads.
- Current verbs: `server.restart`, `server.start`, `server.clone` (see [Staff server clones](#staff-server-clones) — direct MCP tool `clone_server`, no approval), `server.stop`, `server.setVoiceChatPort` (see [Simple Voice Chat configuration and repairs](#simple-voice-chat-configuration-and-repairs)), `server.verifyBoot` (starts a stopped server and watches it as a background job — read the outcome with `/agent/server/:id/bootCheck/progress`), `server.restore` (runs the customer restore flow's own `buildRestorePlan()`/`runRestore()`; refuses `live`, `conflict` and `not_owned`), `server.changeVersion` (see [Mycelium version changes through Vega](#mycelium-version-changes-through-vega)), `server.clearLoaderArtifacts` (deletes the `libraries/`, `.fabric/`, `versions/` caches that make a half-finished software switch report a bogus install failure), `server.remountFtp` (the "my files are empty over FTP" stale-mount case), `account.resetPasswordAttempts`, `account.grantFreeServer` (adds one to `freeServers` - only that JSON field changes, no server is created/restored), and `node.refreshCode` (`scripts/nodeRefreshAction.js`: `git pull --ff-only` then the supervised hot reload; refuses unless Docker mode, a clean tracked tree with no local commits ahead, no installs/backups/modpack checks running, and every server settled at `"true"` or `"false"`).
- **Nothing that destroys customer data is here, and nothing that does should be added.** Deleting a server, deleting a backup, or anything unrecoverable on one HTTP call stays in the panel behind a human looking at the screen.
- `GET /agent/actions` lists the verbs. `POST /agent/actions/:verb/preflight` reports what the verb would do to that exact target right now — current state, the effect in plain language, and whether it refuses outright — and changes nothing; a refusal is a 200 with `ok: false`, since the caller asked a question and got an answer. `POST /agent/actions/:verb/run` preflights again itself and refuses on the same terms with a 409, so a target that moved between approval and execution stops rather than being acted on from a stale picture.
- Writes are logged for **every** caller including loopback (`[agent] ACTION <verb> by <who> args=…`), unlike the read audit line which skips local traffic.
- **Deliberately not MCP tools — except low-risk verbs.** An MCP client is a model deciding for itself what to call, and a write belongs behind a person. vega's MCP server can only record a proposal; a human approving it in vega's fix queue is what reaches `/run`.
- **Low-risk verbs** (`lowRisk: true` + `mcpName` on the verb in `scripts/agentActions.js`) are the one carve-out: `routes/mcp.js` exposes them as MCP tools an agent calls directly, no vega approval. Both paths go through `agentActions.runAction()`, so the preflight, 409-style refusal and `ACTION` audit line (tagged `via mcp`) are identical. Currently `server.start` → `start_server` (refuses unless the server is stopped, `mc.getState()` is `"false"`) and `server.clone` → `clone_server` (see [Staff server clones](#staff-server-clones); the panel owner explicitly chose to run it without approval because it only reads the source and writes only into a reserved staff slot). A verb may declare `optionalParams` next to `params`; they become optional string properties of its MCP tool and `required: false` in `GET /agent/actions`. A verb whose repeat call makes something new sets `idempotent: false` so its MCP annotation doesn't claim otherwise, and `execute(args, context, who)` receives the audit label as its third argument. Only mark a verb low-risk if its worst case is trivially undone (or, like clone, bounded, additive and isolated), disconnects no one and can't touch or overwrite customer data — `server.stop`/`server.restart` don't qualify.
- `mc.getState()` returns strings (`"false"`, `"starting"`, `"installing"`, `"true"`, `"stopping"`), so preflights use `isStopped()` rather than truthiness — a bare `if (mc.getState(id))` treats a stopped server as running.

#### MCP Server (`/mcp`)
`routes/mcp.js` runs an MCP (Model Context Protocol) server over Streamable HTTP on the panel's own Express app and port, exposing every `/agent` route above as a tool. An MCP client — Claude Code, the Resolve support app, the "god" desktop tool — points at `http://<panel>:<port>/mcp` and discovers what it can ask for, instead of each consumer hand-rolling a client for 24 REST endpoints. The REST routes are unchanged and still the thing to call directly from code.
- **It owns no data.** Each tool is a thin in-process call into the matching `/agent` handler through a fabricated req/res, not a loopback HTTP request — same handlers, same answers, no port to guess. `routes/agent.js` exports `agentAuth` for this.
- **Same gate, no new trust boundary.** `router.use(agentAuth)` fronts `/mcp`, so loopback is trusted outright, solo installs are open, and a network caller in provider mode needs the admin `username`/`token` headers. The caller's own socket and headers are forwarded into the internal call, so `agentAuth` reaches the same verdict it would for a direct `/agent` request and the non-local audit line still records who asked for what — with the query string on it, since `[agent] … GET /agent/account` with the lookup dropped records nothing much. Tools stay read-only for the same reason the routes do.
- **Stateless.** `sessionIdGenerator: undefined` and `enableJsonResponse: true`, with a fresh `Server` + transport per POST — one caller's session can never be reused by another, which matters when callers authenticate as different admins. There's no server-initiated stream and no session to delete, so `GET`/`DELETE` answer 405, as the spec asks of a server without one. A POST must send `Accept: application/json, text/event-stream` (the transport enforces it).
- **Tool definitions are raw JSON Schema**, held in the `TOOLS` array in `scripts/agentCatalog.js` (moved out of `routes/mcp.js` so `/agent/catalog` can serve the same descriptions without a second copy) — the low-level `Server` + `setRequestHandler` path is used rather than `McpServer.registerTool`, which would require Zod shapes for what are just the routes' existing query params. Each entry's `title` is the same `Category > Name` string as the route's `// UI:` comment. A route's path params are written `{id}` and substituted out of the arguments; every other declared argument becomes a query param, stringified (a client sending `chars` as a JSON number would otherwise reach `parseInt()` as a number and `isSafePathSegment()` as a non-string). Undeclared arguments are dropped.
- **A boot-time check keeps the two lists in step**: `routes/mcp.js` walks the agent router's own stack and warns for any GET route with no tool, and any tool pointing at a route that doesn't exist. Nothing else forces the sync, and a silently unreachable route is the failure this catches. `/catalog` and `/actions` are exempt (`NOT_TOOLS`) — the first would be a tool that returns the tool list, and the second is withheld from MCP on purpose.
- A 4xx from the underlying route comes back as `isError: true` carrying the route's own explanation ("Provide one of: email, accountId, account") — the model can usually fix those itself, and reporting them as a successful empty answer would hide them. A handler that never answers releases after 30s rather than leaving the tool call pending forever.

#### Configuration

`config.txt` is plain `key=value` text, parsed by `utils.getConfig()` into an object of **strings**. `assets/template/config.txt` is the authoritative key list, with a comment on each key; `run.js` rebuilds `config.txt` from it on every boot and drops keys the template doesn't have. Main keys: `nodeName`, `address`, `idOffset`, `maxServers`, `mode` (`solo`/`user`/`provider`), `dockerMode`, `serverStorageLimit`, `curseforgeKey`, `stripeKey`, `googleOAuthId`/`googleOAuthSecret`, the plan product ids `basic`/`plus`/`premium`/`max`, `testingMode` (caps containers at 1GB), `deeplKey`, `pepper`, `cloudflare*`, `enableVirusScan`, `enableFreeTrial`, `setup`. Staff clone keys (`staffCloneServerId`, `staffCloneSlots`, `staffCloneMaxGB`) are in the template with empty values, meaning "use the default". Optional keys read elsewhere (for example `modpackCheckServerId`) fall back to a default when absent.

The HTTP port is not a config key: Quartz listens on `process.env.PORT`, default **4000**. Each module reads the config at require time, so changes need a restart or a `refreshCode`.

### API Patterns

Routers are mounted at the root (`/server`, `/info`, `/accounts`, `/checkout`, `/admin`, `/agent`, `/mcp`, `/node`, `/referrals`, `/curseforge`, `/translate`, `/modpack-checks`, and `extensions/*.js` at `/x/<name>`). There is no `/api` prefix.

Authenticated requests send two headers: `username` (the account file stem, e.g. `email:a@b.com`) and `token`. Some OAuth and password-reset flows use query parameters instead.

```javascript
// routes/server/*.js — typical shape
router.post("/:id/something", function (req, res) {
  const email = req.headers.username;
  const token = req.headers.token;
  const account = readJSON("accounts/" + email + ".json");
  if (!utils.hasAccess(token, account, req.params.id)) {
    return res.status(401).json({ msg: "Invalid credentials." });
  }
  // …
  res.status(200).json({ msg: "Success." });
});
```

Errors are `res.status(4xx).json({ msg })`. `routes/info.js` uses numeric `error.code`s (100–106) that Observer keys on — don't renumber them. Route order matters: `/server/restore` is mounted before `/server`, and literal paths in `routes/server/index.js` (`/reserve`, `/claim/:id`, `/new/:id`) must stay ahead of `/:id` patterns.

### Common Tasks

#### Adding a New API Endpoint

1. Add it to the matching router in `routes/` and match the surrounding style (callbacks/sync fs, `readJSON`/`writeJSON`, `res.status(...).json({ msg })`).
2. Check access with `utils.hasAccess(token, account, id)` rather than comparing tokens by hand.
3. Resolve any user-supplied path with `resolveInServer()` and run any subprocess through `security/rce.js` helpers.
4. If Observer consumes it, add a function to `observer/src/lib/scripts/req.ts`.
5. Agent-facing endpoints follow the checklist under [Agent Routes](#agent-routes-agent).

#### Working with Servers

1. Each server lives in `servers/{id}/` (the literal Minecraft directory) with its record in `servers/{id}/server.json`.
2. Control servers through `scripts/mc.js` (`run`, `stop`/`stopAsync`, `kill`/`killAsync`, `writeTerminal`, `getState`).
3. Use `scripts/files.js` for file operations and `routes/server/files.js` for the file manager.
4. Before reporting on or changing a server, check `server.json`'s `accountId` against the caller's email group — a freed id can be reassigned, so a folder doesn't prove ownership.

#### Working with Stored Data

1. Use `readJSON`/`writeJSON` from `scripts/utils.js`; there is no database.
2. Keep each read-modify-write synchronous to avoid lost updates.
3. One-off data changes go in `scripts/migrations.js`, tracked by a flag in `assets/migrations.json` so each runs once.

### Testing

Tests are `node:test` suites in `quartz/tests/*.node.cjs`. Install dependencies first (`cd quartz && npm i`), then run from the repository root:

```bash
node --test quartz/tests/<name>.node.cjs
node --check quartz/path/to/file.js   # quick syntax check
```

`refreshCode.docker.node.cjs` needs Docker and `QUARTZ_DOCKER_TEST=1`. Because requiring most modules touches `config.txt`, Stripe and the disk, tests either slice a function out of the source with `vm` or use a `create*(deps)` factory with stubbed dependencies (`createRefreshAction`, `createVersionAction`), inside a temporary working directory. Write new logic so it can be tested the same way.

---

## Observer Frontend

### Overview

Observer is the user-facing web interface built with SvelteKit. It:
- Provides dashboard for server management
- Shows server status, console and players (polled over HTTP)
- Manages authentication and account settings
- Integrates with Stripe for payments
- Allows mod/plugin browsing and installation

### Tech Stack

- **Framework**: SvelteKit 1 with **Svelte 3** — use `export let`, `$:` and `on:click`, not runes
- **Styling**: TailwindCSS 3 + DaisyUI 4 + SCSS
- **Icons**: `lucide-svelte`
- **Build**: Vite, `adapter-node`
- **Type Checking**: TypeScript

### Development Commands

```bash
# Install dependencies
npm i

# Start development server on http://localhost:5173
npm run dev

# Build production version
npm run build

# Preview production build locally
npm run preview

# Type-check Svelte components
npm run check

# Type-check in watch mode
npm run check:watch
```

### Project Structure

```
observer/
├── src/
│   ├── routes/               # SvelteKit file-based routing
│   │   ├── (login)/          # Protected routes (dashboard, server, newserver, billing, expired, admin, …)
│   │   ├── (nologin)/        # Public routes (login, signup, OAuth callbacks)
│   │   ├── (redirects)/      # Utility redirects
│   │   └── admin-impersonate/, dev-login/, reset-password/, api/nodeInfo/
│   ├── lib/
│   │   ├── components/       # Reusable Svelte components
│   │   │   ├── ui/           # Generic UI components (Modal, Alert, etc.)
│   │   │   ├── buttons/      # Button variants
│   │   │   ├── pages/        # Page-specific components (PlayerList, ManualModsModal, RestoreAccessModal, …)
│   │   │   ├── layout/       # Layout wrapper components
│   │   │   └── util/
│   │   ├── stores/           # Svelte writable stores (localStorage persisted)
│   │   │   ├── token.ts      # Auth token
│   │   │   ├── accountEmail.ts # Account file stem (e.g. email:a@b.com), sent as the username header
│   │   │   ├── darkMode.ts   # Theme preference
│   │   │   └── terminalPrefs.ts
│   │   └── scripts/
│   │       ├── req.ts        # Main API client (~43KB - handles all backend communication)
│   │       ├── fileMoves.ts  # File-manager paths with * separators
│   │       ├── i18n.ts       # Internationalization
│   │       ├── utils.ts      # Helper functions
│   │       └── translations.ts
│   ├── hooks.server.ts       # Node monitoring when PUBLIC_MULTINODE is set
│   └── app.html
├── static/                    # Static assets
├── .env                       # Environment variables (local development)
└── svelte.config.js           # SvelteKit configuration
```

### Environment Configuration

Configure via `.env` file (development) or Docker environment variables:

```env
PUBLIC_API_URL=http://localhost:4000/    # Quartz backend address (default when unset)
PUBLIC_MODE=provider                     # solo / user / provider, matching Quartz
PUBLIC_MULTINODE=false                   # Enable multi-node node monitoring
PUBLIC_ALL_NODES=https://a/,https://b/   # Comma-separated node URLs
PUBLIC_STRIPE_KEY=pk_...                 # Stripe public key
PUBLIC_USING_CURSEFORGE=false            # Enable CurseForge support
PUBLIC_LR_URL=https://api.modrinth.com   # Labrinth instance URL
PUBLIC_CUSTOMER_PORTAL_LINK=https://...  # Stripe customer portal link
PUBLIC_GOOGLE_OAUTH_ID=...               # Google sign-in client id
PUBLIC_SITE_URL=https://arthmc.xyz       # Public site URL
```

`PUBLIC_USING_OCELOT` is still read but does nothing useful: setting it sets `usingOcelot = false`.

### Key Architecture

#### API Communication (`req.ts`)

Central hub for all backend API calls:
- Base URL precedence: `localStorage.userNode` (the user's pinned node), then `PUBLIC_API_URL`, then `http://localhost:4000/`. The `redrict` window event re-reads `userNode`.
- The shared `GET`/`POST`/`DELETE` request templates send `token` and `username` headers from `localStorage` (`token`, `accountEmail`).
- One hand-written function per endpoint, building URLs like `apiurl + "server/" + id + "/..."` — no `/api` prefix.

Pattern:
```javascript
export function getServers(em: string) {
  let url = apiurl + "info/servers?accountId=" + localStorage.getItem("accountId");
  return fetch(url, GET).then(res => res.text()).then(...)
}
```

#### Authentication Flow

1. User logs in via email, Discord or Google OAuth (`/accounts/email/signin/`, `/accounts/discord/`, `/accounts/google/`)
2. Backend returns `token` and `accountId`
3. Both are stored in localStorage, along with `accountEmail` (the account file stem) and `userNode` (the node the account lives on)
4. All subsequent requests send the `token` and `username` headers
5. Stores hydrated from localStorage on app load

#### Component Pattern

```svelte
<script lang="ts">
  import { onMount } from "svelte";

  let data = "";

  onMount(async () => {
    // Fetch data from backend
  });
</script>

<component-html>
  {#if condition}
    <!-- Svelte template -->
  {/if}
</component-html>

<style lang="scss">
  /* component styles */
</style>
```

#### Routing

Uses SvelteKit's file-based routing with group folders:
- `(login)` - Protected routes requiring authentication
- `(nologin)` - Public routes for non-authenticated users
- `(redirects)` - Utility redirect pages

#### Styling

- **TailwindCSS**: Utility-first CSS framework
- **DaisyUI**: Component library built on Tailwind
- **SCSS**: Custom component styles in `src/lib/styles/components.scss`
- **Dark/Light Mode**: Handled by `theme-change` library

### Common Tasks

#### Adding a New API Endpoint

1. Add function to `req.ts` following existing pattern
2. Use `apiurl` for the base URL (`getServerNode(id)` is legacy; per-server routing is disabled)
3. Use the shared `GET`/`POST`/`DELETE` templates so the `token`/`username` headers are included
4. Return parsed JSON response
5. Before renaming a Quartz response field, grep `observer/src` for it

#### Creating a New Page

1. Create route file in `src/routes/` (SvelteKit routing)
2. Create page-specific components in `src/lib/components/pages/`
3. Import API functions from `req.ts`
4. Call in `onMount` hook
5. Use TailwindCSS + DaisyUI classes for styling

#### Debugging API Issues

1. Verify `PUBLIC_API_URL` is set correctly
2. Check token in localStorage via browser console
3. Monitor Network tab for request/response details
4. Check `req.ts` for correct endpoint path construction

### Important Implementation Notes

1. **Browser Guard**: Most functions check `if(browser)` to avoid SSR issues
2. **Error Handling**: API responses parsed as text first, checked for error codes
3. **Request Templates**: GET, POST, DELETE objects contain headers for consistency
4. **Event Dispatching**: Uses `window.dispatchEvent()` for cross-component communication
5. **Localization**: Translation strings exist but i18n may not be fully implemented
6. **Icons**: `lucide-svelte` for all UI icons
7. **String contracts with Quartz**: `Terminal.svelte` matches the manual-mods console line verbatim, the dashboard and `/expired/{id}` key on `routes/info.js` error codes 100–106, and file-manager paths use `*` separators (`fileMoves.ts`)
8. Ignore `vite.config.js.timestamp-*.mjs` files — they are leftover build artifacts

---

## Communication Between Projects

### Frontend → Backend

Observer communicates with Quartz via HTTP/REST API:

```
Observer (http://localhost:5173)
    ↓
Quartz (http://localhost:4000/..., or the user's pinned node)
    ↓
Returns JSON responses
```

**Key API Endpoints** (from Observer's `req.ts`):
- `/accounts/email/signin/`, `/accounts/discord/`, `/accounts/google/` - Authentication
- `/info/servers` - List user's servers (with error cards 100–106)
- `/server/reserve`, `/server/claim/:id`, `/server/new/:id` - Server creation
- `/server/:id/...` - Server control, files, settings, terminal, access
- `/checkout/...` - Payment processing

### Real-time Updates

There are no WebSockets. Observer polls Quartz over HTTP:
- `GET /server/:id/terminal` for console output (and the player list, which Quartz parses from the console)
- `POST /server/:id/terminal?cmd=` to send a console command
- Per-feature progress endpoints for modpack downloads, backups and restores

---

## Deployment

### Docker

Both projects include Dockerfiles. Production Quartz nodes don't use the Quartz image: each Minecraft server is itself a Docker container started by Quartz, so Quartz runs on the host (below).

**Quartz** (image `WORKDIR` is `/usr/src/observer`, despite the name):
```bash
docker build -t quartz .
docker run -p 4000:4000 -v ./servers:/usr/src/observer/servers quartz
```

**Observer**:
```bash
docker pull arthmc/observer:latest
docker run -p 3000:3000 -e PUBLIC_API_URL=http://quartz:4000/ arthmc/observer:latest
```

### Non-Docker

Both can run standalone with Node.js:

**Quartz**: `quartz.sh` (repo root, run as root) prepares a host. `quartz/start.sh` is the production launcher: it runs `scripts/autorestart.sh` (`node run` in a loop) inside a `screen` session and keeps an hourly `chown` of `servers/` so the container UID and SFTP can write. Requires Linux, Docker, and `curl`/`zip`/`unzip` on PATH.
```bash
cd quartz
npm i
node run
```

Deployed nodes are updated with the `node.refreshCode` agent action (via Vega approval), which pulls the configured upstream and hot-reloads without stopping customer servers.

**Observer**:
```bash
npm i
npm run build
node build
```

---

## Development Workflow

### Making Changes

1. **Backend Changes**:
   - Modify files in `quartz/` and restart `node run` (there is no auto-reload; on a running node, the `refreshCode` stdin command hot-reloads)
   - Test endpoints with curl, sending the `username` and `token` headers
   - Run `node --check` on changed files and the relevant `quartz/tests/*.node.cjs` suites
   - Check `config.txt` for required settings

2. **Frontend Changes**:
   - Modify files in `observer/` (hot reload in dev mode)
   - Verify `PUBLIC_API_URL` points to running Quartz instance
   - Run type checking: `npm run check`

### Testing the Integration

1. Start Quartz backend: `cd quartz && node run`
2. Start Observer frontend: `cd observer && npm run dev`
3. Navigate to http://localhost:5173
4. Create account and test server creation

---

## Important Notes

- **Modes**: `solo` (single user, no auth), `user` (accounts, no payments) and `provider` (accounts + Stripe)
- **Configuration**: Settings are read at require time, so changes need a restart or `refreshCode`
- **Storage**: All modes store everything as JSON files; there is no database
- **Security**: Use Docker mode for security if port-forwarding (it is also required for SFTP)
- **Dependencies**: Requires Docker plus `zip`, `unzip` and `curl` on the host

---

## Useful Resources

- Branches: `main` is the only long-lived branch; feature work goes on `claude/*` branches and merges by PR
- `mycelium.md`: lessons from agent-driven customer support investigations
- Contributing: See README files in each project for contribution guidelines

### Mycelium version changes through Vega

`server.changeVersion` is an approval-only action in `scripts/agentActions.js`, discovered by Vega's existing `list_hosting_actions` and queued through `propose_hosting_action`; it is intentionally absent from direct low-risk MCP tools. Supply `serverId`, target Minecraft `version`, and the inspected `expectedSoftware` and `expectedVersion`; execution rechecks the stopped state, original config, local JAR availability, and known world-format downgrade risks. The action uses the same Java selection as the panel version route and archives the old configuration and runtime files under `version-changes/`, leaving worlds and mods untouched and the server stopped. It does not perform the Paper world migration: complete that separately before requesting `server.verifyBoot`, and never treat a successful config change as a successful boot or ticket resolution.

Focused regression check: `node --test quartz/tests/serverVersionAction.node.cjs` from the repository root.

### Staff server clones

`clone_server` (the `server.clone` agent action, `scripts/staffClone.js` + `staffCloneAction.js`) copies one customer server's on-disk data into a reserved **staff slot** so staff can inspect and experiment on it without touching the customer's server — the ticket #600 case, where the only way to reproduce a customer's world and mod set was to edit the live server. It is a direct, no-approval MCP tool by the panel owner's decision; that is only acceptable because of what it can and cannot do, so keep these properties if you change it.

**MCP interface** (node connector, no Vega proposal; the verb is also listed `lowRisk: true` in `GET /agent/actions`):

```jsonc
// clone_server        { "serverId": "1005", "label": "ticket #600 voice chat" }   // label optional, 60 chars, letters/numbers/space/_ . : # @ / -
{ "verb": "server.clone", "ran": true, "done": true, "cloneId": "51000", "jobId": "clone_51000_…", "sourceId": "1005",
  "sourceState": "true", "liveSource": true, "detail": "Cloning server 1005 into staff slot 51000. Poll get_clone_progress …" }
// get_clone_progress  { "id": "51000" }        -> status running|done|failed|interrupted, phase, progress, result
// list_server_clones  {}                        -> slots[], range, limits, free, running, problems
```

The job is asynchronous: the call answers with `cloneId`/`jobId` immediately, and `get_clone_progress` reports the outcome. A finished clone is an ordinary server for every other read tool (`get_server_config`, `list_server_directory`, `read_server_text_file`, `scan_server_log`, …) and for `start_server`/`server.verifyBoot`, using `cloneId` as the server id. Nothing starts it automatically.

**Slots.** Ids `staffCloneServerId` (default **51000**) … `+ staffCloneSlots - 1` (default **16**, max 32 — beyond that a slot's `+33` voice UDP port would equal another slot's game port). The range is refused (`list_server_clones.problems`, clone calls refuse) if it overlaps the customer range `[idOffset, idOffset + maxServers + 99)`, the modpack checker's slots or their derived ports, or exceeds the ports `10000 + id + 66` can express. An id is only handed out when `servers/{id}` does not exist, no account lists it (live or `:freed`), `trashbin/` has no `{id}-…` entry, and no job holds it. Allocation (find → `mkdir clone-staging/{id}` → mark claimed) is synchronous, so concurrent requests can't take the same id; at most **2 jobs** run at once and the same source can't be cloned twice at once. A clone is never overwritten and never replaces anything.

**What is copied.** Everything under `servers/{source}/` except: `logs/`, `temp/`, `.fileVersions/`, `voice-config-changes/`, `version-changes/`, the launcher `server.jar` (rebuilt from `assets/jars` on start), `server.json` (rebuilt), `session.lock` and `hs_err_pid*.log`. Worlds, `mods/`/`plugins/`, configs, `libraries/`/`.fabric/`/`versions/` (the exact loader build), datapacks, `whitelist.json`/`ops.json` and the rest are copied byte for byte with mtimes and modes. **Never copied or followed:** symbolic links, sockets/FIFOs/devices (all listed under `result.skipped` with a reason); hard links become independent files. **Traversal is descriptor-anchored** (Linux `/proc/self/fd`, which the panel already requires; without it a clone is refused): the source folder is opened once with `O_NOFOLLOW|O_DIRECTORY`, and every directory and file below it is opened relative to its parent's *descriptor* with `O_NOFOLLOW`, never from a path string, so a component swapped for a symlink after it was listed cannot redirect a later open. A directory swapped mid-copy is therefore read as the original folder (or its files report as vanished), never the link target, and the result reports `changedDuringCopy` `<dir>/ (folder was replaced or removed while copying)` so it is not called quiet. Traversal is bounded by entry count (500,000), depth (64; one open descriptor per level) and bytes.

**Limits** (decimal GB, the unit `run()` uses): the source may hold at most `staffCloneMaxGB` (default **16**). The clone's `server.json` records `storageLimitGB = staffCloneMaxGB + 1`, and `mc.js` `serverStorageLimitGB()` honours it **only for `staffClone` servers**, so a clone the feature accepts is not called oversized by `run()` after its first boot adds files (customer tiers 16/24/32 GB are unchanged; a customer `server.json` cannot raise its own limit). **Disk is reserved, not just checked:** after the scan a job reserves `min(limit, scan + max(64 MiB, 5%))` plus a 5 GB free-disk margin; the check and reservation are one synchronous step and each job's still-to-write bytes are deducted from the free space the next job sees, so concurrent jobs can't share the margin. The reservation is held until the job leaves the active set (done, failed, interrupted). The stream itself is counted: if a source file grows after the scan and the copy passes its reservation (hard-capped at the clone limit) the job fails `source_grew`, removes only its staging folder and releases the reservation.

**Identity.** The clone's `server.json` is built from an allow-list, never copied: `software`, `version`, `javaVersion`, `addons`, `specialPlugins`, `specialDatapacks`, and custom `startupFlags` only if they are safe and their `-Xmx` fits the clone. RAM is the source's tier (derived from its product id, which is *not* copied) capped at 8 GB; 2 CPU cores. No `accountId`, `allowedAccounts` (empty), `productID`, `subdomain`, `autoUpdate`, expiry flags. It carries `adminServer: true` + `staffClone: true` and a `clone` block (`sourceId`, `sourceName`, `label`, `createdAt`, `createdBy`, `jobId`, `consistency`, source state at start/end, notes). `accountId` is absent. A human can claim a clone through the credential-free Observer link below; `allowedAccounts` contains only explicitly claimed admin account ids, and `utils.hasAccess` checks current `adminAccess` on every request. No account's persisted `servers` array includes the clone, so billing/free-slot allocation and FTP never treat it as a customer slot. `/info/servers` projects claimed clones into the current admin's ordinary visible list.

**Isolation from customer machinery.** `adminServer` already keeps it out of subscription sweeps, free-slot accounting, `/info/capacity` and the legacy dashboard (same as the checker's slots). `scripts/staffCloneSlots.js` holds the shared predicates and the narrow hooks that were needed:
- `isIsolatedSlot(server)` (`modpackCheck` or `staffClone`): skipped by `getServerStates()` (the watchdog), the boot-time auto-start loop and the persisted `data.serverStates`/`serverStateDetails` rewrite that `run.js` does after a refresh, and by `backups.js`'s cycle. This is about the *desired-state records*: a clone that staff started by hand is **still snapshotted and reattached by a supervised refresh** (`mc.snapshotForRefresh` is unchanged and includes every online server), it just never becomes an auto-start candidate on a cold boot. A clone therefore never gets a `shouldBeRunning` record and is never restarted — **independent of the sticky-`shouldBeRunning` watchdog defect** (a stopped server is restarted ~6 minutes later; boot crashes retry forever), which this feature neither fixes nor depends on. As a second layer, creating a clone deletes any `serverStates`/`serverStateDetails` entry for the reused id.
- `keepsOwnPorts(server)` (`adminServer && !staffClone`): `run()` leaves an admin server's ports alone, but a clone must have `server-port`, Geyser, voice chat (`+33`) and the Velocity bind restamped from its **own** id on every start, or it would advertise its source's. mc.js uses it at all five former `adminServer` sites. Copied files are otherwise left byte-identical until the first start.

**Live sources are not snapshots.** The source is only read: no stop, `save-all`/`save-off`, restart or edit, ever. A copy of a running server is read while region files are being written, so the world can be half-saved. The job records the source state at the start and end and compares each file's size and mtime before and after copying it; `result.consistency` is `source-stopped-no-change-observed` only if the source was stopped at both points and nothing changed, otherwise `live-copy-not-a-consistent-snapshot`, with `changedDuringCopy`/`vanishedDuringCopy`. Even the first value is the source's on-disk state, not a backup. Prefer cloning a stopped server when the question is about its world.

**Lifecycle.** The copy goes into `clone-staging/{id}/` (outside `servers/`, which a dozen code paths scan) and is moved into `servers/{id}` with one `rename` only when complete, so a clone is complete or absent. On failure only that staging folder is removed (and only if it carries the job marker `.clone-job`); a restart mid-copy shows as `interrupted` and its staging folder is cleared the same way. Job history persists in `logs/staffClones.json` (last 50). `node.refreshCode` and the `refreshCode` console command refuse while a clone is copying. Running clones are reattached by refresh like any container (tested); a cold boot never starts them.

**Deleting.** There is deliberately no delete tool: clones are never removed automatically or through MCP/`/agent`, so when all slots are in use `clone_server` says so. The operator console has `staffClones` (list) and `removeStaffClone` (prompts for an id; stopped staff clones only, refuses anything else, clears watchdog records).

**Capacity.** `/node` and `/agent/node/capacity` report `numServers` without staff clones (`staffCloneSlots.countCapacityServers`); the modpack checker's slots and empty reserved folders are still counted exactly as before.

**Known limits.** Clones use the ordinary Observer server UI through an admin claim link (below); no FTP; a clone isn't covered by customer backups; copy IO is unthrottled and competes with customer disk; clone files are owned by the user Quartz runs as, like any panel-created file, while `run()` starts the container as `1000:1000`; on a node where Quartz is not uid 1000 a clone's first boot depends on `start.sh`'s hourly `chown` of `servers/` (not verified on a real node); the traversal needs Linux `/proc`; a source above the limit (default 16 GB decimal) can't be cloned; `server.setVoiceChatPort` refuses it (admin server) but `run()` already corrects its voice port; the Vega side only needs to learn about the new low-risk verb through `GET /agent/actions` if it wants to list it — the node MCP route works without it.

**Human access.** Agents call the read-only direct MCP tool `get_clone_access_link { "id": "51000" }` (REST `GET /agent/server/:id/clone/link`). It returns `{cloneId,userNode,url,requiresAdminLogin:true}`. The URL uses `config.observerUrl` (the existing default is `https://servers.arthmc.xyz`) and `utils.panelNodeHost(nodeName,address)`, and targets the actual Observer `/clone-access?cloneId=...&userNode=...` route. It contains no session token, account identity or bearer grant. Configure `observerUrl` when using another Observer origin.

The human opens that link using their own Observer session. Before sending any credentials, Observer checks the target against its registered node list (`/api/nodeInfo/list`), configured API URL or the current session node. It never forwards another node's session token. When signed out or on another node it offers an explicit sign-in on the selected registered node; a pending navigation resumes after the existing login/OAuth flow returns to `/`. It sends authenticated `POST /server/:id/clone/claim` with the ordinary `username`/`token` headers. Quartz verifies a real account, its current token and **`adminAccess === true`**, and verifies the target is an existing `staffClone && adminServer`. The idempotent grant adds only that admin's account id to clone `allowedAccounts`, never source metadata, customer ownership, account slot arrays or billing. Observer initializes the normal server-card selection and navigates to `/server/{10000+cloneId}` (clone 51000 becomes `/server/61000`). The clone is then an ordinary server: the normal sidebar, Files (including ZIP extraction and downloads), Terminal, settings and Start/Stop/Kill/Delete controls all work, because access is the existing `allowedAccounts` list checked by `utils.hasAccess`.

The only clone-specific access rule is in `utils.hasAccess`: a `staffClone` server refuses any account that is not currently `adminAccess`, so demotion, a stale grant, or `/allowAccount` to a non-admin gives no access, and `/info/servers` hides it. File download keys behave as for any server. Claiming a customer id is refused. Nothing else on the file, extract, stop or delete routes treats clones differently; FTP, customer backups, scheduler, subdomains and auto-update simply have no clone-specific handling (clones have no plan, so they do not apply). Deleting through the normal panel flow removes the folder like any server.

Both **Quartz and Observer need this change deployed** before a generated link has a usable claim page. No Vega change is required. Regression check: `node --test quartz/tests/staffCloneAccess.node.cjs` exercises real MCP dispatch, admin claim/list, ordinary Files/Terminal/settings/lifecycle, demotion, ZIP extraction and non-admin sharing, source preservation and Observer URL/session selection helpers.

Focused regression check: `node --test quartz/tests/staffClone.node.cjs` from the repository root (copy fidelity and source preservation, isolation, allocation/concurrency, failure cleanup, watchdog/backup/port hooks, and the real `routes/agent.js` + `routes/mcp.js` + MCP SDK dispatch over HTTP).

### Simple Voice Chat configuration and repairs

`scripts/voiceChat.js` shares the game's `10000 + server id` port base and voice offset `+33` with the Docker launch command. Before launch, `mc.js` corrects only the `port` key in the active Simple Voice Chat installation: `plugins/voicechat/voicechat-server.properties` for Bukkit plugins, or `config/voicechat/voicechat-server.properties` for Fabric/Forge/NeoForge/Quilt mods. Quilt uses its nested `servers/{id}/server` root. Detection accepts upstream and panel-installed JAR names, excluding `.jar.disabled`. Admin servers retain their custom port policy. Other properties, comments and line endings survive; linked paths and hard-linked config files are refused.

For a first installation, the config may not exist until the mod has already read its default port. A bounded watcher waits for the generated file to settle, corrects it and prints a restart instruction in that server's console. It does not restart the server. Existing config is corrected before the next JVM launch.

`server.stop` now waits up to 90 seconds for the panel to report `"false"`, with `stopped:false`/`done:false` on timeout. Its `mc.stop(id, { gracefulOnly: true })` disables the modded launcher's force-kill fallback for that request. A timeout leaves the server stopping. Existing panel stops and restarts retain their prior policy.

`server.setVoiceChatPort` requires a strictly stopped server and the inspected `expectedCurrentPort` (`"none"` when the key is missing). It rechecks that value before execution, derives the target port itself, archives original bytes and change metadata under `voice-config-changes/`, changes only `port`, and leaves the server stopped. The caller supplies neither a file path nor a target port. It refuses admin servers, absent installations/configs, invalid derived ports and linked paths.

Both repair actions remain approval-only in `/agent/actions`; neither is exposed as a direct low-risk MCP tool. **Deployment alone does not unblock Ops when Vega's approval/proposal tools are unavailable.** That approval integration is owned outside this repository and must be enabled/repaired separately, or an authorized human must perform the repair in the panel. Do not bypass it by marking these actions low-risk. This change adds no Docker inspection, UDP probes or player connectivity tests.

Focused regression check: `node --test quartz/tests/voiceChat.node.cjs` from the repository root.

### Direct stale-start kill

`server.killStaleStarting` / MCP `kill_stale_starting_server` uses the ordinary panel kill only when state is `starting` and the newest readable server log is over 24 hours old. Missing or unreadable evidence refuses; Quilt logs are read from its server subdirectory. Checks run again immediately before kill. A quiet live server can have an old log and may be interrupted. Starting still uses the existing kill and reports only that it was requested. For `stopping`, it requires the same stale logs plus Docker mode, no tracked launch/download or pending stop callback, no running container mounted on the slot or publishing the game port, and no socket in the Quartz network namespace on that port. It repeats the checks before and after clearing the panel state without killing a process; unavailable or ambiguous evidence refuses. The MCP name remains `kill_stale_starting_server` for compatibility.

#### Read-only server creation survey

`survey_server_creation` is exposed through the authenticated `/agent/server/:id/creationSurvey` GET and MCP catalog. Supply the numeric slot ID and the exact account file stem for the login being examined; optional `name`, `software`, and `version` describe the creation request. The response separates slot existence, `/info/servers` visibility/billing, direct server-route authorization, and the `/server/new/:id` decision. The route and survey share staged `serverCreationDecision.js` decisions so capacity writes and Stripe callbacks keep their existing order. Unknown inputs or unavailable evidence produce uncertainty. No customer files are created or repaired. This is a snapshot, not a reservation; a concurrent change can invalidate it. The survey intentionally mirrors the creation route's current first-Stripe-customer, substring slot ownership and capacity-count behavior, which can differ from the linked-account treatment in the server list.

The reusable `scripts/ownershipRecordSearch.js` metadata-only search is not invoked by `survey_server_creation`. It checks account records, live and archived `server.json` ownership fields, subscription owner metadata and `servers.tsv`, then `accounts.tsv` as a last resort. `exactAccountRecord` distinguishes an exact account-ID record from absence or incomplete evidence; `scope` identifies unavailable or bounded locations. Decoded `acc_` usernames can be only seven characters long, so prefix candidates are not identity proof. The search is bounded and does not traverse server worlds or return credentials. The TSV fallback searches whole lines for ID and case-insensitive username substrings regardless of headers. Its raw-search completeness and row-interpretation completeness are reported separately: unknown columns do not invalidate a completed raw search. Username and slot values are unverified candidates extracted only from named columns or the known headerless writer layout.


Quartz configuration snapshots are stored under `assets/config-backups/` with owner-only permissions (up to 50 distinct snapshots per process history). Startup and setup save the existing configuration before rewriting it; the running worker samples changes every 30 seconds. Snapshots contain secrets and must not be logged, served or committed. Changes between samples or before this feature was installed may not be recoverable. `get_node_instance_status` reports node-name presence and bounded visible-process grouping; incomplete visibility and ambiguous refresh handoffs are unknown, and other PID namespaces or checkouts are outside its scope.

`get_node_player_counts` / `GET /agent/node/player-counts` samples Java status counts on node-local derived ports, five at a time, for up to 100 numeric server directories per page (`offset`, `nextOffset`). It returns only ids, states and counts, never player names or status text. Stopped and unknown slots have null counts; `totalPlayers` is null unless the entire node fits in the page and every slot is online with a valid advertised count or stopped. Enumeration stops at 2,000 slots and marks truncation. Counts are server-reported snapshots, may be inaccurate or change during the survey, and nonstandard ports may be unknown.
