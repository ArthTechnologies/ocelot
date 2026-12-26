const express = require("express");
const router = express.Router();
const fs = require("fs");
const path = require("path");
const dns = require("dns");
const zlib = require("zlib");
const utils = require("../scripts/utils.js");
const readJSON = utils.readJSON;
const config = utils.getConfig();
const stripe = require("stripe")(config.stripeKey);
const mc = require("../scripts/mc.js");
const files = require("../scripts/files.js");
const ftp = require("../scripts/ftp.js");
const bootCheck = require("../scripts/bootCheck.js");
const accountLinking = require("../scripts/accountLinking.js");
const customerLog = require("../scripts/customerLog.js");
const pathTraversal = require("../scripts/security/pathtraversal.js");
const security = require("../scripts/security/rce.js");
const stripeScripts = require("../scripts/stripe.js");
const { createStripeHistory } = require("../scripts/stripeHistory.js");
const agentCatalog = require("../scripts/agentCatalog.js");
const agentActions = require("../scripts/agentActions.js");
const pkg = require("../package.json");
const { countCapacityServers } = require("../scripts/staffCloneSlots.js");

// Routes under here were originally local-automation-only (e.g. Claude Code
// running on the same host). They're now also reachable over the network by
// a caller presenting the same admin username/token headers routes/admin.js's
// verifyAdmin checks - that's what lets a separate frontend like the Resolve
// customer support app, or a standalone tool like the "god" desktop app,
// call them without shell access to this host. Loopback callers are still
// trusted outright with no credentials needed, same as before, since that's
// the same trust boundary the host's own shell already has.
function agentAuth(req, res, next) {
  const ip = req.socket.remoteAddress || req.ip || "";
  const isLoopback =
    ip === "127.0.0.1" ||
    ip === "::1" ||
    ip === "::ffff:127.0.0.1";

  if (isLoopback) {
    req.agentCaller = { local: true };
    return next();
  }

  const config = utils.getConfig();

  // Solo installs have exactly one operator and no adminAccess flag is ever
  // set (routes/admin.js's verifyAdmin bypasses the same check for the same
  // reason) - there's no concrete account to attach to the audit log below,
  // but that's true of every other /admin/* route in solo mode too.
  if (config.mode === "solo") {
    req.agentCaller = { local: false, accountFile: null, accountId: null };
    return next();
  }

  const usernameHeader = req.headers.username;
  const token = req.headers.token;

  // Each failure below is reported with a distinct `reason` - readJSON()
  // (scripts/utils.js) never throws, it returns {} on a missing/bad file,
  // so "account not found", "wrong token" and "not an admin" used to be
  // indistinguishable from outside (and from each other) behind one generic
  // 401. That made this impossible to debug remotely - splitting them out
  // costs nothing security-wise (never echoes the token itself) and turns
  // "credentials rejected, no idea why" into an actual answer.
  if (!usernameHeader || !token) {
    return res.status(401).json({
      error: "This route requires admin credentials (username/token headers) when called over the network",
      reason: "missing_headers",
    });
  }

  const account = readJSON(`accounts/${usernameHeader}.json`);
  if (!account || Object.keys(account).length === 0) {
    return res.status(401).json({
      error: "This route requires admin credentials (username/token headers) when called over the network",
      reason: "account_not_found",
      account: usernameHeader,
    });
  }
  if (token !== account.token) {
    return res.status(401).json({
      error: "This route requires admin credentials (username/token headers) when called over the network",
      reason: "token_mismatch",
      account: usernameHeader,
    });
  }
  if (account.adminAccess !== true) {
    return res.status(401).json({
      error: "This route requires admin credentials (username/token headers) when called over the network",
      reason: "not_admin",
      account: usernameHeader,
    });
  }

  req.agentCaller = { local: false, accountFile: usernameHeader, accountId: account.accountId || null };
  return next();
}

router.use(agentAuth);

// Lightweight audit trail: every one of these endpoints can read customer
// accounts, Stripe data or live server console output, so a non-local call
// (the admin-token-authenticated case) is worth a record of who asked for what.
// Deliberately skipped for loopback callers - that traffic is the existing
// local-agent use case and already as trusted as the host's own shell.
router.use((req, res, next) => {
  if (req.agentCaller && !req.agentCaller.local) {
    console.log(`[agent] ${req.agentCaller.accountFile} ${req.method} ${req.originalUrl}`);
  }
  next();
});

// Find the account JSON (and its filename/accountId) matching an email,
// accountId, or account file stem.
//
// `account` (and, as a fallback, `accountId`) may be the account file's stem -
// `{provider}:{identifier}`, e.g. "discord:6iq_" or "email:foo@bar.com". This
// is what an external caller like the Resolve support app actually holds: its
// own account id decodes to `{node}*{provider}:{username}`, NOT to the raw
// `data.accountId` UUID stored here, so matching only on UUID/email left every
// such lookup 404ing. A stem match is exact against the filename, so it can't
// collide with a UUID or an email lookup.
function findAccount({ email, accountId, account }) {
  if (!fs.existsSync("accounts")) return null;

  const bareEmail = email ? email.toLowerCase() : null;

  // Direct stem lookup first - no directory scan needed when we have it.
  for (const stem of [account, accountId]) {
    if (stem && /^[^/\\]+:[^/\\]+$/.test(stem) && fs.existsSync(`accounts/${stem}.json`)) {
      try {
        const data = readJSON(`accounts/${stem}.json`);
        if (data && Object.keys(data).length > 0) return { file: `${stem}.json`, data };
      } catch (err) {
        /* fall through to the scan */
      }
    }
  }

  const files = fs.readdirSync("accounts").filter((f) => f.endsWith(".json"));

  for (const file of files) {
    let data;
    try {
      data = readJSON(`accounts/${file}`);
    } catch (err) {
      continue;
    }

    const stem = file.replace(/\.json$/, "");
    if ((account && stem === account) || (accountId && stem === accountId)) {
      return { file, data };
    }

    if (accountId && data.accountId === accountId) {
      return { file, data };
    }

    if (bareEmail && data.email && data.email.toLowerCase() === bareEmail) {
      return { file, data };
    }
  }

  return null;
}

// Strips an account file down to fields safe to hand to an agent - never
// password/salt, and the token's presence rather than its value (a valid
// token is a live session credential, same reasoning as never logging the
// account object elsewhere in the codebase).
function toSafeAccount(file, data) {
  return {
    account: file.replace(/\.json$/, ""),
    accountId: data.accountId || null,
    email: data.email || null,
    type: data.type || null,
    servers: Array.isArray(data.servers) ? data.servers : [],
    freeServers: data.freeServers || 0,
    lastSignIn: data.lastSignIn || null,
    resetAttempts: data.resetAttempts || 0,
    adminAccess: data.adminAccess === true,
    hasToken: !!data.token,
  };
}

// ---------------------------------------------------------------------------
// Trashbin (freed/expired servers)
// ---------------------------------------------------------------------------
//
// A server whose subscription lapses is stopped, then - seven days later, per
// enforceSubscription() in scripts/utils.js - moved wholesale from
// servers/{id} to trashbin/{id}-{owner} rather than deleted. Nothing in this
// codebase purges trashbin/ automatically; the only thing that reads it back
// out today is the customer-facing restore flow (routes/server/restore.js).
// Every server-scoped /agent route below falls back to it, so a freed server
// exposes the same file/log/config data a live one does, right up until
// someone actually deletes the trashbin folder by hand. Runtime-only data
// (state, terminal output, FTP mount) still can't be recovered - that dies
// with the process regardless of what happens to its files.

// Every account file that still lists idStr, plain or ":freed".
function findClaimants(idStr) {
  if (!fs.existsSync("accounts")) return [];
  const claimants = [];
  for (const file of fs.readdirSync("accounts").filter((f) => f.endsWith(".json"))) {
    let data;
    try {
      data = readJSON(`accounts/${file}`);
    } catch (err) {
      continue;
    }
    const owns =
      Array.isArray(data.servers) &&
      data.servers.some((sv) => String(sv) === idStr || String(sv) === `${idStr}:freed`);
    if (owns) claimants.push({ file, name: file.replace(/\.json$/, ""), data });
  }
  return claimants;
}

// The trashbin archive for a freed/missing server id, if one still exists on
// disk. Same "{id}-{owner}" convention and linked-account widening as
// routes/server/restore.js's resolveGroup()+findArchives(), but starting from
// a bare id instead of an authenticated customer session - every /agent
// caller holds an id or an admin token, never a customer's own email/token
// headers. Deliberately an exact "{id}-{owner}" match only, same as
// restore.js, so a "-displaced-" or "-world-" archive (left behind by a
// conflict resolve or a "don't keep my old world" restore) is never picked up
// here.
function findTrashbinArchive(idStr) {
  const claimants = findClaimants(idStr);
  if (claimants.length === 0) return null;

  const ownerNames = new Set();
  for (const claimant of claimants) {
    ownerNames.add(claimant.name);
    for (const file of accountLinking.getLinkedAccountFiles(claimant.name, claimant.data)) {
      ownerNames.add(file.replace(/\.json$/, ""));
    }
  }

  const archives = [];
  for (const ownerName of ownerNames) {
    const archivePath = `trashbin/${idStr}-${ownerName}`;
    if (!fs.existsSync(archivePath)) continue;
    let mtime = 0;
    try {
      mtime = fs.statSync(archivePath).mtimeMs;
    } catch (err) {
      /* stat race - keep mtime 0, still usable as a single match */
    }
    archives.push({ path: archivePath, owner: ownerName, mtime });
  }
  // Newest first - an id reused across two logins can leave more than one.
  archives.sort((a, b) => b.mtime - a.mtime);
  return archives[0] || null;
}

// The on-disk root for a server id: its live folder if one exists, otherwise
// its trashbin archive if one does, otherwise null. Server-scoped routes
// below read through this instead of hardcoding servers/{id}.
function resolveServerRoot(id) {
  const idStr = String(id);
  const liveDir = `servers/${idStr}`;
  if (fs.existsSync(`${liveDir}/server.json`)) {
    return { dir: liveDir, trashed: false, owner: null, archivedAt: null };
  }
  const archive = findTrashbinArchive(idStr);
  if (!archive || !fs.existsSync(`${archive.path}/server.json`)) return null;
  return {
    dir: archive.path,
    trashed: true,
    owner: archive.owner,
    archivedAt: archive.mtime ? new Date(archive.mtime) : null,
  };
}

