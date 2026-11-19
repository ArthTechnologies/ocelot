// A lightweight parent owns the terminal across code refreshes.
if (process.env.QUARTZ_WORKER !== '1') {
  require('./scripts/supervisor').supervise(__filename);
  return;
}
const refreshCode = require('./scripts/refreshCode');
// Read before any startup side effects; corrupt checkpoints fail closed.
const refreshHandoff = refreshCode.load();

// Override the console to consolidate duplicate logs, append timestamps, and
// tag each line with the script or route it came from. The tag is worked out
// from the call site (see scripts/logPrefix.js), so it covers every module
// without each one having to opt in.
(function () {
  const { callerTag } = require("./scripts/logPrefix.js");
  const diagnostics = require("./scripts/diagnostics.js");
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const logCache = { lastMessage: null, count: 0 };

  function getTimestamp() {
    return new Date().toISOString().replace("T", " ").split(".")[0];
  }

  function flushRepeats() {
    if (logCache.count > 0) {
      // Message passed through rather than interpolated, so an object logged
      // repeatedly still reports as itself and not "[object Object]".
      originalLog(`[${getTimestamp()}]`, logCache.lastMessage, `(repeated ${logCache.count} times)`);
      logCache.count = 0;
    }
  }

  function log(message, ...optionalParams) {
    diagnostics.recordConsoleLine("log", [message, ...optionalParams]);
    // Dedup still keys on the message alone — folding the tag in would make
    // every line from a given file look like a repeat of the last.
    if (logCache.lastMessage === message) {
      logCache.count++;
      return;
    }
    flushRepeats();
    logCache.lastMessage = message;
    originalLog(`[${getTimestamp()}] [${callerTag(log)}]`, message, ...optionalParams);
  }
  console.log = log;

  // Warnings and errors are tagged but never deduped or swallowed.
  function warn(...args) {
    diagnostics.recordConsoleLine("warn", args);
    flushRepeats();
    originalWarn(`[${getTimestamp()}] [${callerTag(warn)}]`, ...args);
  }
  console.warn = warn;

  function error(...args) {
    diagnostics.recordConsoleLine("error", args);
    flushRepeats();
    originalError(`[${getTimestamp()}] [${callerTag(error)}]`, ...args);
  }
  console.error = error;

  process.on("exit", flushRepeats);
})();


// importing packages
const express = require("express");
const app = express();
const path = require("path");
const cors = require("cors");


const fs = require("fs");
const crypto = require("crypto");
const files = require("./scripts/files.js");
const scraper = require("./scripts/scraper.js");
const schedules = require("./scripts/schedules.js");
const autoupdate = require("./scripts/autoupdate.js");
const modpackChecker = require("./scripts/modpackChecker.js");
const { isIsolatedSlot } = require("./scripts/staffCloneSlots.js");


if (!fs.existsSync("config.txt")) {
  //migration from old way of storing settings to config.txt
  if (
    fs.existsSync("stores/settings.json") &&
    fs.existsSync("stores/secrets.json")
  ) {
    fs.unlinkSync("stores/settings.json");
    fs.unlinkSync("stores/secrets.json");
  }
  //quit process and tell them to "node setup"
  console.log(
    "Please run 'node setup' to set up quartz first."
  );
  process.exit(1);
} else {
  //this compares the current config.txt to the template, and adds any new settings to the config.txt
  let template = fs
    .readFileSync("assets/template/config.txt")
    .toString()
    .split("\n");
  const configBackup = require("./scripts/configBackup.js");
  const originalConfig = configBackup.readConfig();
  configBackup.snapshot(originalConfig);
  let current = originalConfig.toString().split("\n");
  for (let i in template) {
    for (let j in current) {
      if (template[i].includes("=") && current[j].includes("=")) {
        let templateLine = template[i].split("=")[0];
        let currentLine = current[j].split("=")[0];
        if (templateLine == currentLine) {
          //pepper and forwardingSecret need to have random values generated
          if (
            (templateLine == "pepper" || templateLine == "forwardingSecret") &&
            current[j].split("=")[1] == ""
          ) {
            template[i] =
              template[i].split("=")[0] +
              "=" +
              crypto
                .createHash("sha256")
                .update(current[j].split("=")[1])
                .digest("hex");
          } else if (
            templateLine == "forwardingSecret" &&
            !current[j].includes("hash_")
          ) {
            template[i] =
              template[i].split("=")[0] +
              "=hash_" +
              files.hashNoSalt(current[j].split("=")[1]);
          } else if (current[j].split("=")[1] == "undefined") {
            template[i] = template[i].split("=")[0] + "=";
          } else {
            template[i] =
              template[i].split("=")[0] + "=" + current[j].split("=")[1];
          }
        }
      }
    }
  }

  //mechanism to make sure config isn't being messed up
  let mode;
  let stripeKey;
  for (let i in template) {
    if (template[i].includes("stripeKey")) {
      stripeKey = template[i].split("=")[1];
    }
  }
  for (let i in current) {
    if (current[i].includes("mode")) {
      mode = current[i].split("=")[1];
    }
  }

  if (!(mode == "provider" && stripeKey.split("").length < 10)) {
    fs.writeFileSync("config.txt", template.join("\n"));
    try { configBackup.snapshotExisting(); } catch (_) { console.error("[configBackup] Unable to back up updated configuration."); }
    configBackup.watch();
  } else {
    console.log("Error with writing config. Exiting...");
    process.exit(1);
  }
}

if (!fs.existsSync("logs")) {
  fs.mkdirSync("logs");
}


