API Documentation can be found on the **wiki page**. If you're a developer interested in contributing, make sure you're on our `next` branch to see the code for the next update.

# Quartz (v1.0)

Quartz is a backend for Arth Panel, a lightweight self-hosted Minecraft server panel. Quartz is made with Node and Express.

## Dependencies
- Required: A Linux operating system such as Ubuntu Server.
- Required: `zip` command, used in modpacks and folder downloads.
- Required: `curl` command, used in mods, plugins, etc.
- Reccomended: Docker, needed for security if you port forward.
- Optional: `screen` command for running in the background.
- Optional: `convert` command for server icons.

- Make sure that docker commands can be run without root permissions. To do this on Ubuntu, run `sudo usermod -aG docker $USER` and restart your computer.

## How to run

1. Grab the source code with `git clone https://github.com/ArthTechnologies/quartz`
2. Install the packages with `npm i`
3. Use `node setup` for quick setup.
4. Run with `node run` or `sh start.sh` (If you have screen installed)

You can update quartz by running `git pull` command inside your quartz folder.

# Getting started

- `config.txt` is where you can configure settings and provide API keys.

### Non-provider mode
This mode does not feature accounts or payment systems. This is perfect if you are just running your own servers and aren’t letting people outside your network access the panel.

In quick setup, be sure to make sure provider mode is off. Right now, we highly recommend enabling docker mode and [getting that setup](https://docs.docker.com/engine/install/).

After you ensure docker is working, and follow the “how to run” steps, setup [Observer](https://github.com/arthmc/observer). You should be able to start up a server with observer now after setting it up and pointing it to this node.

### Provider mode
This mode features a robust account system allowing for discord and email-based accounts, and stripe payment integration. This is meant for a full-on hosting service and is used by Arth Hosting. Due to its complexity we haven't made a setup guide yet. You can play around with `config.txt` which explains some settings.


# Contributing

Make sure to run `git checkout next` to switch to the next branch, where future updates are being worked on.

### Check out our frontend, [Observer](https://github.com/arthmc/observer).

### Refreshing Quartz code without restarting game servers

After updating the files on disk, enter `refreshCode` in the Quartz admin
terminal. In Docker mode this replaces the Quartz application process, restores
Minecraft console input, logs, player state and CPU assignments, and keeps the
existing SFTP container and its authenticated sessions running. Stopped servers
stay stopped. The panel/API is briefly unavailable while the application reloads.
This command reloads installed code; it does not pull Git changes or install dependencies.

To request a pull and reload through Vega's MCP connection, use
`list_hosting_actions` for the target node, then `propose_hosting_action` with
`node`, `verb: "node.refreshCode"`, `args: {}`, and a `reasoning` explaining the
update. It queues a request for human approval in Vega. Approval runs
`git pull --ff-only` against the node's configured branch/upstream, then uses
the same container-preserving refresh handoff. The action refuses tracked local
changes, local commits ahead of upstream, unsafe containers and active work.
Git authentication must already work without an interactive prompt.

The approval response acknowledges a queued reload after the pull; it does not
prove the replacement started successfully. Check node availability afterwards
and inspect the node logs if reload is cancelled or startup fails. This action
does not install dependencies or build Observer. Nodes must first have this
action installed and be launched with the supervised `node run.js` entry point
before it appears in MCP action discovery.

Launch Quartz normally with `node run.js` or the existing start scripts. The
launcher now supervises the application so repeated refreshes retain the same
terminal. Installing this feature initially requires restarting Quartz. Older
Minecraft containers whose stdin closes on detach need one normal server restart;
`refreshCode` checks this and refuses an unsafe handoff.

Wait for server starts/stops, installations, downloads, modpack checks, backups,
and FTP rebuilds to finish before refreshing. Preflight failures leave the current
application running. A failed replacement leaves the containers untouched and
retains `assets/refresh-code.json` for recovery on the next startup. Correct the
startup error and relaunch Quartz; do not delete that checkpoint while its
containers are running, since ordinary startup cleans up stale containers.
The checkpoint contains FTP credentials, is written with owner-only permissions,
and is removed when the replacement reaches HTTP readiness.

Validation (from the `quartz` directory):

```sh
node --test tests/refreshCode.node.cjs tests/nodeRefreshAction.node.cjs tests/serverVersionAction.node.cjs
QUARTZ_DOCKER_TEST=1 node --test tests/refreshCode.docker.node.cjs
```

The optional Docker test uses disposable `eclipse-temurin:21` and `atmoz/sftp`
containers. It verifies unchanged workload identity, restored console commands,
and file transfers over the same SFTP session across three application workers;
it does not launch a full Minecraft server. It requires Docker, `ssh-keygen`, and
`sftp`, and removes its test containers afterward.

### MCP connector headers

`/mcp` accepts `x-client-id` (the admin account file stem, same value as
`username`) and `x-api-key` (that account's token, same value as `token`) so
connectors that only allow allowlisted header names, such as Claude Duet, can
authenticate. They are mapped onto `username`/`token` inside `routes/mcp.js`
only; `username`/`token` still work on `/mcp`, and `/agent` and every other
route read only `username`/`token`.

### Read-only backup tools

The node's `/mcp` and `/agent/catalog` expose `get_server_backups`,
`list_backup_contents`, and `get_backup_progress`. Corresponding REST reads:

- `GET /agent/server/:id/backups?limit=50&offset=0`
- `GET /agent/server/:id/backups/:timestamp/contents?limit=100&offset=0`
- `GET /agent/server/:id/backups/progress`

These inherit existing agent admin authentication and non-local request auditing;
this change does not introduce customer-scoped credentials. They never return
file-access keys, download links, or file payloads, and cannot trigger backups,
restore, delete, or extract. Importing diagnostics does not start the scheduler.
Only regular timestamp-named ZIPs under a real `backups/:id` directory are listed;
symlinked directories are refused and symlinked archives are omitted from inventory
and refused by content inspection. Contents are paginated
ZIP-directory metadata, not an integrity/CRC test.

Backups contain only `world`, not the whole server. Slot ids can be reused and
backup archives record no customer identity, so confirm ownership separately
before attributing old backups to a customer. Inventory labels untracked files
`unverified`; ZIP presence or a readable directory does not establish restorability.
Retention depends on free space, with no fixed expiry recorded. Progress is
in-memory, clears shortly after success, and resets on restart; historical job
logs are not available through these tools. Deploy the reviewed code to each
relevant node and refresh the client's MCP tool discovery to expose the tools.

Validation: `node --test tests/backupInspection.node.cjs` from `quartz`.