// Same helper, but always returns a usable base dir - servers/{id} when
// neither a live folder nor a trashbin archive was found, matching what
// fileExists/listDir/fileText already did before trashbin fallback existed
// (resolve the path, report exists:false; never 404 outright).
function serverBaseDir(id) {
  return resolveServerRoot(id) || { dir: `servers/${id}`, trashed: false, owner: null, archivedAt: null };
}

// Same logic as routes/server/restore.js's helpers of the same name - kept as
// a separate copy rather than imported, since restore.js is a router module
// built around an authenticated customer session, not a library.
function getLastModified(dir) {
  const logsDir = `${dir}/logs`;
  if (fs.existsSync(logsDir)) {
    const logs = fs
      .readdirSync(logsDir)
      .filter((f) => f !== "latest.log" && /^\d{4}-\d{2}-\d{2}/.test(f))
      .sort();
    if (logs.length) {
      const match = logs[logs.length - 1].match(/^(\d{4}-\d{2}-\d{2})/);
      if (match) return match[1];
    }
  }
  const worldPath = `${dir}/world`;
  if (fs.existsSync(worldPath)) {
    try {
      return fs.statSync(worldPath).mtime.toISOString().split("T")[0];
    } catch (err) {
      /* stat race - fall through to null */
    }
  }
  return null;
}

function getWarnings(dir) {
  const warnings = [];
  if (!fs.existsSync(`${dir}/world`)) warnings.push("missing_world");
  try {
    const hasJar = fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith(".jar"));
    if (!hasJar) warnings.push("missing_jar");
  } catch (err) {
    /* unreadable dir - jar presence unknown, not asserted missing */
  }
  if (!fs.existsSync(`${dir}/server.json`)) warnings.push("missing_server_json");
  return warnings;
}

function getPlayerCount(dir) {
  const usercachePath = `${dir}/usercache.json`;
  if (fs.existsSync(usercachePath)) {
    try {
      const cache = readJSON(usercachePath);
      return Array.isArray(cache) ? cache.length : 0;
    } catch (err) {
      /* fall through to playerdata count */
    }
  }
  const playerdataPath = `${dir}/world/playerdata`;
  if (fs.existsSync(playerdataPath)) {
    return fs.readdirSync(playerdataPath).filter((f) => f.endsWith(".dat") && !f.endsWith(".dat_old")).length;
  }
  return 0;
}

// Read-only snapshot of the customer server list and creation decisions.
// UI: "Server > Creation Failure Survey"
router.get("/server/:id/creationSurvey", async (req, res) => {
  try {
    const result = await require("../scripts/serverCreationSurvey.js").survey({
      id: req.params.id, accountName: req.query.account || "", config, stripe,
      inputs: { name: req.query.name, software: req.query.software, version: req.query.version },
    });
    res.json(result);
  } catch (error) {
    res.status(error.status || 503).json({ error: error.status ? error.message : "Survey evidence unavailable or invalid.", outcome: "unknown" });
  }
});

// Read-only Java/Bedrock reachability evidence for one server, gathered from
// this node itself (vantage: node-local - see the module header comment in
// scripts/joinabilityProbe.js for why that is NOT proof of public
// reachability). Never sends a login packet on either edition and never
// probes anything but this server's derived game port or known Bedrock offset on 127.0.0.1.
// UI: "Server > Joinability Survey"
router.get("/server/:id/joinabilitySurvey", async (req, res) => {
  try {
    const result = await require("../scripts/joinabilityProbe.js").survey({
      id: req.params.id,
      getState: (id) => mc.peekState(id),
    });
    if (result.error) return res.status(result.error === 'invalid_id' ? 400 : result.error === 'server_not_found' ? 404 : 503).json(result);
    res.json(result);
  } catch (error) {
    res.status(error.status || 503).json({ error: error.status ? error.message : "Joinability evidence unavailable.", outcome: "unknown" });
  }
});

// GET /agent/stripe/subscriptions?email=... or ?accountId=... or ?customerId=...
// UI: "Billing > Get Stripe Subscriptions" - a person's complete Stripe
// subscription history (active, cancelled, past_due, etc) across EVERY Stripe
// customer that shares their billing email, plus any customer id cached on the
// account or passed directly. Stripe creates a new customer per new checkout,
// so one person commonly has several; each is returned under `customers` with
// all its subscriptions (status=all, paged). Source: the Stripe API via
// scripts/stripeHistory.js; the email comes from the query or the account file.
// Read-only lookup.
router.get("/stripe/subscriptions", async (req, res) => {
  try {
    const { email, accountId, customerId, account: accountStem } = req.query;

    if (!email && !accountId && !customerId && !accountStem) {
      return res.status(400).json({ error: "Provide one of: email, accountId, customerId, account" });
    }

    let account = null;
    let searchEmail = email || null;
    const customerIds = customerId ? [customerId] : [];

    if (!customerId) {
      const found = findAccount({ email, accountId, account: accountStem });
      if (!found) {
        return res.status(404).json({ error: "No matching account found", reason: "account_not_found" });
      }
      account = found;
      if (found.data.stripeCustomerId) customerIds.push(found.data.stripeCustomerId);
      if (!searchEmail) searchEmail = found.data.email || null;
    }

    const history = await createStripeHistory(stripe).collect({ email: searchEmail, customerIds });

    if (history.customers.length === 0) {
      return res.status(404).json({ error: "No Stripe customer found for this account", emailSearched: searchEmail });
    }

    const subscriptions = history.customers.flatMap((c) => c.subscriptions);
    const primary = customerId || history.customers[history.customers.length - 1].customerId;
    res.json({
      // Kept for older callers: the newest customer (or the one asked for) and
      // every subscription of every customer in one list.
      customerId: primary,
      customerEmail: (history.customers.find((c) => c.customerId === primary) || {}).email || null,
      accountId: account ? account.data.accountId || null : null,
      account: account ? account.file.replace(/\.json$/, "") : null,
      subscriptions,
      emailSearched: searchEmail,
      customerCount: history.customers.length,
      customers: history.customers,
      incomplete: history.truncated,
      notes: history.notes,
    });
  } catch (err) {
    console.error("Error in /agent/stripe/subscriptions:", err);
    res.status(500).json({ error: "Failed to fetch subscriptions" });
  }
});

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

// GET /agent/account?email=...|accountId=...
// UI: "Account > Get Account Object" - a single account's core fields (id,
// email, login type, server list, plan/free-slot counts). Source:
// accounts/{type}:{identifier}.json.
router.get("/account", (req, res) => {
  const { email, accountId, account } = req.query;
  if (!email && !accountId && !account) {
    return res.status(400).json({ error: "Provide one of: email, accountId, account" });
  }
  const found = findAccount({ email, accountId, account });
  if (!found) {
    return res.status(404).json({ error: "No matching account found", reason: "account_not_found" });
  }
  res.json(toSafeAccount(found.file, found.data));
});

// GET /agent/account/linked?email=...|accountId=...
// UI: "Account > Get Linked Accounts" - every account file sharing the same
// billing email (the duplicate email/Discord/Google signup case). Source:
// scripts/accountLinking.js (findAccountsByEmail), reading across
// accounts/*.json.
router.get("/account/linked", (req, res) => {
  const { email, accountId, account } = req.query;
  if (!email && !accountId && !account) {
    return res.status(400).json({ error: "Provide one of: email, accountId, account" });
  }

  let targetEmail = email || null;
  if (!targetEmail) {
    const found = findAccount({ accountId, account });
    if (!found) {
      return res.status(404).json({ error: "No matching account found", reason: "account_not_found" });
    }
    targetEmail = found.data.email || null;
  }
  if (!targetEmail) {
    return res.status(404).json({ error: "Account has no billing email on file" });
  }

  const linked = accountLinking.findAccountsByEmail(targetEmail);
  res.json({
    email: targetEmail,
    accounts: linked.map((a) => toSafeAccount(a.file, a.data)),
  });
});

// GET /agent/account/logs?email=|accountId=|account=&linked=&event=&outcome=&since=&limit=&offset=
// UI: "Account > Get Customer Logs" - the per-account customer event log:
// attempts and outcomes (including failures) of server creation, server
// deletion/trashing and subscription changes, newest first. Source:
// logs/customerlogs/<accountId>.json written by scripts/customerLog.js.
// Secrets are redacted at write time. By default every account sharing the
// billing email is included (linked=false for just the one). An exact
// acc_... accountId whose account file was deleted still returns its log.
router.get("/account/logs", (req, res) => {
  const str = (v) => (typeof v === "string" && v ? v : undefined);
  const email = str(req.query.email);
  const accountId = str(req.query.accountId);
  const account = str(req.query.account);
  if (!email && !accountId && !account) {
    return res.status(400).json({ error: "Provide one of: email, accountId, account" });
  }
  const opts = {
    event: str(req.query.event),
    outcome: str(req.query.outcome),
    since: str(req.query.since),
    limit: str(req.query.limit),
    offset: str(req.query.offset),
  };
  const includeLinked = str(req.query.linked) !== "false";

  const found = findAccount({ email, accountId, account });
  if (!found) {
    // The account file may be gone (account deleted) while its log persists.
    if (accountId && customerLog.isValidAccountId(accountId) && !accountId.includes(":")) {
      const result = customerLog.read(accountId, opts);
      if (result.total > 0) {
        return res.json({ email: null, accounts: [{ account: null, accountFileMissing: true, ...result }] });
      }
    }
    return res.status(404).json({ error: "No matching account found", reason: "account_not_found" });
  }

  const stem = found.file.replace(/\.json$/, "");
  let files = [found.file];
  if (includeLinked) {
    files = accountLinking.getLinkedAccountFiles(stem, found.data);
  }
  // accountId is derived from only the first seven characters of the login
  // name, so two customers can share one. Count how many existing account
  // files claim each id: entries are always filtered to the requested account
  // file stem, and entries with no stem are shown only when the id is unique.
  const idCounts = {};
  for (const f of fs.existsSync("accounts") ? fs.readdirSync("accounts") : []) {
    if (!f.endsWith(".json")) continue;
    const id = readJSON(`accounts/${f}`).accountId;
    if (id) idCounts[id] = (idCounts[id] || 0) + 1;
  }
  const accounts = [];
  const seen = new Set();
  for (const file of files) {
    const data = file === found.file ? found.data : readJSON(`accounts/${file}`);
    const id = data && data.accountId;
    const fileStem = file.replace(/\.json$/, "");
    const entry = { account: fileStem, accountId: id || null };
    if (!id) {
      accounts.push({ ...entry, total: 0, returned: 0, entries: [], note: "account has no accountId, so no log is kept" });
      continue;
    }
    if (seen.has(id + "\u0000" + fileStem)) continue;
    seen.add(id + "\u0000" + fileStem);
    const shared = idCounts[id] > 1;
    accounts.push({
      ...entry,
      ...(shared ? { sharedAccountId: true, note: "another account on this node has the same accountId; only entries recorded for this account are shown" } : {}),
      ...customerLog.read(id, { ...opts, account: fileStem, includeUnattributed: !shared }),
    });
  }
  res.json({ email: found.data.email || null, linked: includeLinked, accounts });
});

