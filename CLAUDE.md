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
panel/
├── quartz/          # Backend API server (Node.js/Express)
└── observer/        # Frontend web interface (SvelteKit)
```

---

## Quartz Backend

### Overview

Quartz is the backend API server that handles:
- Server management and control
- User authentication (email + Discord OAuth)
- Stripe payment processing
- Real-time communication via WebSockets
- Multi-node routing (Ocelot) for distributed deployments
- File management, mods/plugins, and terminal access

### Tech Stack

- **Runtime**: Node.js
- **Framework**: Express.js
- **Database**: MySQL (XDevAPI)
- **Real-time**: Socket.io
- **Payments**: Stripe
- **Deployment**: Docker + FTP support

### Development Commands

```bash
# Install dependencies
npm i

# Start development server with auto-reload
npm run server   # Uses nodemon (runs index.js)

# Start production server
node run
```

### Project Structure

```
quartz/
├── run.js              # Main application entry point (31KB)
├── setup.js            # Initial setup wizard
├── routes/
│   ├── accounts.js     # Authentication and account management
│   ├── info.js         # Server information and details
│   ├── node.js         # Node/Ocelot routing endpoints
│   ├── dashboard.js    # Dashboard statistics
│   ├── checkout.js     # Stripe payment processing
│   ├── curseforge.js   # CurseForge integration
│   ├── referrals.js    # Referral system
│   ├── translate.js    # Translation API
│   ├── admin.js        # Admin dashboard/lookup endpoints
│   ├── agent.js        # Localhost-only endpoints for AI agents (e.g. Claude Code)
│   └── server/
│       ├── index.js    # Server CRUD, mounted at /server
│       └── restore.js  # Expired-server restore flow, mounted at /server/restore
├── scripts/
│   ├── mc.js           # Minecraft server control (start, stop, install)
│   ├── files.js        # File system operations
│   ├── ftp.js          # FTP server setup
│   ├── backups.js      # Server backup management
│   ├── stats.js        # Server statistics collection
│   ├── scraper.js      # Mod/plugin scraping (CurseForge, Modrinth)
│   ├── security.js     # Security utilities
│   ├── utils.js        # General utilities
│   ├── accountLinking.js # Cross-login-method account lookup/linking helpers
│   ├── modpackChecker.js # Automated boot-check of popular modpacks
│   ├── logPrefix.js    # Derives the [script] tag on every console line
│   └── migrations.js   # Database migrations
├── config.txt          # Configuration file (API keys, settings)
└── servers/            # Running server instances
```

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

#### Payments (Provider Mode)
- Stripe integration for server subscriptions
- Pricing tiers (Basic, Modded)
- Subscription management
- Billing portal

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
- Distribute servers across multiple backend instances
- Node registry and routing
- Load balancing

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
    - `GET /agent/account/resetState?email=|accountId=|account=` — "Account > Get Reset State". `accounts/{type}:{identifier}.json` + Stripe API (`getCustomerCreationDate`).
    - `GET /agent/account/servers?email=|accountId=|account=` — "Account > Get Owned Servers". `accounts/{type}:{identifier}.json` joined against `servers/{id}/server.json`, falling back to `trashbin/{id}-{owner}/server.json` when the live folder is gone (see Trashbin fallback above) — `missing: true` alone no longer means the data is gone, check `trashed`/`archivedAt`.
    - Account lookups (all four above + Stripe subscriptions) resolve a caller-supplied identifier in this order: the account **file stem** `{provider}:{identifier}` (e.g. `discord:6iq_`) passed as `account=` — or as `accountId=` when it has the `x:y` shape — then a raw `data.accountId` UUID, then an exact `data.email`. The stem path exists because external callers (the Resolve support app, the "god" tool) hold an id that decodes to `{node}*{provider}:{username}`, never the internal UUID. **Caveat:** for `email`/`google` accounts the decoded `username` is a lossy prefix of the real identifier (`wrennuin@gmail.com` → `…email:wrennui`), so the stem won't match — those callers must pass the full `acc_…` string (it often equals `data.accountId` verbatim) or the billing `email=`. A missed lookup returns `404 { error, reason: "account_not_found" }` — distinct from an unrouted path so a caller can tell "wrong identifier" from "endpoint missing".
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
  - Infrastructure
    - `GET /agent/node/capacity` — "Node > Get Capacity". `assets/data.json` + live `servers/` count.
    - "Node > Get Health Status" is **not implemented** — no heartbeat/health data exists anywhere yet to read.
  - FTP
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
- Current verbs: `server.restart`, `server.start`, `server.stop`, `server.pinGeyser` / `server.unpinGeyser` (see Per-server Geyser/Floodgate pins), `server.clearLoaderArtifacts` (deletes the `libraries/`, `.fabric/`, `versions/` caches that make a half-finished software switch report a bogus install failure), `server.remountFtp` (the "my files are empty over FTP" stale-mount case), `account.resetPasswordAttempts`, `account.grantFreeServer` (adds one to `freeServers` - only that JSON field changes, no server is created/restored).
- **Nothing that destroys customer data is here, and nothing that does should be added.** Deleting a server, deleting a backup, or anything unrecoverable on one HTTP call stays in the panel behind a human looking at the screen.
- `GET /agent/actions` lists the verbs. `POST /agent/actions/:verb/preflight` reports what the verb would do to that exact target right now — current state, the effect in plain language, and whether it refuses outright — and changes nothing; a refusal is a 200 with `ok: false`, since the caller asked a question and got an answer. `POST /agent/actions/:verb/run` preflights again itself and refuses on the same terms with a 409, so a target that moved between approval and execution stops rather than being acted on from a stale picture.
- Writes are logged for **every** caller including loopback (`[agent] ACTION <verb> by <who> args=…`), unlike the read audit line which skips local traffic.
- **Deliberately not MCP tools — except low-risk verbs.** An MCP client is a model deciding for itself what to call, and a write belongs behind a person. vega's MCP server can only record a proposal; a human approving it in vega's fix queue is what reaches `/run`.
- **Low-risk verbs** (`lowRisk: true` + `mcpName` on the verb in `scripts/agentActions.js`) are the one carve-out: `routes/mcp.js` exposes them as MCP tools an agent calls directly, no vega approval. Both paths go through `agentActions.runAction()`, so the preflight, 409-style refusal and `ACTION` audit line (tagged `via mcp`) are identical. Currently only `server.start` → `start_server`, which refuses unless the server is stopped (`mc.getState()` is `"false"`). Only mark a verb low-risk if its worst case is trivially undone, disconnects no one and touches no customer data — `server.stop`/`server.restart` don't qualify.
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

The `config.txt` file contains:
```
MYSQL_HOST=
MYSQL_PORT=
MYSQL_USERNAME=
MYSQL_PASSWORD=
MYSQL_DATABASE=
DISCORD_OAUTH_ID=
DISCORD_OAUTH_SECRET=
STRIPE_API_KEY=
STRIPE_WEBHOOK_SECRET=
SERVER_PORT=5000
PROVIDER_MODE=false
DOCKER_MODE=true
```

### API Patterns

Most endpoints require authentication via:
- `Authorization: Bearer [token]` header, or
- `X-User-Token` and `X-User-Email` headers

Example route structure:
```javascript
// routes/accounts.js
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  // Validate credentials
  // Generate token
  // Return token and accountId
});
```

### Common Tasks

#### Adding a New API Endpoint

1. Create function in appropriate route file (`routes/`)
2. Use Express request/response pattern
3. Include authentication check if needed
4. Return JSON response
5. Document in wiki

#### Working with Servers

1. Server instances stored in `servers/` directory
2. Use `scripts/mc.js` for Minecraft server control
3. Use `scripts/files.js` for file operations
4. WebSocket events for real-time updates via Socket.io

#### Database Operations

1. Use MySQL XDevAPI from `@mysql/xdevapi` package
2. Connection typically established in `run.js`
3. Queries should be parameterized for security

---

## Observer Frontend

### Overview

Observer is the user-facing web interface built with SvelteKit. It:
- Provides dashboard for server management
- Handles real-time server monitoring
- Manages authentication and account settings
- Integrates with Stripe for payments
- Allows mod/plugin browsing and installation

### Tech Stack

- **Framework**: SvelteKit with Svelte 3
- **Styling**: TailwindCSS + DaisyUI + SCSS
- **Icons**: Lucide Icons (svelte-lucide)
- **Build**: Vite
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
npm check

# Type-check in watch mode
npm check:watch
```