const f = require("./scripts/mc.js");





if (!fs.existsSync("accounts")) {
  fs.mkdirSync("accounts");
  fs.writeFileSync(
    "accounts/noemail.json",
    `{"accountId":"noemail", "servers":[]}`
  );
}

if (!fs.existsSync("./servers")) {
  fs.mkdirSync("servers");
} else if (fs.existsSync("./servers/template")) {
  fs.rmSync("./servers/template", { recursive: true });
}
const ftp = require("./scripts/ftp.js");
const security = require("./scripts/security/rce.js");
const backups = require("./scripts/backups.js");
const commands = require("./scripts/commands.js");


try {if (!refreshHandoff) ftp.startFtpServer();} catch (e) {
  console.log("Error starting FTP server " + e);
}

const migrations = require("./scripts/migrations.js");

if (!fs.existsSync("accounts.tsv")) {
  migrations.accountsToTSV();
}
if (!fs.existsSync("servers.tsv")) {
  migrations.serversToTSV();
}

// Check and run migrations
const migrationsStatus = migrations.getMigrationsStatus();
if (!migrationsStatus.stringServerList) {
  console.log("[Migration] Running stringServerList migration...");
  migrations.stringServerList();
}
if (!migrationsStatus.mergeDuplicateEmailAccounts) {
  console.log("[Migration] Running mergeDuplicateEmailAccounts migration...");
  migrations.mergeDuplicateEmailAccounts();
}

// Warn if servers/ isn't owned by the group Quartz itself runs as (what
// refreshServerPermissions() would set it to) - FTP reads/writes to that
// folder as that identity.
const permissionsWarning = commands.checkServerPermissionsWarning("servers");
if (permissionsWarning) console.log(permissionsWarning);
require("dotenv").config();
if (!fs.existsSync("./backup")) {
  fs.mkdirSync("backup");
}
if (!fs.existsSync("./backup/disabledServers")) {
  fs.mkdirSync("backup/disabledServers");
}







const utils = require("./scripts/utils.js");
const readJSON = utils.readJSON;
const writeJSON = utils.writeJSON;
const checkSubscriptions = utils.checkSubscriptions;

//Migration from old file-based servers & accounts format from 1.2 to the 1.3 folder-based one
if (fs.existsSync("accounts.json") && fs.existsSync("servers.json")) {
  const oldAccounts = require("./accounts.json");
  const oldServers = require("./servers.json");
  for (let i in oldAccounts) {
    let newAccount = {};
    newAccount = oldAccounts[i];
    newAccount.servers = [];
    newAccount.email = i;
    for (j in oldServers) {
      if (oldServers[j].accountId == oldAccounts[i].accountId) {
        oldServers[j].id = j;
        newAccount.servers.push(oldServers[j]);
        writeJSON(`servers/${j}/server.json`, oldServers[j]);
      }
    }
    writeJSON(`accounts/${i}.json`, newAccount);
  }

  fs.copyFileSync("accounts.json", "backup/accounts.json");

  fs.unlinkSync("accounts.json");
  fs.copyFileSync("servers.json", "backup/servers.json");
  fs.unlinkSync("servers.json");
}

fs.readdirSync("accounts").forEach((file) => {
  //if account is from old email-only system, this adds the "email:" prefix
  if (
    file.includes("@") &&
    !file.includes("email:") &&
    file.split(":")[1] == undefined
  ) {
    fs.renameSync(`accounts/${file}`, `accounts/email:${file}`);
  }
});

const s = require("./scripts/stripe.js");

let modVersions = [{ c: "modded", s: "forge", v: "1.19.4" }];

const config = require("./scripts/utils.js").getConfig();
require('./scripts/nodeRefreshAction').configure({ mc: f, ftp, config, backups, modpackChecker, scraper, staffClone: require('./scripts/staffClone.js').getDefault(), geyserProbe: require('./scripts/geyserProbe.js').getDefault() });
const stripe = require("stripe")(config.stripeKey);

if (!fs.existsSync("assets/jars")) {
  fs.mkdirSync("assets/java");
  fs.mkdirSync("assets/jars");
  fs.mkdirSync("assets/jars/downloads");
  fs.mkdirSync("assets/uploads");
 
  fs.writeFileSync(
    "assets/data.json",
    `{"lastUpdate":${Date.now()},"numServers":0,"tempToken":"${Date.now()}:${crypto.randomBytes(3).toString("hex")}","serverStates": []}`
  );
  refreshTempToken();
  downloadJars("full");
}
//clears uploads directory
fs.readdirSync("assets/uploads").forEach((file) => {
  fs.unlinkSync(`assets/uploads/${file}`);
});

function refreshTempToken() {
  const datajson = readJSON("./assets/data.json");

  if (datajson.tempToken == undefined) {
    datajson.tempToken =
      Date.now() + ":" + crypto.randomBytes(3).toString("hex");
  }
  if (datajson.tempToken.split(":")[1].split("").length != 6) {
    datajson.tempToken =
      Date.now() + ":" + crypto.randomBytes(3).toString("hex");
  }
  if (datajson.tempToken.split("").length < 10) {
    datajson.tempToken =
      Date.now() + ":" + crypto.randomBytes(3).toString("hex");
    writeJSON("assets/data.json", datajson);
  } else {
    //if its more than 90 days old, refreshe it
    if (Date.now() - datajson.tempToken.split(":")[0] > 1000 * 60 * 60 * 24 * 90) {
      datajson.tempToken =
        Date.now() + ":" + crypto.randomBytes(3).toString("hex");
    writeJSON("assets/data.json", datajson);
  }
}
}