// GET /agent/account/resetState?email=...|accountId=...
// UI: "Account > Get Reset State" - password-reset attempt count, whether a
// session token is currently set, and the Stripe customer's creation date
// (the value the self-service reset flow checks the client-supplied date
// against). Source: accounts/{type}:{identifier}.json for resetAttempts/
// token; the Stripe API (getCustomerCreationDate) for the creation date.
router.get("/account/resetState", async (req, res) => {
  const { email, accountId, account } = req.query;
  if (!email && !accountId && !account) {
    return res.status(400).json({ error: "Provide one of: email, accountId, account" });
  }
  const found = findAccount({ email, accountId, account });
  if (!found) {
    return res.status(404).json({ error: "No matching account found", reason: "account_not_found" });
  }

  let stripeCreatedAt = null;
  const lookupEmail = found.data.email || null;
  if (lookupEmail) {
    try {
      stripeCreatedAt = await stripeScripts.getCustomerCreationDate(lookupEmail);
    } catch (err) {
      console.error("Error fetching Stripe customer creation date in /agent/account/resetState:", err);
    }
  }

  res.json({
    account: found.file.replace(/\.json$/, ""),
    accountId: found.data.accountId || null,
    resetAttempts: found.data.resetAttempts || 0,
    resetAttemptsExhausted: (found.data.resetAttempts || 0) >= 5,
    hasToken: !!found.data.token,
    stripeCustomerCreatedAt: stripeCreatedAt,
  });
});

// GET /agent/account/impersonateLink?email=...|accountId=...
// UI: "Account > Get Admin Impersonate Link" - the Observer
// /admin-impersonate URL that signs an admin in as this account, built the
// same way the site's /lookup page and vega's lookupAccount() build it.
// Unlike every other route here this DOES return the account's session token
// (embedded in the URL) - that is the whole point of the link, so treat the
// response as a credential. Source: accounts/{type}:{identifier}.json; the
// node URL is {nodeName}.{apex(address)} via utils.panelNodeHost (so a
// region address like eu-de-1.arthmc.xyz still yields eu-germany-1.arthmc.xyz).
// Observer URL from config observerUrl (default https://servers.arthmc.xyz).
router.get("/account/impersonateLink", async (req, res) => {
  const { email, accountId, account } = req.query;
  if (!email && !accountId && !account) {
    return res.status(400).json({ error: "Provide one of: email, accountId, account" });
  }
  const found = findAccount({ email, accountId, account });
  if (!found) {
    return res.status(404).json({ error: "No matching account found", reason: "account_not_found" });
  }
  if (!found.data.token) {
    return res.status(404).json({
      error: "Account has no session token set, so there is nothing to impersonate with",
      reason: "no_token",
    });
  }

  const cfg = utils.getConfig();
  const nodeName = cfg.nodeName || "quartz";
  const address = cfg.address || "arthmc.xyz";
  // Use apex of address (eu-de-1.arthmc.xyz → arthmc.xyz) so region hosts are
  // not concatenated into an unresolvable panel URL.
  const nodeHost = utils.panelNodeHost(nodeName, address);
  const userNode = `https://${nodeHost}/`;
  const observerUrl = (cfg.observerUrl || "https://servers.arthmc.xyz").replace(/\/+$/, "");

  const stem = found.file.replace(/\.json$/, "");
  const accountEmail = found.data.email || "";
  const params = new URLSearchParams({
    token: found.data.token,
    accountId: found.data.accountId || stem,
    email: accountEmail,
    accountEmail: stem,
    name: accountEmail.split("@")[0],
    userNode,
  });

  console.log(`[agent] impersonate link issued for ${stem} to ${req.agentCaller.local ? "loopback" : req.agentCaller.accountFile}`);

  let userNodeResolves = null;
  try {
    await dns.promises.lookup(nodeHost);
    userNodeResolves = true;
  } catch (err) {
    userNodeResolves = false;
    console.warn(`[agent] impersonate userNode host does not resolve: ${nodeHost} (${err && err.code ? err.code : err})`);
  }

  res.json({
    account: stem,
    accountId: found.data.accountId || null,
    email: found.data.email || null,
    userNode,
    userNodeResolves,
    url: `${observerUrl}/admin-impersonate?${params.toString()}`,
  });
});

// GET /agent/account/servers?email=...|accountId=...
// UI: "Account > Get Owned Servers" - the servers an account references,
// cross-checked against each server's own recorded owner for mismatches. A
// freed id with no live folder falls back to its trashbin archive (see the
// Trashbin section above) - `missing: true` alone means gone from
// servers/{id}, check `trashed` before concluding the data itself is gone.
// Source: accounts/{type}:{identifier}.json ("servers" array) joined against
// servers/{id}/server.json ("accountId"), or trashbin/{id}-{owner}/server.json
// when the live folder is absent.
router.get("/account/servers", (req, res) => {
  const { email, accountId, account } = req.query;
  if (!email && !accountId && !account) {
    return res.status(400).json({ error: "Provide one of: email, accountId, account" });
  }
  const found = findAccount({ email, accountId, account });
  if (!found) {
    return res.status(404).json({ error: "No matching account found", reason: "account_not_found" });
  }

  const servers = [];
  const serverIds = Array.isArray(found.data.servers) ? found.data.servers : [];
  for (const serverId of serverIds) {
    const idStr = String(serverId).split(":")[0]; // strip ":freed" suffix
    const jsonPath = `servers/${idStr}/server.json`;
    if (!fs.existsSync(jsonPath)) {
      const archive = findTrashbinArchive(idStr);
      if (archive && fs.existsSync(`${archive.path}/server.json`)) {
        try {
          const s = readJSON(`${archive.path}/server.json`);
          servers.push({
            id: serverId,
            missing: true,
            trashed: true,
            archivedAt: archive.mtime ? new Date(archive.mtime) : null,
            name: s.name || null,
            software: s.software || null,
            version: s.version || null,
            accountId: s.accountId || null,
            ownerMismatch: s.accountId && s.accountId !== found.data.accountId,
          });
          continue;
        } catch (err) {
          /* archive folder exists but server.json is unreadable - fall through */
        }
      }
      servers.push({ id: serverId, missing: true, trashed: false });
      continue;
    }
    try {
      const s = readJSON(jsonPath);
      servers.push({
        id: serverId,
        name: s.name || null,
        software: s.software || null,
        version: s.version || null,
        state: mc.getState(idStr),
        accountId: s.accountId || null,
        ownerMismatch: s.accountId && s.accountId !== found.data.accountId,
      });
    } catch (err) {
      servers.push({ id: serverId, missing: true, error: String(err) });
    }
  }

  res.json({ account: found.file.replace(/\.json$/, ""), servers });
});

// GET /agent/account/byServer?serverId=2
// UI: "Account > Get Account By Server" - the owning account for a server id.
// Resolved from servers/:id/server.json's own accountId, falling back first
// to trashbin/{id}-{owner}/server.json when the live folder is gone (see the
// Trashbin section above), then to a scan of accounts/*.json "servers"
// arrays. Lets a ticket that only names a server still reach its account,
// without the caller having to hold (or correctly format) an account id, and
// keeps working after the server has been freed. Source:
// servers/:id/server.json (or trashbin/{id}-{owner}/server.json) +
// accounts/*.json.
router.get("/account/byServer", (req, res) => {
  const serverId = req.query.serverId;
  if (!pathTraversal.isSafePathSegment(serverId)) {
    return res.status(400).json({ error: "Provide serverId" });
  }
  const idStr = String(serverId);
  const jsonPath = `servers/${idStr}/server.json`;

  let s;
  let trashed = false;
  let archivedAt = null;
  if (fs.existsSync(jsonPath)) {
    s = readJSON(jsonPath);
  } else {
    const archive = findTrashbinArchive(idStr);
    if (archive && fs.existsSync(`${archive.path}/server.json`)) {
      s = readJSON(`${archive.path}/server.json`);
      trashed = true;
      archivedAt = archive.mtime ? new Date(archive.mtime) : null;
    } else {
      return res.status(404).json({ error: "Server not found", reason: "server_not_found" });
    }
  }

  let found = s.accountId ? findAccount({ accountId: s.accountId }) : null;
  if (!found && fs.existsSync("accounts")) {
    for (const file of fs.readdirSync("accounts").filter((f) => f.endsWith(".json"))) {
      let data;
      try {
        data = readJSON(`accounts/${file}`);
      } catch (err) {
        continue;
      }
      const owns =
        Array.isArray(data.servers) && data.servers.some((sv) => String(sv).split(":")[0] === idStr);
      if (owns) {
        found = { file, data };
        break;
      }
    }
  }
  if (!found) {
    return res.status(404).json({ error: "No account owns this server", reason: "account_not_found" });
  }

  res.json({
    server: { id: idStr, name: s.name || null, accountIdOnServer: s.accountId || null, trashed, archivedAt },
    account: toSafeAccount(found.file, found.data),
    ownerMismatch: !!(s.accountId && found.data.accountId && s.accountId !== found.data.accountId),
  });
});

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

// Backups use the same admin authentication and audit trail as other agent reads.
// Do not reuse getBackupSlots(): it returns a live file-access credential.
const backupInspection = require("../scripts/backupInspection.js");
function backupRead(read) {
  return async (req, res) => {
    try {
      res.json(await read(req));
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      console.error("[agent] backup inspection failed:", error.code || "unknown");
      res.status(500).json({ error: "Unable to inspect backups on this node" });
    }
  };
}
router.get("/server/:id/backups", backupRead(req => backupInspection.inventory(req.params.id, req.query)));
router.get("/server/:id/backups/:timestamp/contents", backupRead(req => backupInspection.contents(req.params.id, req.params.timestamp, req.query)));
router.get("/server/:id/backups/progress", backupRead(req => ({ id: req.params.id, progress: backupInspection.progress(req.params.id),
  history: "In-memory only; cleared on restart and shortly after success. Null does not prove no backup ran." })));