### Project Structure

```
observer/
├── src/
│   ├── routes/               # SvelteKit file-based routing
│   │   ├── (login)/          # Protected routes (require auth)
│   │   ├── (nologin)/        # Public routes (auth pages)
│   │   └── (redirects)/      # Utility redirects
│   ├── lib/
│   │   ├── components/       # Reusable Svelte components
│   │   │   ├── ui/           # Generic UI components (Modal, Alert, etc.)
│   │   │   ├── buttons/      # Button variants
│   │   │   ├── pages/        # Page-specific components
│   │   │   └── layout/       # Layout wrapper components
│   │   ├── stores/           # Svelte writable stores (localStorage persisted)
│   │   │   ├── token.ts      # Auth token
│   │   │   ├── accountEmail.ts
│   │   │   └── darkMode.ts   # Theme preference
│   │   └── scripts/
│   │       ├── req.ts        # Main API client (21KB - handles all backend communication)
│   │       ├── i18n.ts       # Internationalization
│   │       ├── utils.ts      # Helper functions
│   │       └── translations.ts
│   └── app.svelte            # Root component
├── static/                    # Static assets
├── .env                       # Environment variables (local development)
└── svelte.config.js           # SvelteKit configuration
```

### Environment Configuration

Configure via `.env` file (development) or Docker environment variables:

```env
PUBLIC_API_URL=http://localhost:5000/    # Quartz backend address
PUBLIC_STRIPE_KEY=pk_...                 # Stripe public key
PUBLIC_STRIPE_PAYMENT_LINK=https://...   # Stripe customer portal
PUBLIC_USING_CURSEFORGE=false            # Enable CurseForge support
PUBLIC_USING_OCELOT=false                # Enable multi-node routing
PUBLIC_LR_URL=https://api.modrinth.com   # Labrinth instance URL
PUBLIC_CUSTOMER_PORTAL_LINK=https://...  # Stripe customer portal link
```

### Key Architecture

#### API Communication (`req.ts`)

Central hub for all backend API calls:
- Reads `PUBLIC_API_URL` environment variable
- Manages authentication headers (token, email/username)
- Handles Ocelot multi-node routing
- Provides typed functions for all endpoints

Pattern:
```javascript
export function getServers(email: string) {
  let url = apiurl + "info/servers?accountId=" + localStorage.getItem("accountId");
  return fetch(url, GET).then(res => res.text()).then(...)
}
```

#### Authentication Flow

1. User logs in via email or Discord OAuth
2. Backend returns `token` and `accountId`
3. Both stored in localStorage
4. All subsequent requests include token/email in headers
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
- **SCSS**: Custom component styles in `components.scss`
- **Dark/Light Mode**: Handled by `theme-change` library

### Common Tasks

#### Adding a New API Endpoint

1. Add function to `req.ts` following existing pattern
2. Use `apiurl` or `getServerNode(id)` for base URL
3. Include token/email in headers
4. Return parsed JSON response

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
6. **Icons**: Lucide Icons (svelte-lucide) for all UI icons

---

## Communication Between Projects

### Frontend → Backend

Observer communicates with Quartz via HTTP/REST API:

```
Observer (http://localhost:5173)
    ↓
Quartz API (http://localhost:5000/api/...)
    ↓
Returns JSON responses
```