function downloadJars(type) {
  console.log("running downloadJars");
  const datajson = readJSON("./assets/data.json");
  datajson.lastUpdate = Date.now();
  writeJSON("assets/data.json", datajson);

  if (type === "full") {
    console.log("calling scraper.js (full download)");
    scraper.fullDownload();
  } else if (type === "partial") {
    console.log("calling scraper.js (partial download)");
    scraper.partialDownload();
  }
}

function removeUnusedAccounts() {
  const accounts = fs.readdirSync("accounts");
  for (let i = 0; i < accounts.length; i++) {
    try {
    const account = readJSON(`accounts/${accounts[i]}`);

    //there is no system to tell file creation date accurately yet
    let openedRecently =
      account.lastSignin > Date.now() - 1000 * 60 * 60 * 24 * 30;

    let hasServers = account.servers != null && account.servers.length > 0;

    if (!hasServers && !openedRecently) {
      let email;
      if (accounts[i].includes("email:"))
        email = accounts[i].split("email:")[1];
      else email = account.email;
      console.log(email);
      if (email != undefined) {
        //checks stripe to see if the account has a subscription
        stripe.customers.list(
          {
            limit: 100,
            email: email,
          },
          function (err, customers) {
            if (err) {
              console.log("err", err);
            } else {
              if (customers.data.length == 0) {
                console.log("Removing unused account" + accounts[i]);
                fs.unlinkSync(`accounts/${accounts[i]}`);
                if (!fs.existsSync("assets/deletions-log.txt")) {
                  fs.writeFileSync(
                    "assets/deletions-log.txt",
                    "[" +
                      new Date().toLocaleString() +
                      "] " +
                      accounts[i] +
                      " was deleted due to inactivity.\n"
                  );
                } else {
                  fs.appendFileSync(
                    "assets/deletions-log.txt",
                    "[" +
                      new Date().toLocaleString() +
                      "] " +
                      accounts[i] +
                      " was deleted due to inactivity.\n"
                  );
                }
              }
            }
          }
        );
      }
    }
  } catch(e) {
    //console.log(e)
  }
  }
}

//crash handling
// Process-wide error handling
process.on("unhandledRejection", (reason, promise) => {
  // Recorded so a swallowed rejection is visible over /agent - see
  // scripts/diagnostics.js for why this handler carrying on hides failures.
  require("./scripts/diagnostics.js").recordProcessError("unhandledRejection", reason);
  console.error("Unhandled Rejection at:", promise, "reason:", reason);
  setTimeout(() => {
    let numServersOnline = 0;
    fs.readdirSync("servers").forEach((file) => {
      if (f.getState(file) == "true") {
        numServersOnline++;
      }
    });
    if (numServersOnline == 0) {
      console.log("Crash was fatal. Exiting...");
      process.exit(1);
    }
  }, 10000);
});

process.on("uncaughtException", (error) => {
  require("./scripts/diagnostics.js").recordProcessError("uncaughtException", error);
  console.error("Uncaught Exception thrown:", error);
  setTimeout(() => {
    let numServersOnline = 0;
    fs.readdirSync("servers").forEach((file) => {
      if (f.getState(file) == "true") {
        numServersOnline++;
      }
    });
    if (numServersOnline == 0) {
      console.log("Crash was fatal. Exiting...");
      process.exit(1);
    }
  }, 10000);
});

//This handles commands from the terminal
process.stdin.setEncoding("utf8");