// GET /agent/server/:id/state
// UI: "Server > Get State" - current run state (e.g. running/stopped).
// Source: in-memory state in scripts/mc.js, set at runtime rather than
// persisted to a file.
router.get("/server/:id/state", (req, res) => {
  res.json({ id: req.params.id, state: mc.getState(req.params.id) });
});

// UI: "Server > Restart and Storage Evidence"
router.get("/server/:id/restartSurvey", async (req, res) => {
  try {
    const result = await require("../scripts/serverRestartSurvey.js").survey({ id:req.params.id, mc, config, diagnostics:require("../scripts/diagnostics.js") });
    if (result.error) return res.status(result.error === 'invalid_id' ? 400 : result.error === 'server_not_found' ? 404 : 503).json(result);
    res.json(result);
  } catch (_) { res.status(503).json({ error:'survey_unavailable' }); }
});

// GET /agent/server/:id/lastExit
// UI: "Server > Get Last Exit Info" - how the process last exited (signal /
// exit code), including whether it looks like an OOM kill. Source: in-memory
// lastExitInfo in scripts/mc.js, set from the Node child_process "exit"
// event.
router.get("/server/:id/lastExit", (req, res) => {
  res.json({ id: req.params.id, lastExit: mc.getLastExitInfo(req.params.id) });
});

// GET /agent/server/:id/terminalTail?chars=4000
// UI: "Server > Get Terminal Tail" - the last N characters of raw console
// output. Source: in-memory terminalOutput in scripts/mc.js, fed by the
// server process's stdout.
router.get("/server/:id/terminalTail", (req, res) => {
  const chars = parseInt(req.query.chars) || 4000;
  res.json({ id: req.params.id, tail: mc.getTerminalTail(req.params.id, chars) });
});

// GET /agent/server/:id/console?chars=4000
// UI: "Server > Get Console Stream" - the same console output, run through
// the same simplification the panel's terminal view uses. Source:
// scripts/mc.js terminal output plus servers/:id/server.json for the
// software type. Deliberately does NOT call mc.readTerminal() directly -
// that function advances a shared read cursor other consumers rely on, so
// this re-simplifies a tail instead of consuming it.
router.get("/server/:id/console", (req, res) => {
  const id = req.params.id;
  const jsonPath = `servers/${id}/server.json`;
  if (!fs.existsSync(jsonPath)) {
    return res.status(404).json({ error: "Server not found" });
  }
  const chars = parseInt(req.query.chars) || 4000;
  const server = readJSON(jsonPath);
  const tail = mc.getTerminalTail(id, chars);
  res.json({ id, console: files.simplifyTerminal(tail, server.software) });
});

// GET /agent/server/:id/config
// UI: "Server > Get Server Config" - software, version, RAM/CPU allocation,
// loader, special plugins/datapacks, plus "leftoverSignals": on-disk traces
// of a *previous* server software (Bukkit/Paper/Spigot config files, a
// non-empty plugins/ dir, extra world/datapacks folders, stray loader jars)
// and any Paper version_history.json. A server switched between stacks
// (Paper -> NeoForge, etc) very often keeps booting against the old stack's
// files, which is a common silent cause of startup failure - surfacing it
// here saves a round of manual file poking. Falls back to its trashbin
// archive when the live folder is gone (see the Trashbin section above).
// Source: servers/:id/server.json (or trashbin/{id}-{owner}/server.json)
// plus lightweight fs.existsSync/readdirSync checks under that same directory.
router.get("/server/:id/config", (req, res) => {
  const id = req.params.id;
  const resolved = resolveServerRoot(id);
  if (!resolved) {
    return res.status(404).json({ error: "Server not found" });
  }
  const base = resolved.dir;
  const s = readJSON(`${base}/server.json`);

  const has = (rel) => fs.existsSync(`${base}/${rel}`);
  const listSafe = (rel, filter) => {
    try {
      const out = fs.readdirSync(`${base}/${rel}`);
      return filter ? out.filter(filter) : out;
    } catch (err) {
      return [];
    }
  };
  const leftoverSignals = {
    bukkitConfigs: [
      "bukkit.yml",
      "spigot.yml",
      "paper.yml",
      "paper-global.yml",
      "paper-world-defaults.yml",
      "commands.yml",
      "help.yml",
      "permissions.yml",
    ].filter(has),
    pluginJars: listSafe("plugins", (f) => f.endsWith(".jar")),
    worldDatapacks: listSafe("world/datapacks"),
    strayLoaderJars: listSafe(
      "",
      (f) => /\.jar$/i.test(f) && /(forge|neoforge|fabric)/i.test(f) && f !== "server.jar"
    ),
  };
  let paperVersionHistory = null;
  try {
    const vh = readJSON(`${base}/version_history.json`);
    if (vh && vh.currentVersion) paperVersionHistory = vh.currentVersion;
  } catch (err) {
    /* not a Paper-family server, or no history file */
  }

  res.json({
    id,
    trashed: resolved.trashed,
    name: s.name || null,
    software: s.software || null,
    version: s.version || null,
    state: mc.getState(id),
    ramOverrideGB: s.ramOverrideGB ?? null,
    cpuCoresOverride: s.cpuCoresOverride ?? null,
    specialPlugins: s.specialPlugins || [],
    specialDatapacks: s.specialDatapacks || [],
    accountId: s.accountId || null,
    subdomain: s.subdomain || null,
    adminServer: s.adminServer === true,
    modpackCheck: s.modpackCheck === true,
    leftoverSignals,
    paperVersionHistory,
  });
});

// GET /agent/server/:id/loaderBuild
// UI: "Server > Get Loader Build Info" - which Forge/NeoForge build the
// launch command would pick for this server, and whether it actually has the
// unix_args.txt file the launch line points at. Falls back to its trashbin
// archive when the live folder is gone (see the Trashbin section above).
// Source: filesystem listing of {server root}/libraries/net/
// {minecraftforge/forge,neoforged/neoforge}, via the same
// pickLoaderBuild()/usesLoaderArgFile() logic scripts/mc.js uses at launch
// time.
router.get("/server/:id/loaderBuild", (req, res) => {
  const id = req.params.id;
  const resolved = resolveServerRoot(id);
  if (!resolved) {
    return res.status(404).json({ error: "Server not found" });
  }
  const base = resolved.dir;
  const s = readJSON(`${base}/server.json`);
  const software = (s.software || "").toLowerCase();
  const loaderDirs = {
    forge: "minecraftforge/forge",
    neoforge: "neoforged/neoforge",
  };
  const loaderDir = loaderDirs[software];
  if (!loaderDir) {
    return res.status(400).json({ error: `Server software "${s.software}" has no loader build directory` });
  }
  const libDir = `${base}/libraries/net/${loaderDir}`;
  let builds = [];
  try {
    builds = fs
      .readdirSync(libDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({
        build: entry.name,
        hasArgFile: fs.existsSync(`${libDir}/${entry.name}/unix_args.txt`),
      }));
  } catch (err) {
    // libDir missing entirely - report as no builds rather than erroring
  }

  res.json({
    id,
    trashed: resolved.trashed,
    software: s.software,
    version: s.version,
    usesLoaderArgFile: mc.usesLoaderArgFile(String(s.version || "")),
    pickedBuild: mc.pickLoaderBuild(libDir, String(s.version || "")) || null,
    builds,
  });
});

// GET /agent/server/:id/fileExists?path=logs/2026-06-28-9.log.gz
// UI: "Server > Get File Existence" - whether a specific path under a
// server's folder exists on disk (e.g. a log file a customer references),
// plus its size/modified time. Falls back to its trashbin archive when the
// live folder is gone (see the Trashbin section above). Source: filesystem
// check under the resolved server root, path-traversal-checked via
// scripts/security/pathtraversal.js.
router.get("/server/:id/fileExists", (req, res) => {
  const id = req.params.id;
  const rawPath = req.query.path;
  if (!rawPath) return res.status(400).json({ error: "Provide path" });

  const base = serverBaseDir(id);
  const resolved = pathTraversal.resolveWithin(base.dir, rawPath);
  if (!resolved) return res.status(400).json({ error: "Invalid path" });

  if (!fs.existsSync(resolved)) {
    return res.json({ id, path: rawPath, exists: false, trashed: base.trashed });
  }
  const stat = fs.statSync(resolved);
  res.json({
    id,
    path: rawPath,
    exists: true,
    trashed: base.trashed,
    isDirectory: stat.isDirectory(),
    size: stat.size,
    modifiedAt: stat.mtime,
  });
});

// GET /agent/server/:id/listDir?path=world/datapacks
// UI: "Server > List Directory" - the immediate entries (name, type, size,
// mtime) of one directory under a server's folder, non-recursive, capped at
// 500 entries. Lets an agent see what is actually on disk - leftover config
// from a previous server software, datapack folders, mods, crash reports -
// without a dedicated route per location. `path` defaults to the server root.
// Falls back to its trashbin archive when the live folder is gone (see the
// Trashbin section above). Source: filesystem listing under the resolved
// server root, path-traversal-checked via scripts/security/pathtraversal.js.
router.get("/server/:id/listDir", (req, res) => {
  const id = req.params.id;
  const rawPath = typeof req.query.path === "string" ? req.query.path : "";
  const base = serverBaseDir(id);

  const resolved = pathTraversal.resolveWithin(base.dir, rawPath, { allowRoot: true });
  if (!resolved) return res.status(400).json({ error: "Invalid path" });
  if (!fs.existsSync(resolved)) return res.json({ id, path: rawPath || ".", exists: false, trashed: base.trashed });

  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    return res.status(400).json({ error: "Path is a file, not a directory - use fileExists or fileText" });
  }

  let entries;
  try {
    entries = fs
      .readdirSync(resolved, { withFileTypes: true })
      .slice(0, 500)
      .map((e) => {
        const entry = { name: e.name, type: e.isDirectory() ? "dir" : "file", size: null, modifiedAt: null };
        try {
          const st = fs.statSync(`${resolved}/${e.name}`);
          entry.size = st.isDirectory() ? null : st.size;
          entry.modifiedAt = st.mtime;
        } catch (err) {
          /* broken symlink or race - leave size/mtime null */
        }
        return entry;
      });
  } catch (err) {
    return res.status(500).json({ error: "Failed to read directory" });
  }

  res.json({ id, path: rawPath || ".", exists: true, trashed: base.trashed, entryCount: entries.length, truncated: entries.length === 500, entries });
});

