const { subscriptionPeriodEnd } = require("./subscriptionPeriod.js");
const fs = require("fs");
const atomicJson = require("./atomicJson.js");
const commands = require("./commands.js");
const config = getConfig();
const mode = config.mode;
const path = require("path");
const stripe = require("./stripeClient.js").createStripe(config.stripeKey, undefined, { mode });
const files = require("./files.js");
const pathTraversal = require("./security/pathtraversal.js");


function getConfig() {
  // Empty means a writer is mid-replace or the file was damaged: retry once,
  // then fail loudly. Returning {} here made modules boot with every setting
  // blank (no mode, no keys) and crash later in confusing ways.
  const { parseConfig } = require("./configFile.js");
  for (let attempt = 0; attempt < 2; attempt++) {
    let text;
    try {
      text = fs.readFileSync("config.txt", "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      // config.txt not found, return empty config
      return {};
    }
    if (text.trim()) return parseConfig(text);
    if (attempt === 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  throw new Error("config.txt is empty. Restore it from assets/config-backups/known-good.conf.");
}

function readJSON(file) {
  let json = {};
  try {
    if (fs.existsSync(file)) {
      json = JSON.parse(fs.readFileSync(file, "utf8"));
    } else if (!file.includes("servers/") && !file.includes("accounts/")) {
      console.log(file + " does not exist.");
    }
  } catch (error) {
    // Never print the file's contents: accounts hold password hashes and tokens.
    console.log("error parsing json for " + file, error && error.message);
    atomicJson.quarantineCorrupt(file);
  }
  return json;
}

// Like readJSON, but a corrupt file is reported instead of becoming {}.
// Anything that deletes or rewrites records based on what it read must use
// this and stop on "corrupt".
function readJSONChecked(file) {
  const result = atomicJson.readJSONChecked(file);
  if (result.status === "corrupt") {
    console.log("error parsing json for " + file, result.error && result.error.message);
    atomicJson.quarantineCorrupt(file);
  }
  return result;
}

function writeJSON(file, json) {
  if (file.includes("accounts/")) {
    // Deliberately only the filename: this used to print the whole account
    // object, which put password hashes, salts and tokens in the console.
    console.log("Writing " + file);
  }
  try {
    atomicJson.atomicWriteFile(file, JSON.stringify(json, null, 2));
  } catch (error) {
    console.log("error writing json for " + file, error);
  }
}

function refreshPermissions() {
  return commands.refreshServerPermissions("servers/");
}

function hasAccess(token, account, id) {
  let server = readJSON(`servers/${id}/server.json`);
  // A clone is shared through allowedAccounts like any server, but only while
  // that account is still an administrator (covers demotion and allowAccount).
  if (server.staffClone === true && !(account && account.adminAccess === true)) return false;
  if (mode === "solo") return true;
  // A request with no token header used to throw on token.includes() below,
  // producing a 500 HTML page that callers then tried to parse as JSON.
  if (typeof token !== "string" || account == undefined) return false;
  let accountOwner = token === account.token;
  let serverOwner = server.accountId == account.accountId;
  let allowedAccount = false;
  if (server.allowedAccounts !== undefined) {
    allowedAccount = server.allowedAccounts.includes(account.accountId);
  }
  if (token.includes("grz")) console.log("Checking access for account: \n" + accountOwner + "\n" + serverOwner + "\n" + allowedAccount);

  return accountOwner && (serverOwner || allowedAccount);
}

// Moved to scripts/security/pathtraversal.js along with the rest of the
// panel's path-traversal guards; kept as a thin re-export here since
// routes/server/files.js still reaches this via utils for the moment.
function sanitizePath(userInput) {
  return pathTraversal.sanitizePath(userInput);
}

// Pull every subscription Stripe knows about for a billing email.
// Returns null when the email has no customer record at all — callers treat
// that as "we don't know" and leave the server alone, which is deliberately
// different from a customer that exists with zero subscriptions (expired).
async function fetchSubscriptionsForEmail(email) {
  const customers = await stripe.customers.list({ limit: 100, email: email });
  if (customers.data.length === 0) {
    console.log("No customer found for " + email);
    return null;
  }

  console.log("Customer found for " + email);
  const subscriptions = [];
  for (const customer of customers.data) {
    if (!customer.id) continue;
    console.log("Getting subscriptions for customer " + customer.id);
    const list = await stripe.subscriptions.list({
      customer: customer.id,
      status: "all",
      limit: 100,
    });
    for (const sub of list.data) {
      const price = sub.items?.data[0]?.price;
      subscriptions.push({
        status: sub.status,
        ended_at: sub.ended_at,
        current_period_end: subscriptionPeriodEnd(sub),
        start_date: sub.start_date,
        productID: price?.product,
        unitAmount: price?.unit_amount,
        interval: price?.recurring?.interval,
        intervalCount: price?.recurring?.interval_count,
      });
    }
  }
  return subscriptions;
}

// Live second opinion, asked immediately before anything destructive.
async function hasActiveStripeSubscription(email) {
  const customers = await stripe.customers.list({ email: email, limit: 1 });
  if (customers.data.length === 0) return false;

  const subscriptions = await stripe.subscriptions.list({
    customer: customers.data[0].id,
    status: "all",
    limit: 100,
  });
  return subscriptions.data.some(
    (s) => s.status === "active" || s.status === "trialing"
  );
}

// Billing email for an account: email logins carry it in the filename, OAuth
// logins carry it in the account body.
function billingEmailFor(file, account) {
  if (file.includes("email:")) return file.split("email:")[1].split(".json")[0];
  return account.email;
}

// Map each server folder to the account that owns it. At most one entry per
// server: linked accounts (same person, two login methods) both list a server
// in `servers`, and a duplicate here would process the same server twice.
function resolveServerOwners(servers, storageSizes) {
  const accounts = [];
  for (const file of fs.readdirSync("accounts")) {
    // Skips editor swapfiles, and the solo-mode account which never owns a
    // billable server.
    if (!file.endsWith(".json") || file === "noemail.json") continue;
    try {
      accounts.push({ file: file, data: readJSON(`accounts/${file}`) });
    } catch (e) {
      console.log("Error reading accounts/" + file + ": " + e);
    }
  }

  const data = [];
  for (let i = 0; i < servers.length; i++) {
    const serverId = servers[i];
    const storage = storageSizes[i];
    try {
      let owner;
      if (fs.existsSync(`servers/${serverId}/server.json`)) {
        const json = readJSON(`servers/${serverId}/server.json`);
        if (json.adminServer) continue;
        owner = accounts.find((a) => a.data.accountId === json.accountId);
      } else {
        // No server.json to name an owner, so fall back to whoever claims it.
        owner = accounts.find(
          (a) =>
            Array.isArray(a.data.servers) &&
            (a.data.servers.includes(serverId) ||
              a.data.servers.includes(parseInt(serverId)))
        );
      }

      if (!owner) continue;
      data.push({
        serverId: serverId,
        owner: owner.file,
        email: billingEmailFor(owner.file, owner.data),
        storage: storage,
        accountId: owner.data.accountId,
      });
    } catch (e) {
      console.log("Error resolving owner for server " + serverId + ": " + e);
    }
  }
  return data;
}

// Mark the server ":freed" on the owner and on any linked account (same person,
// second login method) that also lists it. Leaving a linked entry unmarked
// points it at a folder that no longer exists, which surfaces as a bare
// "error 101" card instead of the expired-server card the owner gets.
function markServerFreed(entry) {
  // Required lazily to avoid a circular import (accountLinking pulls readJSON
  // from this module).
  const accountLinking = require("./accountLinking.js");
  const ownerName = entry.owner.replace(/\.json$/, "");
  const ownerAccount = readJSON(`accounts/${entry.owner}`);

  for (const file of accountLinking.getLinkedAccountFiles(ownerName, ownerAccount)) {
    const linkedAccount = readJSON(`accounts/${file}`);
    if (!Array.isArray(linkedAccount.servers)) continue;
    if (!linkedAccount.servers.includes(entry.serverId)) continue;

    linkedAccount.servers = linkedAccount.servers.filter(
      (server) => server !== entry.serverId
    );
    linkedAccount.servers.push(entry.serverId + ":freed");
    writeJSON(`accounts/${file}`, linkedAccount);
  }
}

function moveServerToTrashbin(entry) {
  const logLine =
    "server " + entry.serverId + " moved to trashbin. Subscription data: \n" +
    JSON.stringify(entry, null, 2) + "\n";

  if (!fs.existsSync("logs/trashbin.log")) fs.writeFileSync("logs/trashbin.log", "");
  fs.appendFileSync("logs/trashbin.log", logLine);
  if (!fs.existsSync("trashbin")) fs.mkdirSync("trashbin");

  const target = `trashbin/${entry.serverId}-${entry.owner.split(".json")[0]}`;
  try {
    if (fs.existsSync(`servers/${entry.serverId}`) && !fs.existsSync(target)) {
      fs.renameSync(`servers/${entry.serverId}`, target);

      // Sometimes an empty folder is left behind, so we delete it
      if (fs.existsSync(`servers/${entry.serverId}`)) {
        fs.rmSync(`servers/${entry.serverId}`, { recursive: true, force: true });
      }

      markServerFreed(entry);
    } else if (fs.existsSync(`servers/${entry.serverId}`)) {
      console.log("Deleting empty server folder " + entry.serverId);
      fs.rmSync(`servers/${entry.serverId}`, { recursive: true, force: true });
    }

    // The sftp container's bind mount pins the old folder inode, so FTP would
    // keep serving the binned (or emptied) directory until the next rebuild.
    // Lazy require: ftp.js imports from utils.js at top level.
    try {
      require("./ftp").startFtpServer();
    } catch (ftpError) {
      console.log("Error restarting FTP server after trashbin move: " + ftpError);
    }
  } catch (e) {
    console.log("Error moving server to trashbin " + entry.serverId);
    console.log(e);
  }
}

// Stop, and eventually bin, a server whose subscription has lapsed.
async function enforceSubscription(entry) {
  // undefined means Stripe never gave a usable answer (no customer record, or
  // the lookup failed). Never act on that — only on a confirmed empty list.
  if (entry.subscriptions == undefined) {
    console.log("No subscriptions found for " + entry.serverId);
    return;
  }

  try {
    if (readJSON(`servers/${entry.serverId}/server.json`).adminServer) {
      console.log("Skipping admin server " + entry.serverId);
      return;
    }
  } catch (e) {
    console.log("Error reading server.json for " + entry.serverId);
    console.log(e);
  }

  console.log("Checking server " + entry.serverId);
  let isActiveSubscription = false;
  let latestEndDate = 0;
  let latestStartDate = 0;
  // Stripe timestamps (and everything in subscriptions.json) are unix
  // SECONDS. These were compared against Date.now() milliseconds, so the
  // 24-hour "just started" check never fired and the 7-day grace period below
  // was always already over - a cancelled server was binned on the first sweep.
  let hasPausedSubscription = false;
  for (const sub of entry.subscriptions) {
    if (sub.status == "active" || sub.status == "trialing") {
      isActiveSubscription = true;
      break;
    }
    if (sub.status == "paused") hasPausedSubscription = true;
    // No ended_at yet (past_due, unpaid): the period end is the nearest thing
    // to when it lapsed - the same date info.js counts its reset date from.
    const endedAt = sub.ended_at || sub.current_period_end || 0;
    if (endedAt > latestEndDate) latestEndDate = endedAt;
    if (sub.start_date > latestStartDate) latestStartDate = sub.start_date;
  }

  // If the latest start date was within the past 24 hours, treat it as active:
  // subscriptions.json may simply not have caught up yet.
  if (latestStartDate * 1000 > Date.now() - 1000 * 60 * 60 * 24) {
    isActiveSubscription = true;
  }

  if (isActiveSubscription) {
    console.log("Server " + entry.serverId + " has an active subscription.");
    return;
  }

  // Without a trustworthy period end, do not stop or archive customer data.
  if (latestEndDate <= 0 && !hasPausedSubscription) {
    console.log("Skipping server " + entry.serverId + ": subscription end is unknown.");
    return;
  }

  // Covered by a free slot instead - see scripts/freeSlots.js. Lazy requires:
  // both modules import from this one.
  const ownerName = entry.owner.replace(/\.json$/, "");
  const groupFiles = require("./accountLinking.js").getLinkedAccountFiles(
    ownerName,
    readJSON(`accounts/${entry.owner}`)
  );
  if (require("./freeSlots.js").freeSlotCoveredServers(groupFiles).has(String(entry.serverId))) {
    console.log("Server " + entry.serverId + " is covered by a free slot.");
    return;
  }

  // A customer-paused subscription suspends service but is not a lapse: stop
  // the server and keep everything. Paused subscriptions have no end date, so
  // this must come before the grace-period logic that would otherwise bin the
  // server a week after the pause.
  if (hasPausedSubscription) {
    console.log("Server " + entry.serverId + " has a paused subscription; stopping and keeping its data.");
    // The sweep repeats daily; only log when it actually has something to stop.
    if (require("./mc.js").getState(entry.serverId) !== "false") {
      require("./customerEvents.js").record(entry.accountId, "expiry.stopped", { serverId: String(entry.serverId), reason: "subscription paused" });
    }
    if (require("./mc.js").markDeliberateStop) require("./mc.js").markDeliberateStop(entry.serverId, "paused");
    require("./mc.js").stopAsync(entry.serverId, () => {
      console.log("Server " + entry.serverId + " stopped.");
    });
    return;
  }

  console.log(
    "Stopping server " + entry.serverId + " due to no active subscriptions."
  );
  const f = require("./mc.js");
  if (f.getState(entry.serverId) !== "false") {
    require("./customerEvents.js").record(entry.accountId, "expiry.stopped", { serverId: String(entry.serverId), reason: "no active subscription" });
  }
  if (f.markDeliberateStop) f.markDeliberateStop(entry.serverId, "expiry");
  f.stopAsync(entry.serverId, () => {
    console.log("Server " + entry.serverId + " stopped.");
  });

  const timeToTrash = Date.now() - latestEndDate * 1000 > 1000 * 60 * 60 * 24 * 7;
  let newOwner = false;
  if (fs.existsSync(`servers/${entry.serverId}/server.json`)) {
    newOwner =
      readJSON(`servers/${entry.serverId}/server.json`).accountId !== entry.accountId;
  }
  console.log("New Owner? " + newOwner);
  console.log("Time to trash? " + timeToTrash);
  if (!timeToTrash || newOwner) return;

  console.log(
    "Checking Stripe subscriptions for " + entry.email +
    " before moving server " + entry.serverId
  );
  try {
    if (await hasActiveStripeSubscription(entry.email)) {
      console.log(
        "Found active subscription(s) for " + entry.email +
        ", skipping server " + entry.serverId
      );
      return;
    }
  } catch (e) {
    // Stripe unreachable — leave the server alone rather than binning it on
    // the strength of a failed call.
    console.log("Error checking Stripe subscriptions for " + entry.email);
    console.log(e);
    return;
  }

  console.log(
    "No active subscriptions found. Moving server " + entry.serverId + " to trashbin."
  );
  require("./customerEvents.js").record(entry.accountId, "expiry.trashed", { serverId: String(entry.serverId), reason: "subscription ended over 7 days ago" });
  moveServerToTrashbin(entry);
}

// Refresh one customer's rows in logs/subscriptions.json right after they pause
// or resume, instead of waiting for the daily sweep: a pause should stop the
// server now, and a resume should give it back now. Only Stripe's answer for
// this email is applied, and a failed lookup changes nothing.
async function syncSubscriptionsForEmail(email) {
  if (!email) return false;
  const subscriptions = await fetchSubscriptionsForEmail(email);
  if (subscriptions == null) return false;
  let log;
  try {
    log = JSON.parse(fs.readFileSync("logs/subscriptions.json", "utf8"));
  } catch (e) {
    return false;
  }
  if (!Array.isArray(log)) return false;
  const touched = log.filter((entry) => entry && entry.email === email);
  for (const entry of touched) entry.subscriptions = subscriptions;
  fs.writeFileSync("logs/subscriptions.json", JSON.stringify(log, null, 2));
  for (const entry of touched) await enforceSubscription(entry);
  return touched.length > 0;
}

async function checkSubscriptions() {
  try {
    const servers = fs.readdirSync("servers");
    //sort the folder alphanumerically for debugging purposes
    servers.sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
    );

    // Calculate all storage sizes in parallel
    const storageSizes = await Promise.all(
      servers.map((serverId) =>
        files.folderSizeRecursiveAsync("servers/" + serverId).catch((e) => {
          console.log("Error calculating storage for " + serverId + ":", e);
          return 0;
        })
      )
    );

    const data = resolveServerOwners(servers, storageSizes);

    // One Stripe round-trip per billing email rather than per server — linked
    // accounts and multi-server customers collapse into a single lookup.
    const byEmail = new Map();
    for (const entry of data) {
      if (!entry.email || byEmail.has(entry.email)) continue;
      console.log("Getting customer for " + entry.email);
      try {
        byEmail.set(entry.email, await fetchSubscriptionsForEmail(entry.email));
      } catch (e) {
        console.log("Error getting customer for " + entry.email);
        console.log(e);
        // null, not [] — an API failure must never read as "no subscriptions".
        byEmail.set(entry.email, null);
      }
    }
    for (const entry of data) {
      const subscriptions = byEmail.get(entry.email);
      if (subscriptions != null) entry.subscriptions = subscriptions;
    }

    fs.writeFileSync("logs/subscriptions.json", JSON.stringify(data, null, 2));
    console.log("Subscriptions checked and logged.");

    //stop any servers with no active subscriptions
    for (const entry of data) {
      await enforceSubscription(entry);
    }
    console.log("Subscription check complete.");
  } catch (e) {
    console.log("Error running subscription check:");
    console.log(e);
  }
}

const subdomainCleanup = require('./subdomainCleanup');

/**
 * Run periodic tasks including subscription checks and subdomain cleanup
 */
async function runPeriodicTasks() {
  console.log('Running periodic tasks...');

  try {
    // Awaited, so cleanup runs when the check has actually finished rather
    // than after a fixed delay that assumed how long it would take.
    await checkSubscriptions();

    // Run subdomain cleanup
    subdomainCleanup.cleanupInactiveSubdomains();
  } catch (error) {
    console.error('Error running periodic tasks:', error);
  } finally {
    // Schedule next run (every 24 hours)
    setTimeout(runPeriodicTasks, 1000 * 60 * 60 * 24);
  }
}


// Public panel hostname helpers. config.address can be a region host like
// eu-de-1.arthmc.xyz (used for SRV / some Cloudflare targets), but the panel
// itself is always served at {nodeName}.{apex} — e.g. eu-germany-1.arthmc.xyz.
// Joining nodeName onto the full address produced unresolvable hosts such as
// eu-germany-1.eu-de-1.arthmc.xyz (see agent impersonateLink userNode).
function panelApexDomain(address) {
  const parts = String(address || "arthmc.xyz").split(".").filter(Boolean);
  if (parts.length >= 2) return parts.slice(-2).join(".");
  return parts[0] || "arthmc.xyz";
}

function panelNodeHost(nodeName, address) {
  const apex = panelApexDomain(address);
  const name = String(nodeName || "quartz").trim();
  if (!name) return apex;
  if (name === apex || name.endsWith("." + apex)) return name;
  // Drop accidental region labels (eu-germany-1.eu-de-1 → eu-germany-1).
  const label = name.includes(".") ? name.split(".")[0] : name;
  return `${label}.${apex}`;
}

module.exports = { 
  getConfig, 
  readJSON, 
  writeJSON, 
  refreshPermissions, 
  hasAccess, 
  sanitizePath, 
  checkSubscriptions,
  syncSubscriptionsForEmail,
  runPeriodicTasks,
  panelApexDomain,
  panelNodeHost
};