// "3m 12s" / "1h 4m" — for the progress commands.
function elapsedSince(timestamp) {
  if (!timestamp) return "unknown";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

process.stdout.write(
  'Welcome to the terminal!\nType "help" for a list of commands.\n'
);
let userInput = false;
process.stdin.on("data", (data) => {
  const input = data.trim(); // Remove leading/trailing whitespace
  switch (input) {
    case "stop":
    case "end":
    case "exit":
      process.exit(0);
    case "refreshCode":
      try {
        const backupStatus = backups.getProgressSummary();
        if (modpackChecker.isRunning() || scraper.isRunning() || backupStatus.cycle.running ||
            backupStatus.servers.some(server => server.status === 'in_progress') ||
            require("./scripts/staffClone.js").getDefault().hasActiveJobs() ||
            require("./scripts/geyserProbe.js").getDefault().hasActiveJobs()) {
          throw new Error("Wait for modpack checks, downloads, backups, staff clone jobs and Geyser probes to finish before refreshing.");
        }
        refreshCode.prepare(f, ftp, config);
        console.log("Refreshing Quartz code; Minecraft and FTP containers remain running.");
        // Exit synchronously: no requests or timer callbacks can mutate the
        // runtime between the snapshot and the supervisor's replacement.
        process.exit(75);
      } catch (error) {
        console.error("refreshCode cancelled:", error.message);
      }
      break;
    case "help":
      console.log(`Commands:
  stop | end | exit           - Exit the Quartz process.
  refreshCode                 - Reload Quartz and reattach running Docker servers without restarting them.
  help                        - Show this help text.
  clear                       - Clear the terminal output.

  backup                      - Trigger the backup cycle.
  backupsProgress             - Show progress of the running backup cycle, if any.
  runMigrations               - W.I.P

  debugScraper                - Debug: force a full jar download (calls downloadJars("full")).
  refresh                     - Download latest jars, verify subscriptions, refresh file access and clean up inactive subdomains (also runs automatically every 12h).
  runPeriodicTasks            - Run periodic maintenance tasks immediately.
  refreshFileAccess           - Refresh file access keys and restart the FTP server (if needed).
  checkSubscriptions          - Verify Stripe subscriptions for accounts.
  checkModpacks               - Boot the top 10 most-downloaded Forge modpacks on each of 1.18.2, 1.12.2, 1.20.1 and 1.16.5 in a scratch server and record pass/fail (also runs automatically every Sunday).
  modpackCheckerProgress      - Show progress of the running modpack check, or the last result.

  numServersOnline            - Print number of servers currently online and percentage.
  getServerOwner              - Prompt for a server id and print the owning account.
  staffClones                 - List staff clone slots (copies made by the clone_server MCP tool).
  removeStaffClone            - Prompt for a staff clone id and delete that clone (stopped staff clones only; the only way to free a slot).
  getDashboardToken           - Print the current dashboard temporary token.

  broadcast                   - Prompt for a message and broadcast it to all servers.
  scheduleRestart             - Prompt for minutes and schedule a restart with notifications.

  scanAccountIds              - List accountId and filename for all accounts.
  scanAccountServers          - List servers for each account file.
  cleanupSubdomains           - Manually trigger subdomain cleanup process.

Type a command and press Enter. For commands that prompt (e.g. getServerOwner, broadcast, scheduleRestart) follow the on-screen prompts.
`);
      break;
    case "backup":
      backups.triggerBackupCycle();
      break;
    case "debugScraper":
      console.log("1");
      downloadJars("full");
      break;
    case "numServersOnline":
      let numServersOnline = 0;
      fs.readdirSync("servers").forEach((file) => {
        if (f.getState(file) == "true") {
          numServersOnline++;
        }
      });
      console.log(
        numServersOnline +
          " - " +
          (numServersOnline / parseInt(fs.readdirSync("servers").length)) *
            100 +
          "%"
      );
      break;
    case "getServerOwner":
      userInput = true;
      console.log("Enter server id:");
      process.stdin.once("data", (data) => {
        try {
          const serverId = data.trim();
          if (fs.existsSync(`servers/${serverId}/server.json`)) {
            const accountId = readJSON(
              `servers/${serverId}/server.json`
            ).accountId;
            fs.readdirSync("accounts").forEach((file) => {
              const account = readJSON(`accounts/${file}`);
              if (account.accountId == accountId) {
                console.log(file);
                if (!file.includes("email:")) console.log(account.email);
              }
            });
          } else {
            fs.readdirSync("accounts").forEach((file) => {
              try {
                let account = readJSON(`accounts/${file}`);
                if (account.servers.includes(serverId)) {
                  console.log(file);
                  if (!file.includes("email:")) console.log(account.email);
                }
              } catch {
                console.log("error scanning account " + file);
              }
            });
          }
        } catch {
          console.log("error getting server owner");
        }
      });
      break;
    case "staffClones": {
      const clones = require("./scripts/staffClone.js").getDefault().list();
      console.log(`Staff clone slots ${clones.range.first}..${clones.range.last} (${clones.free} free, ${clones.running} copying)`);
      for (const clone of clones.clones) {
        console.log(
          `  ${clone.cloneId}: ${clone.status}` +
            (clone.clone ? ` - from server ${clone.clone.sourceId}${clone.clone.label ? ` (${clone.clone.label})` : ""}, ${clone.clone.createdAt}, ${clone.state}` : "") +
            (clone.reason ? ` - ${clone.reason}` : "")
        );
      }
      break;
    }
    case "removeStaffClone":
      // Operator-only on purpose: deleting a clone is not reachable from MCP or /agent.
      userInput = true;
      console.log("Enter the staff clone id to delete (it must be stopped):");
      process.stdin.once("data", (data) => {
        try {
          const result = require("./scripts/staffClone.js").getDefault().removeClone(data.trim());
          console.log(result.ok ? result.detail : "Not removed: " + result.reason);
        } catch (error) {
          console.log("Could not remove the clone: " + error.message);
        }
        userInput = false;
      });
      break;
    case "getDashboardToken":
      refreshTempToken();
      const datajson2 = readJSON("./assets/data.json");
      console.log(datajson2.tempToken.split(":")[1]);
      break;
    case "broadcast":
      userInput = true;
      console.log(
        `Enter broadcast message (ex: "Server shutting down in 5 minutes"):`
      );
      process.stdin.once("data", (data) => {
        const message = data.trim();
        for (let i in fs.readdirSync("servers")) {
          const serverId = fs.readdirSync("servers")[i];
          f.writeTerminal(serverId, "say [Broadcast] " + message);
        }
        console.log("Broadcasted message to all servers.");
        userInput = false;
      });

      break;
    case "scheduleRestart":
      userInput = true;
      console.log(
        `Enter restart time in minutes (ex: "5" for 5 minutes):`
      );
      process.stdin.once("data", (data) => {
        const time = data.trim();
        for (let i in fs.readdirSync("servers")) {
          const serverId = fs.readdirSync("servers")[i];
          f.writeTerminal(
            serverId,
            "say [Broadcast] Server restarting in " + time + " minutes to update our systems."
          );
          
        }
        //five minute reminder
        setTimeout(() => {
          for (let i in fs.readdirSync("servers")) {
            const serverId = fs.readdirSync("servers")[i];
            f.writeTerminal(
              serverId,
              "say [Broadcast] Server restarting in 5 minutes to update our systems."
            );
          }
        }, (time - 5) * 60 * 1000); 
        console.log("Restart scheduled in " + time + " minutes.");
        console.log("Make sure the autorestart script is working.");
        setTimeout(() => {
          setTimeout(() => {
            //end the process
            console.log("Exiting...");
            process.exit(0);
          }
          , 1000 * 5);
          //send stop commands to all servers
          for (let i in fs.readdirSync("servers")) {
            const serverId = fs.readdirSync("servers")[i];
            f.stopAsync(serverId, () => {
              console.log("Server " + serverId + " stopped.");
            });
          }

        }, time * 60 * 1000);
 
        userInput = false;
      });

      break;
    case "runMigrations":
      console.log("Running migration 1");
      migrations.migration1();
      break;
    case "clear":
      process.stdout.write("\x1B[2J\x1B[0f");
      break;
    case "refresh":
      downloadJars("full");
      utils.runPeriodicTasks();
      refreshTempToken();
      removeUnusedAccounts();
      refreshFileAccess();
      
      console.log("downloading latest jars, verifying subscriptions, and cleaning up subdomains...");
      break;
    case "runPeriodicTasks":
      utils.runPeriodicTasks();
      refreshTempToken();
      removeUnusedAccounts();
      refreshFileAccess();
      break;
    case "refreshFileAccess":
      // Trigger file access refresh and attempt to restart FTP server
      try {
        refreshFileAccess();
        console.log("Triggered refreshFileAccess: refreshing keys and (re)starting FTP server.");
      } catch (e) {
        console.log("Error running refreshFileAccess: " + e);
      }
      break;
    case "checkSubscriptions":
      console.log("Verifying subscriptions...");
      checkSubscriptions();
      break;
    case "backupsProgress": {
      const summary = backups.getProgressSummary();
      if (!summary.cycle.running && summary.servers.length === 0) {
        console.log("No backup is running.");
        break;
      }
      if (summary.cycle.running) {
        console.log(
          `Backup cycle: server ${summary.cycle.index}/${summary.cycle.total}` +
            (summary.cycle.current != null ? ` (id ${summary.cycle.current})` : "") +
            ` — running for ${elapsedSince(summary.cycle.startedAt)}`
        );
      } else {
        // A one-off backup outside the cycle (e.g. a scheduled per-server task).
        console.log("No backup cycle running, but these servers are backing up:");
      }
      for (const server of summary.servers) {
        console.log(
          `  server ${server.serverId}: ${server.progress}% ` +
            `(${server.filesProcessed}/${server.totalFiles} files, ${server.status}) ` +
            `— ${elapsedSince(server.startTime)}`
        );
      }
      break;
    }
    case "modpackCheckerProgress": {
      const p = modpackChecker.getProgress();
      if (!p.running) {
        const last = modpackChecker.readLog();
        if (last.lastRun) {
          console.log(
            `No modpack check running. Last finished ${new Date(last.lastRun).toLocaleString()}: ` +
              `${last.passed || 0} passed, ${last.failed || 0} failed, ${last.skipped || 0} skipped.`
          );
        } else {
          console.log("No modpack check running, and none has completed yet.");
        }
        break;
      }
      const activePacks = (p.currentPacks || []).filter(Boolean);
      console.log(
        `Modpack check: ${p.phase}` +
          (p.total ? ` — pack ${p.index}/${p.total}` : "") +
          (activePacks.length
            ? ` (${activePacks
                .map((c) => `${c.name}: ${c.phase || "checking"}`)
                .join(", ")})`
            : "")
      );
      console.log(
        `  ${p.passed} passed, ${p.failed} failed, ${p.skipped} skipped` +
          ` — running for ${elapsedSince(p.startedAt)}`
      );
      break;
    }
    case "checkModpacks":
      if (modpackChecker.isRunning()) {
        console.log("A modpack check is already running.");
      } else {
        console.log(
          "Starting modpack check. This boots each pack in turn and can take a while — " +
            "results land in logs/modpackChecks.json."
        );
        modpackChecker
          .checkModpacks()
          .catch((e) => console.log("Modpack check failed: " + e));
      }
      break;
    case "scanAccountIds":
      fs.readdirSync("accounts").forEach((file) => {
        try {
          let account = readJSON(`accounts/${file}`);
          console.log(account.accountId + " - " + file);
        } catch {
          console.log("error scanning account " + file);
        }
      });
      break;
    case "scanAccountServers":
      fs.readdirSync("accounts").forEach((file) => {
        try {
          let account = readJSON(`accounts/${file}`);
          console.log(file + " - " + account.servers);
        } catch {
          console.log("error scanning account " + file);
        }
      });
      break;
    case "cleanupSubdomains":
      console.log("Manually triggering subdomain cleanup...");
      const subdomainCleanup = require('./scripts/subdomainCleanup');
      subdomainCleanup.cleanupInactiveSubdomains();
      break;
    default:
      if (!userInput) {
        console.log('Unknown command. Type "help" for a list of commands.');
      }
  }
});

function refreshFileAccess() {
  security.refreshKeys();
  setTimeout(() => {
    try {
      ftp.startFtpServer();
    } catch (e) {
      console.log("Error starting FTP server " + e);
    }
  }, 1000);
}

let stdout = "";
process.stdout.write = (function (write) {
  return function (string, encoding, fd) {
    stdout += string;
    write.apply(process.stdout, arguments);
  };
})(process.stdout.write);

//this logs the terminal every 5 minutes
setInterval(() => {
  if (stdout != "") {
    fs.writeFileSync("logs/terminal.txt", stdout);
  }
}, 1000 * 60 * 5);


//this gets the server states every 5 minutes so that if quartz restarts, servers that were up will startup again
function getServerStates() {
  const data = readJSON("./assets/data.json");

  console.log("Previous server states");
  console.log(data.serverStates);
  
  // Keep track of previous states before clearing
  const previousStates = {};
  if (data.serverStates) {
    data.serverStates.forEach(state => {
      const [id, status] = state.split(":");
      previousStates[id] = status;
    });
  }

  // Initialize serverStates if it doesn't exist
  if (!data.serverStateDetails) {
    data.serverStateDetails = {};
  }

  data.serverStates = [];
  
  fs.readdirSync("servers").forEach((file) => {
    // The modpack checker owns reserved slots (see scripts/modpackChecker.js)
    // that it boots and kills on its own schedule as part of a normal check —
    // a true->false transition there isn't a failure, and the slot's folder
    // gets wiped and rewritten between packs, so treating it like a customer
    // server races this watchdog's delayed restart against that rewrite and
    // can catch the folder with a missing/partial server.json.
    //
    // Staff clones (scripts/staffClone.js) are skipped for a different reason:
    // staff start and stop them by hand, and a clone must never be restarted on
    // the strength of a "should be running" record, its own or an id's earlier one.
    const serverJson = readJSON("servers/" + file + "/server.json");
    if (isIsolatedSlot(serverJson)) return;

    const currentState = f.getState(file);
    data.serverStates.push(file + ":" + currentState);

    // Initialize or update detailed state tracking
    if (!data.serverStateDetails[file]) {
      data.serverStateDetails[file] = {
        shouldBeRunning: currentState === "true",
        lastState: currentState,
        failureCount: 0,
        lastFailure: null,
        lastSuccess: currentState === "true" ? Date.now() : null
      };
    } else {
      // Update state details
      if (currentState === "false" && previousStates[file] === "true") {
        // Server just failed
        data.serverStateDetails[file].failureCount++;
        data.serverStateDetails[file].lastFailure = Date.now();
      } else if (currentState === "true") {
        // Server is running successfully
        data.serverStateDetails[file].failureCount = 0;
        data.serverStateDetails[file].lastSuccess = Date.now();
        data.serverStateDetails[file].shouldBeRunning = true;
      }
      
      // If server was running before and failed, maintain shouldBeRunning state
      if (data.serverStateDetails[file].shouldBeRunning && currentState === "false") {
        // Only attempt restart if within reasonable limits
        const timeSinceLastFailure = Date.now() - (data.serverStateDetails[file].lastFailure || 0);
        const maxRetries = 3;
        const retryWindowMs = 15 * 60 * 1000; // 15 minutes
        
        if (data.serverStateDetails[file].failureCount <= maxRetries && timeSinceLastFailure > 5 * 60 * 1000) {
          // Wait 5 minutes between retry attempts
          console.log(`Attempting to restart failed server ${file} (Attempt ${data.serverStateDetails[file].failureCount} of ${maxRetries})`);
          setTimeout(() => {
            f.run(parseInt(file), undefined, undefined, undefined, undefined, undefined, false);
          }, 5000); // Small delay before retry
        } else if (data.serverStateDetails[file].failureCount > maxRetries) {
          console.log(`Server ${file} has failed ${data.serverStateDetails[file].failureCount} times. Manual intervention required.`);
          // Reset failure count after retry window
          if (timeSinceLastFailure > retryWindowMs) {
            data.serverStateDetails[file].failureCount = 0;
          }
        }
      }
      
      data.serverStateDetails[file].lastState = currentState;
    }
  });

  writeJSON("./assets/data.json", data);
}

// Kill any containers using server ports left over from a previous run.
// Awaited so the auto-start loop below never races a `docker run` against a
// container that cleanup hasn't actually stopped yet - it used to fire this
// and immediately schedule startups, and containers now survive a plain
// restart (they run detached - see refreshCode), so the stale ones were
// routinely still bound to the port when the new `docker run` fired,
// failing every server with docker's own "port is already allocated" error.
(async () => {
if (refreshHandoff) {
  try {
    refreshCode.restore(refreshHandoff, f, ftp);
    console.log("refreshCode: restored Minecraft controls and preserved FTP.");
  } catch (error) {
    console.error("refreshCode recovery failed; containers left untouched:", error);
    process.exit(1);
  }
} else {
  await commands.cleanupStalePortContainers();
}

// Interrupted probes are throwaway slots; remove their owned containers and files.
await require("./scripts/geyserProbe.js").getDefault().recover();

//automatic server start-up system
const data = readJSON("./assets/data.json");
console.log("Server states");
console.log(data.serverStates);

// Initialize state details if not present
if (!data.serverStateDetails) {
  data.serverStateDetails = {};
}

// Process servers that should be running
for (let i in data.serverStates) {
  if (refreshHandoff) break; // Restore the exact live set, not old desired states.
  if (data.serverStates[i] != null) {
    let id = parseInt(data.serverStates[i].split(":")[0]);
    let state = data.serverStates[i].split(":")[1];

    // Test slots (modpack checker, staff clones) are never auto-started, whatever
    // an old record says - see staffCloneSlots.isIsolatedSlot.
    if (isIsolatedSlot(readJSON("servers/" + id + "/server.json"))) continue;
    
    // Initialize state details for this server if needed
    if (!data.serverStateDetails[id]) {
      data.serverStateDetails[id] = {
        shouldBeRunning: state === "true",
        lastState: state,
        failureCount: 0,
        lastFailure: null,
        lastSuccess: state === "true" ? Date.now() : null
      };
    }
    
    // Check if server should be running (either was running or is marked as shouldBeRunning)
    if ((state === "true" || data.serverStateDetails[id].shouldBeRunning) && 
        fs.existsSync("servers/" + id + "/server.json") &&
        f.getState(id) === "false") {
      
      // Calculate delay based on number of servers and position
      let multiplier = data.serverStates.length / 16;
      let random = Math.floor(Math.random() * 24) + 1;
      let startupDelay = 2400 * random * multiplier;
      
      console.log(`Scheduling startup for server ${id} in ${startupDelay/1000} seconds`);
      
      setTimeout(() => {
        // Double check state before starting
        if (f.getState(id) === "false") {
          console.log(`Starting server ${id} as part of startup sequence`);
          f.run(id, undefined, undefined, undefined, undefined, undefined, false);
        }
      }, startupDelay);
    }
  }
}

// A deliberately stopped server must not be restarted by stale retry metadata.
if (refreshHandoff) {
  data.serverStates = [];
  for (const id of fs.readdirSync('servers')) {
    if (isIsolatedSlot(readJSON(`servers/${id}/server.json`))) continue;
    const state = f.getState(id);
    data.serverStates.push(`${id}:${state}`);
    data.serverStateDetails[id] = {
      shouldBeRunning: state === 'true', lastState: state, failureCount: 0,
      lastFailure: null, lastSuccess: state === 'true' ? Date.now() : null,
    };
  }
}
// Save the updated state
writeJSON("./assets/data.json", data);
})();

setInterval(() => {
  getServerStates();
}, 1000 * 60 * 3);

app.get("/", (req, res) => {
  res.status(200).sendFile(path.join(__dirname, "assets/clientMessage.html"));
});
const rateLimit = require("express-rate-limit");


const limiter = rateLimit({
  max: 300,
  windowMs: 1000,
  message: "Too many request from this IP",
});

/*const security = (req, res, next) => {
  if (req.url.includes("/accounts/")) {
    next();
  } else {
    accounts = require("./accounts.json");

    if (accounts[req.headers.username].ips != undefined) {
      if (accounts[req.headers.username].ips.includes(files.getIPID(req.ip))) {
        next();
      } else {
        res.status(403).send({
          status: "ERROR",
          error: "IP not allowed",
        });
      }
    }
  }
};*/
// middlewares
app.use(limiter, express.json(), cors());

// More specific than "/server" below, so it must be registered first —
// otherwise index.js's own "/:id/..." routes would get first crack at
// matching "/server/restore/..." requests and this router would only ever
// see what falls through unmatched.
app.use("/server/restore", require("./routes/server/restore.js"));
app.use("/server", require("./routes/server/index.js"));
app.use("/checkout", require("./routes/checkout"));
app.use("/info", require("./routes/info"));
app.use("/accounts", require("./routes/accounts"));
app.use("/curseforge", require("./routes/curseforge"));
app.use("/translate", require("./routes/translate"));
app.use("/node", require("./routes/node"));
app.use("/referrals", require("./routes/referrals"));
app.use("/admin", require("./routes/admin.js"));
app.use("/modpack-checks", require("./routes/modpackChecks.js"));
app.use("/agent", require("./routes/agent.js"));
// MCP (Model Context Protocol) server over Streamable HTTP, exposing the
// read-only /agent routes above as discoverable tools. Same agentAuth gate,
// same handlers - see routes/mcp.js.
app.use("/mcp", require("./routes/mcp.js"));

//support for extensions

const extensionsPath = path.join(__dirname, 'extensions');
if (fs.existsSync(extensionsPath)) {
  fs.readdirSync(extensionsPath).forEach(file => {
    if (file.endsWith('.js')) {
      const extRouter = require(path.join(extensionsPath, file));
      const routeName = file.replace('.js', '');
      app.use(`/x/${routeName}`, extRouter);
      console.log(`Loaded extension: /x/${routeName}`);
    }
  });
}

// Port 4001 admin dashboard disabled - use /admin/dashboard endpoint instead
// const adminApp = express();
// const adminPort = process.env.ADMIN_PORT || 4001;
//
// // Admin-specific middleware stack
// adminApp.use(express.json(), cors());
// adminApp.use((req, res, next) => {
//   console.log(`Admin access: ${req.method} ${req.path}`);
//   next();
// });
//
// // Error handling for admin routes
// adminApp.use((err, req, res, next) => {
//   console.error('Admin route error:', err);
//   res.status(500).json({ error: 'Internal admin server error' });
// });
//
// // Start admin server
// adminApp.listen(adminPort, () => {
//   console.log(`Admin API running on port ${adminPort}`);
// });
//
// adminApp.use("/", require("./routes/dashboard"));

// port
const port = process.env.PORT || 4000;
app.listen(port, () => {
  if (refreshHandoff) refreshCode.complete();
  console.log(`Listening on Port: ${port}`);
});

// Initialize scheduler
schedules.startScheduler(require("./scripts/mc.js"), files);

// Automatically add a 6-hour backup task for servers before dataVer 1
(async () => {
  try {
    const serversFolder = fs.readdirSync("servers");
    const allSchedules = schedules.readSchedules();

    for (const serverDir of serversFolder) {
      // Skip non-numeric folders
      if (isNaN(parseInt(serverDir))) continue;

      const serverId = serverDir;
      const serverJsonPath = `servers/${serverId}/server.json`;

      // Check if server.json exists
      if (!fs.existsSync(serverJsonPath)) continue;

      try {
        const serverData = readJSON(serverJsonPath);

        // Check if dataVersion is missing
        if (serverData.dataVersion === undefined) {
          // Set dataVersion to 1
          serverData.dataVersion = 1;
          writeJSON(serverJsonPath, serverData);
          console.log(`[Init] Set dataVersion=1 for server ${serverId}`);

          // Check if backup task already exists for this server
          const hasBackupTask = allSchedules.userTasks.some(
            (t) => t.serverId === serverId && t.type === "backup"
          );

          // Create backup task if it doesn't exist
          if (!hasBackupTask) {
            schedules.createTask(serverId, `Auto-Backup (Every 6h)`, "backup", "0 */6 * * *");
            console.log(`[Init] Created auto-backup task for server ${serverId}`);
          }
        }
      } catch (err) {
        console.error(`[Init] Error processing server ${serverId}:`, err.message);
      }
    }
  } catch (err) {
    console.error("[Init] Error initializing server backup tasks:", err);
  }
})();

// Register system functions for the scheduler
schedules.registerFunction("downloadPartialJars", async () => {
  console.log("[System Task] Downloading partial jars...");
  downloadJars("partial");
});

schedules.registerFunction("downloadFullJars", async () => {
  console.log("[System Task] Downloading full jars...");
  downloadJars("full");
});

schedules.registerFunction("runPeriodicTasks", async () => {
  console.log("[System Task] Running periodic maintenance...");
  await utils.runPeriodicTasks();
  refreshTempToken();
  refreshFileAccess();
  removeUnusedAccounts();
});

schedules.registerFunction("autoUpdateServers", async () => {
  console.log("[System Task] Auto-updating Paper servers...");
  autoupdate.autoUpdatePaperServers(f);
});

schedules.registerFunction("checkModpacks", async () => {
  console.log("[System Task] Checking popular modpacks...");
  await modpackChecker.checkModpacks();
});

// Automatically probe unobserved cached Geyser combos without an agent approval.
require("./scripts/geyserProbe.js").registerSchedule(schedules);

// Create system tasks for maintenance
(async () => {
  try {
    const allSchedules = schedules.readSchedules();

    // Check if maintenance tasks already exist
    const hasPartialJarTask = allSchedules.systemTasks.some((t) => t.command === "downloadPartialJars");
    const hasFullJarTask = allSchedules.systemTasks.some((t) => t.command === "downloadFullJars");
    const hasMaintenanceTask = allSchedules.systemTasks.some((t) => t.command === "runPeriodicTasks");
    const hasAutoUpdateTask = allSchedules.systemTasks.some((t) => t.command === "autoUpdateServers");
    const hasModpackCheckTask = allSchedules.systemTasks.some((t) => t.command === "checkModpacks");

    if (!hasPartialJarTask) {
      schedules.createSystemTask(null, "Download Partial Jars", "function", "0 */2 * * *", "downloadPartialJars");
      console.log("[Init] Created system task: Download Partial Jars (every 2h)");
    }

    if (!hasFullJarTask) {
      schedules.createSystemTask(null, "Download Full Jars", "function", "0 0 * * *", "downloadFullJars");
      console.log("[Init] Created system task: Download Full Jars (daily)");
    }

    if (!hasMaintenanceTask) {
      schedules.createSystemTask(null, "Periodic Maintenance", "function", "0 */12 * * *", "runPeriodicTasks");
      console.log("[Init] Created system task: Periodic Maintenance (every 12h)");
    }

    if (!hasAutoUpdateTask) {
      // Runs at :30, half an hour after the partial-jar scrape at :00, so newly
      // downloaded Paper builds are present when eligible servers are checked.
      schedules.createSystemTask(null, "Auto-Update Servers", "function", "30 */2 * * *", "autoUpdateServers");
      console.log("[Init] Created system task: Auto-Update Servers (every 2h)");
    }

    // Weekly, early Sunday. A run now covers five Forge versions plus Fabric —
    // 60 packs, each of which can take two attempts — so it is far too long to
    // repeat twice a day. Offset to :15 so it isn't competing with the jar
    // scrape or the subscription sweep that both fire on the hour.
    const MODPACK_CHECK_CRON = "15 4 * * 0";

    if (!hasModpackCheckTask) {
      schedules.createSystemTask(null, "Check Popular Modpacks", "function", MODPACK_CHECK_CRON, "checkModpacks");
      console.log("[Init] Created system task: Check Popular Modpacks (weekly, Sunday 04:15)");
    } else {
      // Panels set up before the switch to weekly still carry the 12h cron, and
      // nothing else would ever rewrite it.
      const existing = allSchedules.systemTasks.find((t) => t.command === "checkModpacks");
      if (existing && existing.schedule !== MODPACK_CHECK_CRON) {
        schedules.updateTask(existing.id, { schedule: MODPACK_CHECK_CRON });
        console.log(
          `[Init] Updated system task: Check Popular Modpacks (${existing.schedule} -> weekly, Sunday 04:15)`
        );
      }
    }
  } catch (err) {
    console.error("[Init] Error creating system tasks:", err);
  }
})();

app.use((err, req, res, next) => {
  console.error(`[${req.method} ${req.originalUrl}] Unhandled error:`, err);
  switch (err.message) {
    case "NoCodeProvided":
      return res.status(400).send({
        status: "ERROR",
        error: err.message,
        msg: err.message,
      });
    default:
      return res.status(500).send({
        status: "ERROR",
        error: err.message,
        msg: err.message,
      });
  }
});