// GET /agent/server/:id/fileText?path=logs/latest.log&maxBytes=20000
// UI: "Server > Read Text File" - a bounded slice of one plain-text config or
// log file under a server's folder. Only text-shaped extensions are allowed
// (.log .txt .properties .yml .yaml .json .mcmeta .toml .cfg .conf .ini .sh
// .bat) plus gzipped rotated logs (.log.gz - the older logs/2026-09-20-1.log.gz
// files Minecraft leaves next to latest.log); anything else is refused. A
// .log.gz is decompressed in memory and sliced exactly like a plain file, so
// totalBytes/returnedBytes/truncatedStart describe the DECOMPRESSED text
// (compressed: true and compressedBytes are added for those). Archives over
// 8MB compressed, or that inflate past 32MB, are refused rather than read.
// When the content is larger than maxBytes the LAST maxBytes are returned
// (truncatedStart: true) so a log tail is the default. maxBytes defaults to
// 20000, hard cap 200000. Falls back to its trashbin archive when the live
// folder is gone (see the Trashbin section above). Source: filesystem read
// under the resolved server root, path-traversal-checked via
// scripts/security/pathtraversal.js.
const GZ_MAX_COMPRESSED_BYTES = 8 * 1024 * 1024;
const GZ_MAX_INFLATED_BYTES = 32 * 1024 * 1024;
router.get("/server/:id/fileText", (req, res) => {
  const id = req.params.id;
  const rawPath = req.query.path;
  if (!rawPath) return res.status(400).json({ error: "Provide path" });

  const base = serverBaseDir(id);
  const resolved = pathTraversal.resolveWithin(base.dir, rawPath);
  if (!resolved) return res.status(400).json({ error: "Invalid path" });

  const ALLOWED = /\.(log|txt|properties|ya?ml|json|mcmeta|toml|cfg|conf|ini|sh|bat)$|\.log\.gz$/i;
  if (!ALLOWED.test(resolved)) {
    return res.status(400).json({ error: "Only plain-text config/log files (or .log.gz archived logs) can be read through this route" });
  }

  if (!fs.existsSync(resolved)) return res.json({ id, path: rawPath, exists: false, trashed: base.trashed });
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) return res.status(400).json({ error: "Path is a directory - use listDir" });

  let maxBytes = parseInt(req.query.maxBytes) || 20000;
  if (!Number.isFinite(maxBytes) || maxBytes < 1) maxBytes = 20000;
  if (maxBytes > 200000) maxBytes = 200000;

  if (/\.gz$/i.test(resolved)) {
    if (stat.size > GZ_MAX_COMPRESSED_BYTES) {
      return res.status(413).json({ error: `Archive is ${stat.size} bytes compressed, over the ${GZ_MAX_COMPRESSED_BYTES} byte limit` });
    }
    let inflated;
    try {
      inflated = zlib.gunzipSync(fs.readFileSync(resolved), { maxOutputLength: GZ_MAX_INFLATED_BYTES });
    } catch (err) {
      const tooBig = err && err.code === "ERR_BUFFER_TOO_LARGE";
      return res.status(tooBig ? 413 : 422).json({ error: tooBig ? "Archive inflates past the size limit" : "Not a valid gzip file" });
    }
    const start = inflated.length > maxBytes ? inflated.length - maxBytes : 0;
    return res.json({
      id,
      path: rawPath,
      exists: true,
      trashed: base.trashed,
      compressed: true,
      compressedBytes: stat.size,
      totalBytes: inflated.length,
      returnedBytes: inflated.length - start,
      truncatedStart: start > 0,
      modifiedAt: stat.mtime,
      content: inflated.subarray(start).toString("utf-8"),
    });
  }

  const readLen = Math.min(stat.size, maxBytes);
  const start = stat.size > maxBytes ? stat.size - maxBytes : 0;
  const buf = Buffer.alloc(readLen);
  const fd = fs.openSync(resolved, "r");
  try {
    fs.readSync(fd, buf, 0, readLen, start);
  } finally {
    fs.closeSync(fd);
  }

  res.json({
    id,
    path: rawPath,
    exists: true,
    trashed: base.trashed,
    totalBytes: stat.size,
    returnedBytes: readLen,
    truncatedStart: start > 0,
    modifiedAt: stat.mtime,
    content: buf.toString("utf-8"),
  });
});