**Key API Endpoints** (from Observer's `req.ts`):
- `/api/auth/login` - Authentication
- `/api/info/servers` - List user's servers
- `/api/server/start`, `/api/server/stop` - Server control
- `/api/mods/search` - Mod search (Modrinth/CurseForge)
- `/api/checkout` - Payment processing

### Real-time Updates

Uses WebSockets (Socket.io) for real-time communication:
- Server status changes
- Player online/offline events
- Terminal output streaming
- Console command responses

---

## Deployment

### Docker

Both projects include Dockerfiles for containerized deployment:

**Quartz**:
```bash
docker build -t quartz .
docker run -p 5000:5000 -v ./servers:/app/servers quartz
```

**Observer**:
```bash
docker pull arthmc/observer:latest
docker run -p 3000:3000 -e PUBLIC_API_URL=http://quartz:5000/ arthmc/observer:latest
```

### Non-Docker

Both can run standalone with Node.js:

**Quartz**:
```bash
npm i
node run
```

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
   - Modify files in `quartz/` (restart server automatically with nodemon)
   - Test endpoints with tools like Postman or curl
   - Check `config.txt` for required settings

2. **Frontend Changes**:
   - Modify files in `observer/` (hot reload in dev mode)
   - Verify `PUBLIC_API_URL` points to running Quartz instance
   - Run type checking: `npm check`

### Testing the Integration

1. Start Quartz backend: `cd quartz && npm run server`
2. Start Observer frontend: `cd observer && npm run dev`
3. Navigate to http://localhost:5173
4. Create account and test server creation

---

## Important Notes

- **Modes**: Quartz supports "Non-provider mode" (single user) and "Provider mode" (multi-tenant with payments)
- **Configuration**: Most settings require restart of Quartz server
- **Database**: Both modes use MySQL; provider mode uses additional features
- **Security**: Use Docker for security if port-forwarding
- **Dependencies**: Requires `zip` and `curl` commands on host system

---

## Useful Resources

- Main Wiki: Check GitHub wiki for API documentation
- Next Branch: Development happens on `next` branch, not `main`
- Contributing: See README files in each project for contribution guidelines

### Mycelium version changes through Vega

`server.changeVersion` is an approval-only action in `scripts/agentActions.js`, discovered by Vega's existing `list_hosting_actions` and queued through `propose_hosting_action`; it is intentionally absent from direct low-risk MCP tools. Supply `serverId`, target Minecraft `version`, and the inspected `expectedSoftware` and `expectedVersion`; execution rechecks the stopped state, original config, local JAR availability, and known world-format downgrade risks. The action uses the same Java selection as the panel version route and archives the old configuration and runtime files under `version-changes/`, leaving worlds and mods untouched and the server stopped. It does not perform the Paper world migration: complete that separately before requesting `server.verifyBoot`, and never treat a successful config change as a successful boot or ticket resolution.

Focused regression check: `node --test quartz/tests/serverVersionAction.node.cjs` from the repository root.

### Per-server Geyser/Floodgate pins

Every Paper/Spigot start copies the node's newest Geyser and Floodgate into `plugins/`, then copies `assets/template/downloading/` over them asynchronously, so a jar replaced by hand never survives a restart. When a server's Minecraft version is ahead of stable Geyser (Paper 26.3 vs Geyser 2.11.3, ticket #602), `server.pinGeyser` (approval-only, `scripts/geyserPin.js`) records `geyserPin` in `server.json`. It downloads the requested `geyser`/`geyserpreview` and `floodgate` builds from download.geysermc.org and refuses unless each matches the supplied sha256. Verified jars are stored as `assets/geyser-pins/{kind}-spigot-{sha256}.jar`.
- On each start, `mc.js` re-verifies the pinned jars and installs them **instead of** both node-latest and template copies. If a pinned jar is missing or altered, it copies nothing and prints a console line; a pinned server never falls back to the build that was failing.
- It only installs when Geyser is already present or the server is new, the same rule as the unpinned path. `plugins/Geyser-Spigot/config.yml` still gets only its port restamped; plugin configs, Floodgate keys and player data are untouched.
- Both pin verbs require a stopped server. `server.pinGeyser` binds to `expectedSoftware`/`expectedVersion` and rechecks state after downloading. `server.unpinGeyser` removes the field so the next start returns to node-latest. Preview builds carry a preflight warning: GeyserMC marks them experimental.

Regression check: `node --test quartz/tests/geyserPin.node.cjs`.