// GET /agent/server/:id/logScan?lines=80
// UI: "Server > Scan Latest Log" - the tail of logs/latest.log (last `lines`
// lines, default 80, cap 400), plus every line in the last ~1MB of it that
// looks like an error / fatal / stacktrace frame / "can't proceed" / "failed
// to" (capped at 120), plus the name+mtime of the newest crash report.
// Purpose-built for "why won't this server start". Falls back to its
// trashbin archive when the live folder is gone (see the Trashbin section
// above). Source: {server root}/logs/latest.log and
// {server root}/crash-reports/.
router.get("/server/:id/logScan", (req, res) => {
  const id = req.params.id;
  const resolvedRoot = resolveServerRoot(id);
  if (!resolvedRoot) {
    return res.status(404).json({ error: "Server not found" });
  }
  const base = resolvedRoot.dir;

  let tailLines = parseInt(req.query.lines) || 80;
  if (!Number.isFinite(tailLines) || tailLines < 1) tailLines = 80;
  if (tailLines > 400) tailLines = 400;

  const logPath = `${base}/logs/latest.log`;
  let logExists = false;
  let logModifiedAt = null;
  let tail = [];
  let notable = [];

  if (fs.existsSync(logPath)) {
    logExists = true;
    const stat = fs.statSync(logPath);
    logModifiedAt = stat.mtime;
    const cap = 1024 * 1024;
    const start = stat.size > cap ? stat.size - cap : 0;
    const buf = Buffer.alloc(stat.size - start);
    const fd = fs.openSync(logPath, "r");
    try {
      fs.readSync(fd, buf, 0, buf.length, start);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString("utf-8").split(/\r?\n/);
    tail = lines.slice(-tailLines);
    const re = /(ERROR|FATAL|SEVERE|Exception|Caused by:|\bat [\w.$]+\(|can't proceed|Failed to |Missing (data pack|metadata)|Could not |Unable to |crash report)/i;
    notable = lines.filter((l) => re.test(l)).slice(-120);
  }

  let newestCrashReport = null;
  const crashDir = `${base}/crash-reports`;
  if (fs.existsSync(crashDir)) {
    try {
      const reports = fs
        .readdirSync(crashDir)
        .filter((f) => f.endsWith(".txt"))
        .map((f) => ({ name: f, modifiedAt: fs.statSync(`${crashDir}/${f}`).mtime }))
        .sort((a, b) => b.modifiedAt - a.modifiedAt);
      newestCrashReport = reports[0] || null;
    } catch (err) {
      /* unreadable crash-reports dir - leave null */
    }
  }

  res.json({ id, trashed: resolvedRoot.trashed, logExists, logModifiedAt, tailLineCount: tail.length, tail, notableCount: notable.length, notable, newestCrashReport });
});

// GET /agent/server/:id/trashInfo
// UI: "Server > Get Trashed Server Diagnostics" - world size, player count,
// last-modified date and integrity warnings for a server, resolved the same
// live-then-trashbin way as the routes above (see the Trashbin section at the
// top of this file). Purpose-built for a freed server: everything here is
// read straight off whatever trashbin/{id}-{owner} still holds, using the
// same warning/last-modified/player-count logic
// routes/server/restore.js's restore-plan UI already computes for the
// customer-facing restore flow. Source: servers/:id/... or
// trashbin/{id}-{owner}/..., resolved via resolveServerRoot() above.
// GET /agent/server/:id/bootCheck/progress
// UI: "Server > Get Boot Check Progress" - the outcome of a "did this server
// actually start" watch job in flight (or just finished) for this server id,
// started by the "server.verifyBoot" agent action. `status` is "running"
// until the watch settles, then "done" with `outcome` filled in - `online`
// (it came up), `crashed` (started and then stopped again, with the raw
// exit info and an OOM-kill guess), `never_started` (never even entered a
// starting state), or `timed_out`. 404 once nothing was ever started for
// this id, or its 15-minute retention window has passed. Source:
// scripts/bootCheck.js's in-memory job map (server.verifyBoot's own state,
// not shared with anything customer-facing - there is no equivalent panel
// feature this mirrors, unlike the restore progress route above).
router.get("/server/:id/bootCheck/progress", (req, res) => {
  const rawId = String(req.params.id);
  bootCheck.pruneJobs();
  const job = bootCheck.jobs.get(rawId);
  if (!job) {
    return res.status(404).json({ error: "No boot check in progress for this server.", reason: "no_active_job" });
  }
  res.json(bootCheck.publicJob(job));
});

// The panel's staff-clone engine (scripts/staffClone.js), required lazily: the
// engine reaches mc.js and the modpack checker, and this router is loaded early.
function staffClones() {
  return require("../scripts/staffClone.js").getDefault();
}

// GET /agent/clones
// UI: "Clone > List Staff Clones" - every staff clone slot on this node: free,
// copying, ready (with where it came from and its current run state) or
// unavailable, plus the slot range, the size/RAM/concurrency limits and any
// configuration problem that stops clones being made. A "ready" clone is a
// normal server for every other read tool (use its cloneId as the server id).
// Source: scripts/staffClone.js - servers/{id}/server.json for the clone's own
// `clone` block, the in-memory job map, and logs/staffClones.json for jobs that
// finished (or were cut off by a restart).
// UI: "Clone > Get Observer Access Link" - navigation only, no credentials.
router.get("/server/:id/clone/link", (req, res) => {
  require("../scripts/staffCloneAccess.js").createCloneAccess(utils, mc).link(req, res);
});

router.get("/clones", (req, res) => {
  res.json(staffClones().list());
});

// GET /agent/server/:id/clone/progress
// UI: "Clone > Get Clone Progress" - the clone job for this staff slot: status
// (running, done, failed, interrupted), phase (scanning, copying, finalizing),
// byte/file progress, and once finished the result: how consistent the copy is
// (a copy of a running source is NOT a consistent snapshot), files that changed
// while being copied, everything skipped and why. :id is the cloneId that
// clone_server returned. 404 when no job was ever recorded for this id.
// Source: scripts/staffClone.js (in-memory job, else logs/staffClones.json).
router.get("/server/:id/clone/progress", (req, res) => {
  const rawId = String(req.params.id);
  if (!/^\d{1,9}$/.test(rawId)) return res.status(400).json({ error: "id must be a numeric clone id.", reason: "bad_id" });
  const job = staffClones().getJob(rawId);
  if (!job) {
    return res.status(404).json({ error: "No clone job is recorded for this id.", reason: "no_clone_job" });
  }
  res.json(job);
});

router.get("/server/:id/trashInfo", async (req, res) => {
  const id = req.params.id;
  const resolved = resolveServerRoot(id);
  if (!resolved) {
    return res.status(404).json({ error: "Server not found, live or trashed", reason: "server_not_found" });
  }

  const base = resolved.dir;
  const s = readJSON(`${base}/server.json`);

  const worldPath = `${base}/world`;
  let worldSizeBytes = 0;
  if (fs.existsSync(worldPath)) {
    try {
      worldSizeBytes = await files.folderSizeRecursiveAsync(worldPath);
    } catch (err) {
      /* leave 0 on a read error mid-scan */
    }
  }

  const countFolder = (folder) => {
    const p = `${base}/${folder}`;
    if (!fs.existsSync(p)) return 0;
    try {
      return fs.readdirSync(p).filter((f) => !f.startsWith(".")).length;
    } catch (err) {
      return 0;
    }
  };

  res.json({
    id,
    trashed: resolved.trashed,
    owner: resolved.owner,
    archivedAt: resolved.archivedAt,
    name: s.name || null,
    software: s.software || null,
    version: s.version || null,
    accountId: s.accountId || null,
    lastModified: getLastModified(base),
    warnings: getWarnings(base),
    playerCount: getPlayerCount(base),
    worldSizeBytes,
    modCount: countFolder("mods"),
    pluginCount: countFolder("plugins"),
  });
});

// ---------------------------------------------------------------------------
// Server > Restore
// ---------------------------------------------------------------------------
//
// Read-only visibility into the SAME restore flow routes/server/restore.js
// runs when a customer clicks "Restore" on their expired-server page - these
// two routes call its exported buildRestorePlan()/restoreJobs directly
// rather than re-deriving the logic a second time, so an agent's answer here
// can never drift from what the panel itself would actually do. See
// "Restoring an Expired Server" in CLAUDE.md for the full nuance list (slot
// reassignment when the original id is taken, the conflict/archive/missing/
// live/not_owned taxonomy, past_due not counting as paid, world data moved
// aside rather than deleted) - all of it applies unchanged here.
const restoreLib = require("./server/restore.js");

// GET /agent/server/:id/restore/plan?account=|email=|accountId=
// UI: "Server > Get Restore Plan" - whether this server can be restored right
// now, and how. Reports `kind` (archive: recoverable from trashbin / live:
// nothing to do / conflict: both a live server AND a trashbin archive exist
// for this id, needs a human to pick one / missing: no archive and no live
// server, a restore would create a fresh empty one / not_owned: this id
// isn't on the account or any of its linked accounts), `canRestore` plus
// `blockers` (why not - e.g. a conflict needing manual resolution first, no
// active subscription, a payment stuck processing, no free slot anywhere on
// this node) vs. merely `warnings` (restorable, but with a caveat - e.g. its
// original slot is taken so it will land on a DIFFERENT slot id and its IP
// will change, or a subdomain tied to the old slot will need re-claiming),
// and the `slot`/`subscription` detail behind that verdict. This is a read
// of the exact plan the "server.restore" agent action (scripts/
// agentActions.js) and the customer-facing restore button both act on - it
// does not reserve a slot or move any files, and the answer can go stale the
// moment another restore or a new signup claims the slot this reported free
// (the action re-checks under a lock at the moment it actually claims one).
// Resolved across the WHOLE linked-account group owning this id, same as
// every other trashbin-aware route above - the archive is named after
// whichever login actually owned the server, which may not be the account
// passed in. Source: routes/server/restore.js's buildRestorePlan().
router.get("/server/:id/restore/plan", async (req, res) => {
  const { email, accountId, account } = req.query;
  if (!email && !accountId && !account) {
    return res.status(400).json({ error: "Provide one of: email, accountId, account" });
  }
  const found = findAccount({ email, accountId, account });
  if (!found) {
    return res.status(404).json({ error: "No matching account found", reason: "account_not_found" });
  }

  const rawId = String(req.params.id);
  if (!/^\d+$/.test(rawId)) {
    return res.status(400).json({ error: "Server id must be numeric" });
  }

  try {
    const stem = found.file.replace(/\.json$/, "");
    const plan = await restoreLib.buildRestorePlan(stem, found.data, rawId);
    restoreLib.pruneJobs();
    const running = restoreLib.restoreJobs.get(rawId);
    res.json({
      ...restoreLib.publicPlan(plan),
      activeJob: running && running.status === "running" ? restoreLib.publicJob(running) : null,
    });
  } catch (err) {
    console.error(`Error building restore plan for server ${rawId} via /agent:`, err);
    res.status(500).json({ error: "Couldn't work out how to restore this server." });
  }
});

// GET /agent/server/:id/restore/progress
// UI: "Server > Get Restore Job Progress" - the step-by-step status (verify,
// subscription, slot, data, world, account, access, billing, finalize) of a
// restore job in flight for this server id, whichever side started it - the
// "server.restore" agent action or the customer clicking Restore in the
// panel - since both read and write the exact same in-memory job map. Each
// step is pending/running/done/skipped/failed/cancelled, with a plain-
// language `detail` once it settles (e.g. "Original slot was taken -
// assigned slot #50032"). 404 once nothing is running for this id or the
// job's 15-minute retention window has passed - a finished job is not
// history to replay, the same reasoning the customer-facing progress
// endpoint uses. Source: routes/server/restore.js's in-memory restoreJobs
// map.
router.get("/server/:id/restore/progress", (req, res) => {
  const rawId = String(req.params.id);
  restoreLib.pruneJobs();
  const job = restoreLib.restoreJobs.get(rawId);
  if (!job) {
    return res.status(404).json({ error: "No restore in progress for this server.", reason: "no_active_job" });
  }
  res.json(restoreLib.publicJob(job));
});

// ---------------------------------------------------------------------------
// Modpack / install
// ---------------------------------------------------------------------------

// GET /agent/server/:id/modpack/status
// UI: "Modpack > Get Download Status" - whether a modpack download is
// currently active or has settled. Source: in-memory download-state tracking
// in scripts/mc.js, keyed by server id.
router.get("/server/:id/modpack/status", (req, res) => {
  const id = req.params.id;
  res.json({
    id,
    active: mc.isModpackDownloadActive(id),
    settled: mc.isModpackDownloadSettled(id),
  });
});

// GET /agent/server/:id/modpack/progress
// UI: "Modpack > Get Download Progress" - per-mod and archive download
// progress counters. Source: in-memory progress state in scripts/mc.js
// (getDownloadProgress, getArchiveDownloadProgress).
router.get("/server/:id/modpack/progress", (req, res) => {
  const id = req.params.id;
  res.json({
    id,
    mods: mc.getDownloadProgress(id),
    archive: mc.getArchiveDownloadProgress(id),
  });
});

// GET /agent/server/:id/modpack/modFilterStats
// UI: "Modpack > Get Mod Filter Stats" - expected vs. installed vs.
// client-side-removed vs. conflict-disabled mod counts from the last
// install. Source: in-memory modFilterStats in scripts/mc.js, which reflects
// the actual contents of servers/:id/mods/ after install.
router.get("/server/:id/modpack/modFilterStats", (req, res) => {
  res.json({ id: req.params.id, stats: mc.getModFilterStats(req.params.id) });
});

// GET /agent/server/:id/modpack/manualMods
// UI: "Modpack > Get Pending Manual Mods" - mods CurseForge blocked from
// third-party download that are waiting on a customer upload before the
// server can boot. Source: in-memory manual-mod-hold state in
// scripts/mc.js, cross-referenced against assets/clientsidemodids.txt.
router.get("/server/:id/modpack/manualMods", (req, res) => {
  res.json({ id: req.params.id, pending: mc.getPendingManualMods(req.params.id) });
});

// GET /agent/modpack/installerJar?loader=neoforge&version=1.21.1
// UI: "Modpack > Get Installer Jar Availability" - whether the shared loader
// installer jar for a given loader+version exists in the panel's own asset
// pool (as opposed to something the customer's pack is missing). Source:
// assets/jars/ directory listing.
router.get("/modpack/installerJar", (req, res) => {
  const { loader, version } = req.query;
  if (!pathTraversal.isSafePathSegment(loader) || !pathTraversal.isSafePathSegment(version)) {
    return res.status(400).json({ error: "Provide loader and version" });
  }
  let jars = [];
  try {
    jars = fs.readdirSync("assets/jars").filter(
      (f) => f === `${loader}-${version}.jar` || f.startsWith(`${loader}-${version}-`)
    );
  } catch (err) {
    // assets/jars missing entirely - report as unavailable rather than erroring
  }
  res.json({ loader, version, available: jars.length > 0, matches: jars });
});

// GET /agent/modpack/checks?status=&platform=&projectId=&loader=&gameVersion=&limit=
// UI: "Modpack > Get Automated Check Results" - the results of the scheduled
// modpack-checker sweep (see "Automated Modpack Checks" in CLAUDE.md): the
// most-downloaded Forge modpacks, booted weekly on a throwaway reserved slot
// per pack, with whether each one actually reached an online state. Answers
// "is this modpack known-broken (or known-good) independent of anything this
// customer did" - the same question the admin dashboard's Modpack Checker
// modal answers, read straight from the same log rather than a second copy
// of the logic. `running`+`progress` report a sweep currently in flight (one
// spans up to 60 packs across up to four game versions and can take hours,
// so "23/60, currently checking X" is the only useful answer mid-run).
//
// Every filter is optional and purely narrows what's returned - none of them
// change what was actually checked. Passing BOTH platform and projectId
// returns that one pack's full record, including its consoleTail (the raw
// boot output that explains a failure) and firstFailure (the reason an
// early, likely-transient first attempt failed, before a retry either fixed
// it or confirmed it). Without that pair, consoleTail is stripped from every
// entry by default - each one can be sizeable, and a summary listing across
// (up to) 60 packs would otherwise be huge for no benefit; look up the one
// pack you care about for the detail instead. Source:
// scripts/modpackChecker.js's readLog()/isRunning()/getProgress(), the exact
// functions GET /admin/modpack-checks itself calls.
router.get("/modpack/checks", (req, res) => {
  const modpackChecker = require("../scripts/modpackChecker.js");
  const { status, platform, projectId, loader, gameVersion } = req.query;

  let limit = parseInt(req.query.limit);
  if (!Number.isFinite(limit) || limit < 1) limit = 100;
  if (limit > 500) limit = 500;

  let data;
  try {
    data = modpackChecker.readLog();
  } catch (err) {
    console.error("Error reading modpack checks via /agent:", err);
    return res.status(500).json({ error: "Failed to read modpack checks" });
  }

  const wantsOnePack = !!(platform && projectId);

  let results = Array.isArray(data.results) ? data.results : [];
  if (status) results = results.filter((r) => r.status === status);
  if (platform) results = results.filter((r) => r.platform === platform);
  if (projectId) results = results.filter((r) => String(r.projectId) === String(projectId));
  if (loader) results = results.filter((r) => r.loader === loader);
  if (gameVersion) results = results.filter((r) => r.gameVersion === gameVersion);

  const totalMatched = results.length;
  // A single recheck's `diagnostics` can run to hundreds of KB (install trace,
  // timeline, slot snapshot) - only the one-pack lookup carries it.
  results = results
    .slice(0, limit)
    .map((r) => (wantsOnePack ? r : { ...r, consoleTail: undefined, diagnostics: undefined, attemptHistory: undefined }));

  res.json({
    lastRun: data.lastRun || null,
    gameVersion: data.gameVersion || modpackChecker.GAME_VERSION,
    gameVersions: data.gameVersions || null,
    running: modpackChecker.isRunning(),
    progress: modpackChecker.isRunning() ? modpackChecker.getProgress() : null,
    forgeGameVersions: modpackChecker.FORGE_GAME_VERSIONS,
    resultCount: totalMatched,
    truncated: totalMatched > results.length,
    results,
  });
});

// GET /agent/modpack/checkOne?platform=cf&projectId=887839&gameVersion=1.20.1&loader=forge&name=&slug=
// UI: "Modpack > Run Single Check" - the same on-demand recheck the admin
// dashboard's "recheck" button runs (routes/admin.js POST /modpack-checks/run-one),
// just reachable over /agent. Boots exactly one pack on the node's single
// reserved recheck slot and records a MUCH richer result than the weekly
// sweep does for this one pack - see checkOneModpack/runAttempt in
// scripts/modpackChecker.js: a full (20000-char) consoleTail captured on
// every outcome (not just failures), a `diagnostics` object with per-phase
// timings (prepare/download/boot) and the raw in-flight download-progress
// snapshot (total/completed/failed/inFlight/failedMods, each failed mod with
// its own reason - rate limited, author blocked the download, a bad file...),
// the last exit code/signal and an OOM guess, and (if it needed a retry)
// `attemptHistory` carrying the same detail for attempt 1 too. This is what
// turns a generic "didn't finish downloading within 6 minutes" into "0 of
// 187 mods ever completed, all still in-flight" (the download path itself is
// broken) versus "182 of 187 completed, 5 failed with 429 Too Many Requests"
// (rate-limited, not dead).
//
// Fire-and-forget, same as the admin route: this only starts the job and
// answers immediately (409 if one is already running - this node has a
// single recheck slot, shared with the weekly sweep's `running` flag). Poll
// GET /agent/modpack/checkOne/progress while it's in flight, then read the
// finished result back with GET /agent/modpack/checks (pass platform +
// projectId + gameVersion for the full record, consoleTail included) once
// `running` goes false - checkOneModpack writes its result into the exact
// same logs/modpackChecks.json the weekly sweep does, upserted by
// platform+projectId+gameVersion. Read-only towards customers: the slot this
// uses is never a customer server, and nothing here can touch one. Source:
// scripts/modpackChecker.js's checkOneModpack(), the exact function the
// admin "recheck" button calls.
router.get("/modpack/checkOne", (req, res) => {
  const modpackChecker = require("../scripts/modpackChecker.js");
  const { platform, projectId, gameVersion, loader, name, slug } = req.query;

  if (!platform || projectId === undefined || projectId === null || projectId === "" || !gameVersion) {
    return res.status(400).json({ error: "Provide platform, projectId and gameVersion" });
  }
  if (modpackChecker.isRunning()) {
    return res.status(409).json({ error: "A modpack check is already running.", reason: "already_running" });
  }

  modpackChecker
    .checkOneModpack({ platform, projectId, gameVersion, loader, name, slug })
    .catch((err) => console.error(`[agent] modpack checkOne for ${platform}:${projectId} (${gameVersion}) failed:`, err.message));

  res.json({ started: true, platform, projectId, gameVersion });
});

// GET /agent/modpack/checkOne/progress
// UI: "Modpack > Get Single Check Progress" - whether a check started via
// checkOne (or the admin recheck button, or the weekly sweep - they share
// one `running` flag and slot) is in flight right now, plus the same
// `progress` shape (phase, currentPacks, counts) the admin dashboard polls
// during a batch run. `running: false` means nothing is in flight - the
// result itself has already landed in logs/modpackChecks.json; read it with
// GET /agent/modpack/checks. Source: scripts/modpackChecker.js's
// isRunning()/getProgress(), the exact functions GET /admin/modpack-checks
// itself calls.
router.get("/modpack/checkOne/progress", (req, res) => {
  const modpackChecker = require("../scripts/modpackChecker.js");
  const running = modpackChecker.isRunning();
  res.json({
    running,
    progress: running ? modpackChecker.getProgress() : null,
    // Mid-run view of a single recheck: current phase, a fresh sample of the
    // slot, the recent timeline, the tail of the install trace and any
    // unhandled errors so far. null for a weekly sweep or when idle.
    live: running ? modpackChecker.getLiveDiagnostics() : null,
  });
});

// ---------------------------------------------------------------------------
// Infrastructure
// ---------------------------------------------------------------------------

// UI: "Node > Quartz Instance Status"
router.get("/node/instance-status", (req, res) => {
  try {
    const report = require("../scripts/nodeInstanceStatus.js").survey();
    // Same calculation as the dashboard's GET /info/capacity; agentNumServers is the (different) get_node_capacity count.
    report.capacity = require("../scripts/nodeCapacityStatus.js").survey({ config, fsModule: fs, readJSON: utils.readJSON, agentCount: countCapacityServers });
    res.json(report);
  }
  catch (_) { res.status(503).json({error:"instance_status_unavailable"}); }
});

// UI: "Node > Survey Port Usage" - bounded read-only port evidence.
router.get("/node/port-survey", async (req, res) => {
  try {
    let checkerSlots = null;
    try { checkerSlots = require("../scripts/modpackChecker.js").checkServerIds(); } catch { /* report unknown */ }
    const report = await require("../scripts/portSurvey.js").survey({
      config, getState: mc.peekState, checkerSlots, offset: req.query.offset, limit: req.query.limit,
    });
    res.json(report);
  } catch {
    res.status(500).json({ error: "port_survey_failed", partial: true });
  }
});

// UI: "Node > Get Player Counts" - fresh, bounded status-ping counts.
router.get("/node/player-counts", async (req, res) => {
  try {
    res.json(await require("../scripts/nodePlayerCounts.js").survey({ getState: mc.peekState, offset: req.query.offset }));
  } catch (err) {
    if (err.message === "invalid_offset") return res.status(400).json({ error: "invalid_offset" });
    res.status(503).json({ error: "player_counts_unavailable" });
  }
});

// GET /agent/node/capacity
// UI: "Node > Get Capacity" - max vs. current server count on this node.
// Source: assets/data.json, refreshed against a live count of the servers/
// directory (same figures GET /node/ already reports to Observer).
router.get("/node/capacity", (req, res) => {
  res.json({
    maxServers: config.maxServers,
    // Staff clones are not customer capacity (see staffCloneSlots.countCapacityServers).
    numServers: countCapacityServers(fs),
  });
});

// Node > Get Health Status is not implemented - there is currently no
// heartbeat/health data recorded anywhere for a node (routes/node.js has no
// concept of "is this node up"), so there is nothing to read yet. Would need
// new instrumentation (a heartbeat write from each node, polled centrally)
// before this could be a real endpoint.

// ---------------------------------------------------------------------------
// Geyser
// ---------------------------------------------------------------------------

// GET /agent/geyser/compat?software=paper&version=1.21.1
// UI: "Geyser > Get Compatibility Log" - the software/version/build verdict
// matrix scripts/geyserCompat.js learns from real boots (whether a Paper or
// Spigot server's console said Geyser started or failed to enable), node-
// level rather than scoped to any one server. Source: logs/geyserCompat.json
// at the panel root, read directly (missing/unreadable -> {}, same as the
// auth-free GET /info/geyser this node already exposes to customers). With
// no filters, returns that whole log. With both software and version given,
// also includes `lookup` - the exact {build, status} shape GET /info/geyser
// returns for today's installed Geyser build (build: null, status:
// "unknown" when nothing has booted that combination with the current
// build yet) - via scripts/geyserCompat.js's own createGeyserCompat().lookup().
router.get("/geyser/compat", (req, res) => {
  let log;
  try {
    log = fs.existsSync("logs/geyserCompat.json")
      ? JSON.parse(fs.readFileSync("logs/geyserCompat.json", "utf8"))
      : {};
  } catch (err) {
    log = {};
  }

  const result = { log, probes: require("../scripts/geyserProbe.js").getDefault().list() };
  const { software, version } = req.query;
  if (software && version) {
    const geyserCompat = require("../scripts/geyserCompat.js").createGeyserCompat();
    result.lookup = geyserCompat.lookup(String(software), String(version));
  }
  res.json(result);
});

// UI: "Server > SFTP Connection Survey"
router.get("/server/:id/sftpSurvey", async (req, res) => {
  try {
    const result = await require("../scripts/sftpSurvey.js").survey({ id:req.params.id, accountName:req.query.account || "", config, ftp });
    if (result.error) return res.status(400).json(result);
    res.json(result);
  } catch (_) { res.status(503).json({ status:'survey_unavailable' }); }
});

// ---------------------------------------------------------------------------
// FTP
// ---------------------------------------------------------------------------

// GET /agent/server/:id/ftp/mountStatus
// UI: "FTP > Get Mount Status" - whether a server's folder currently exists
// on disk vs. whether it's present in the FTP container's live mount list,
// so a stale/empty bind mount (folder didn't exist yet at the last FTP
// container rebuild) can be told apart from "never mounted." Source:
// filesystem check of servers/:id/server.json, cross-referenced against the
// in-memory mount list scripts/ftp.js builds on each startFtpServer() call.
router.get("/server/:id/ftp/mountStatus", (req, res) => {
  const id = req.params.id;
  const folderExists = fs.existsSync(`servers/${id}/server.json`);
  const mounted = ftp.isServerMounted(id);
  res.json({
    id,
    folderExists,
    mounted,
    // Folder exists now but wasn't there at the last FTP rebuild - the live
    // container likely has a stale empty bind mount and needs a restart.
    likelyStaleMount: folderExists && !mounted,
  });
});

// GET /agent/server/:id/ftp/keyStatus
// UI: "FTP > Get Access Key Status" - whether a server currently has a live
// FTP access key (never the key value itself). Source: in-memory
// fileAccessKeys in scripts/security/rce.js.
router.get("/server/:id/ftp/keyStatus", (req, res) => {
  const id = req.params.id;
  let hasKey = true;
  try {
    security.getFileAccessKey(id);
  } catch (err) {
    hasKey = false;
  }
  res.json({ id, hasKey });
});

// ---------------------------------------------------------------------------
// Code
// ---------------------------------------------------------------------------
//
// The panel's own source, not customer data - deliberately scoped away from
// servers/ and accounts/, which have their own routes and their own reasons
// to stay narrow (path-traversal-checked, extension-filtered, size-capped).
// This exists so an agent working on the panel itself can find where
// something lives and read it without shell access to the host, the same
// motivation that created every other /agent route.

// The exact set of .js files these two routes will show or read: run.js and
// setup.js at the project root, plus everything under routes/ and scripts/
// (both walked recursively, since routes/server/ and scripts/security/ are
// subdirectories). Shared between /code/layout (which lists this set) and
// /code/file (which refuses to read anything outside it).
const CODE_TOP_LEVEL_FILES = ["run.js", "setup.js"];
const CODE_DIRS = ["routes", "scripts"];

function walkCodeDir(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return; // dir missing - report as empty rather than erroring
  }
  for (const entry of entries) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      walkCodeDir(rel, out);
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      let stat;
      try {
        stat = fs.statSync(rel);
      } catch (err) {
        continue; // broken symlink or race
      }
      out.push({ path: rel, size: stat.size, modifiedAt: stat.mtime });
    }
  }
}

function listCodeFiles() {
  const topLevel = [];
  for (const name of CODE_TOP_LEVEL_FILES) {
    if (!fs.existsSync(name)) continue;
    const stat = fs.statSync(name);
    topLevel.push({ path: name, size: stat.size, modifiedAt: stat.mtime });
  }
  const routesFiles = [];
  const scriptsFiles = [];
  walkCodeDir("routes", routesFiles);
  walkCodeDir("scripts", scriptsFiles);
  routesFiles.sort((a, b) => a.path.localeCompare(b.path));
  scriptsFiles.sort((a, b) => a.path.localeCompare(b.path));
  return { topLevel, routes: routesFiles, scripts: scriptsFiles };
}

// Resolves a caller-supplied path to one of the files listCodeFiles() would
// report, or null. Path-traversal-checked via pathTraversal.resolveWithin
// against the project root (".", i.e. process.cwd() - every other route in
// this file already reads relative to it), then additionally required to
// fall under routes/ or scripts/, or be exactly run.js/setup.js - a plain
// containment check alone would still let this route read config.txt or
// accounts/*.json, which is exactly the customer data and secrets this route
// exists to stay clear of.
function resolveCodeFile(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.endsWith(".js")) return null;
  const resolved = pathTraversal.resolveWithin(".", rawPath);
  if (!resolved) return null;
  const rel = path.relative(path.resolve("."), resolved).split(path.sep).join("/");
  const allowed =
    CODE_TOP_LEVEL_FILES.includes(rel) || CODE_DIRS.some((dir) => rel.startsWith(`${dir}/`));
  return allowed ? resolved : null;
}

// GET /agent/code/layout
// UI: "Code > Get File Layout" - every .js file under routes/ and scripts/
// (recursively, so routes/server/*.js and scripts/security/*.js are
// included), plus the top-level entry scripts (run.js, setup.js), each with
// its size and modified time. A map of the panel's own source for an agent
// to orient itself in before asking for a specific file. Source: filesystem
// listing of the quartz project directory.
router.get("/code/layout", (req, res) => {
  res.json(listCodeFiles());
});

// GET /agent/code/file?path=routes/agent.js&offset=0&maxBytes=100000
// UI: "Code > Get Source File" - the raw source of one .js file from the
// same set /code/layout enumerates (run.js, setup.js, or anything under
// routes/ or scripts/) - never servers/ or accounts/, which stay behind
// their own routes. maxBytes defaults to 100000 and caps at 300000, which
// comfortably fits even the largest file in the project (scripts/mc.js, the
// biggest at ~114KB); offset pages through anything larger. Source:
// filesystem read, path-traversal- and allowlist-checked via
// resolveCodeFile() above.
router.get("/code/file", (req, res) => {
  const rawPath = req.query.path;
  if (!rawPath) return res.status(400).json({ error: "Provide path" });

  const resolved = resolveCodeFile(rawPath);
  if (!resolved) {
    return res.status(400).json({
      error: "path must be a .js file under routes/ or scripts/, or run.js/setup.js at the project root",
    });
  }
  if (!fs.existsSync(resolved)) return res.json({ path: rawPath, exists: false });

  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) return res.status(400).json({ error: "Path is a directory, not a file" });

  let maxBytes = parseInt(req.query.maxBytes) || 100000;
  if (!Number.isFinite(maxBytes) || maxBytes < 1) maxBytes = 100000;
  if (maxBytes > 300000) maxBytes = 300000;

  let offset = parseInt(req.query.offset) || 0;
  if (!Number.isFinite(offset) || offset < 0) offset = 0;
  if (offset > stat.size) offset = stat.size;

  const readLen = Math.min(stat.size - offset, maxBytes);
  const buf = Buffer.alloc(readLen);
  const fd = fs.openSync(resolved, "r");
  try {
    fs.readSync(fd, buf, 0, readLen, offset);
  } finally {
    fs.closeSync(fd);
  }

  res.json({
    path: rawPath,
    exists: true,
    totalBytes: stat.size,
    offset,
    returnedBytes: readLen,
    truncated: offset + readLen < stat.size,
    modifiedAt: stat.mtime,
    content: buf.toString("utf-8"),
  });
});

// GET /agent/catalog
// UI: "Node > Get Agent Catalog" - every read-only capability THIS node
// exposes, as machine-readable descriptors (id, category, path, which params
// go in the path and which in the query).
//
// This exists because "what can an ocelot node do" is a per-node question.
// us-dallas-1, -2 and -3 do not upgrade together, so a consumer that hardcodes
// the list is describing whichever node the author happened to be looking at.
// vega did exactly that and ended up advertising sixteen functions no node has
// ever implemented. Discovery replaces the copy: ask the node.
//
// Deliberately outside the /mcp tool list - an MCP client already gets this
// from tools/list, and a tool that returns the tool list is a loop nobody
// needs. It is here for plain HTTP consumers.
//
// Source: scripts/agentCatalog.js, the same module routes/mcp.js builds its
// tools from, so the catalog can never describe a tool set the node doesn't
// actually serve.
router.get("/catalog", (req, res) => {
  const functions = agentCatalog.descriptors();
  res.json({
    node: config.nodeName || null,
    quartzVersion: pkg.version || null,
    generatedAt: new Date().toISOString(),
    count: functions.length,
    functions,
  });
});

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
//
// The only routes under /agent that change anything. Everything above is a
// read, and that stays the default: these three exist behind a closed verb
// list (scripts/agentActions.js) rather than as a general write proxy.
//
// The flow is deliberately two-step. A caller asks /preflight what a verb
// would do to a specific target right now, shows that to a human, and only
// then calls /run. Nothing forces a caller to preflight first - /run does its
// own check - but the answer is what makes an approval meaningful, since
// "restart server 50001" and "restart server 50001, which is live with eight
// players on it" are different decisions.
//
// Deliberately NOT MCP tools, with one carve-out. An MCP client is a model
// deciding on its own what to call; a write belongs behind a person. vega's
// MCP server can only record a proposal for a human to approve, and the
// approval - a human pressing a button in vega - is what reaches /run. Verbs
// marked lowRisk in scripts/agentActions.js (currently only server.start) are
// the exception: routes/mcp.js exposes them as tools that go through the same
// agentActions.runAction() this route uses.

// GET /agent/actions
// Every verb this node will accept, with what each one does and needs.
router.get("/actions", (req, res) => {
  res.json({
    node: config.nodeName || null,
    quartzVersion: pkg.version || null,
    count: agentActions.descriptors().length,
    actions: agentActions.descriptors(),
  });
});

// POST /agent/actions/:verb/preflight  { ...params }
// What this verb would do to this target, right now - or why it refuses.
// Changes nothing.
router.post("/actions/:verb/preflight", async (req, res) => {
  const action = agentActions.get(req.params.verb);
  if (!action) {
    return res.status(404).json({ error: `No such action "${req.params.verb}".`, reason: "unknown_action" });
  }

  const args = req.body || {};
  const missing = agentActions.missingParams(action, args);
  if (missing.length) {
    return res.status(400).json({ error: `Missing required parameter(s): ${missing.join(", ")}`, reason: "missing_params" });
  }

  try {
    const result = await action.preflight(args);
    // A refusal is a successful answer to "would this work" - 200 with
    // ok:false, not an error status. The caller asked a question and got one.
    return res.json({ verb: req.params.verb, title: action.title, ...result });
  } catch (err) {
    console.error(`[agent] preflight for ${req.params.verb} threw:`, err);
    return res.status(500).json({ error: "The preflight check itself failed.", reason: "preflight_error" });
  }
});

// POST /agent/actions/:verb/run  { ...params }
// Actually do it. Preflights again first and refuses on the same terms, so a
// target that changed between the approval and the click (server started,
// account already reset) stops here rather than acting on a stale picture.
router.post("/actions/:verb/run", async (req, res) => {
  const who = req.agentCaller && req.agentCaller.accountFile ? req.agentCaller.accountFile : "local";
  const context = require("../scripts/nodeRefreshAction.js").responseContext(res);
  const { status, body } = await agentActions.runAction(req.params.verb, req.body, who, context);
  return res.status(status).json(body);
});

module.exports = router;
// routes/mcp.js applies the same gate to the MCP endpoint that fronts these
// routes, so the two paths can't drift into different answers about who is
// allowed to ask.
module.exports.agentAuth = agentAuth;
