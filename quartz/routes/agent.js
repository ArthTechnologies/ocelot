const express = require("express");
const router = express.Router();
const fs = require("fs");
const utils = require("../scripts/utils.js");
const readJSON = utils.readJSON;
const config = utils.getConfig();
const stripe = require("stripe")(config.stripeKey);
const mc = require("../scripts/mc.js");
const files = require("../scripts/files.js");
const ftp = require("../scripts/ftp.js");
const accountLinking = require("../scripts/accountLinking.js");
const pathTraversal = require("../scripts/security/pathtraversal.js");
const security = require("../scripts/security/rce.js");
const stripeScripts = require("../scripts/stripe.js");
const backups = require("../scripts/backups.js");
const schedules = require("../scripts/schedules.js");
const os = require("os");
const { execFile } = require("child_process");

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

// GET /agent/stripe/subscriptions?email=... or ?accountId=... or ?customerId=...
// UI: "Billing > Get Stripe Subscriptions" - a customer's Stripe subscription
// history/status (active, cancelled, past_due, etc). Source: the Stripe API
// (stripe.subscriptions.list), resolved via the account's stripeCustomerId in
// accounts/{type}:{identifier}.json when no customerId is given directly.
// Read-only lookup of a customer's Stripe subscriptions.
router.get("/stripe/subscriptions", async (req, res) => {
  try {
    const { email, accountId, customerId, account: accountStem } = req.query;

    if (!email && !accountId && !customerId && !accountStem) {
      return res.status(400).json({ error: "Provide one of: email, accountId, customerId, account" });
    }

    let stripeCustomerId = customerId || null;
    let account = null;

    if (!stripeCustomerId) {
      const found = findAccount({ email, accountId, account: accountStem });
      if (!found) {
        return res.status(404).json({ error: "No matching account found", reason: "account_not_found" });
      }
      account = found;
      stripeCustomerId = found.data.stripeCustomerId || null;
    }

    if (!stripeCustomerId && email) {
      const customers = await stripe.customers.list({ email, limit: 1 });
      if (customers.data.length > 0) stripeCustomerId = customers.data[0].id;
    }

    if (!stripeCustomerId) {
      return res.status(404).json({ error: "No Stripe customer found for this account" });
    }

    const customer = await stripe.customers.retrieve(stripeCustomerId);
    const subscriptions = await stripe.subscriptions.list({
      customer: stripeCustomerId,
      status: "all",
      limit: 100,
    });

    const subs = subscriptions.data.map((sub) => ({
      id: sub.id,
      status: sub.status,
      created: sub.created,
      currentPeriodStart: sub.current_period_start,
      currentPeriodEnd: sub.current_period_end,
      cancelAtPeriodEnd: sub.cancel_at_period_end,
      cancelAt: sub.cancel_at,
      canceledAt: sub.canceled_at,
      endedAt: sub.ended_at,
      cancellationReason:
        sub.cancellation_details?.comment || sub.cancellation_details?.feedback || null,
      items: sub.items.data.map((item) => ({
        priceId: item.price?.id || null,
        productId: item.price?.product || null,
        quantity: item.quantity,
        interval: item.price?.recurring?.interval || null,
        intervalCount: item.price?.recurring?.interval_count || null,
        unitAmount: item.price?.unit_amount ?? null,
        currency: item.price?.currency || null,
      })),
    }));

    res.json({
      customerId: stripeCustomerId,
      customerEmail: customer.deleted ? null : customer.email,
      accountId: account ? account.data.accountId || null : null,
      account: account ? account.file.replace(/\.json$/, "") : null,
      subscriptions: subs,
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

// GET /agent/account/servers?email=...|accountId=...
// UI: "Account > Get Owned Servers" - the servers an account references,
// cross-checked against each server's own recorded owner for mismatches.
// Source: accounts/{type}:{identifier}.json ("servers" array) joined against
// servers/{id}/server.json ("accountId").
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
      servers.push({ id: serverId, missing: true });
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

// Every account file sharing this account's billing email. A server's trashbin
// folder and its subscription are recorded against whichever login *owned* it,
// so an account reached through its second login method finds neither unless
// the whole group is resolved. Mirrors resolveGroup() in routes/server/restore.js.
function resolveAccountGroup(found) {
  const members = [];
  const seen = new Set();
  let linked = [];
  try {
    linked = accountLinking.getLinkedAccountFiles(found.file.replace(/\.json$/, ""), found.data) || [];
  } catch (err) {
    /* fall back to the single account below */
  }
  for (const file of linked) {
    const name = String(file).replace(/\.json$/, "");
    if (seen.has(name)) continue;
    const data = readJSON(`accounts/${file}`);
    if (!data || !data.accountId) continue;
    seen.add(name);
    members.push({ name, data });
  }
  const selfName = found.file.replace(/\.json$/, "");
  if (!seen.has(selfName)) members.push({ name: selfName, data: found.data });
  return members;
}

// GET /agent/account/archivedServers?email=|accountId=|account=
// UI: "Account > Get Archived Servers" - every expired/removed server of this
// account still sitting in trashbin/, with enough detail to say whether it is
// worth restoring: world size, mod/plugin counts, last-played date, player
// count and what's missing. Archives are named "trashbin/{id}-{ownerAccount}",
// so this resolves the account's whole linked login group first (an archive
// created under a Google login is invisible from the matching email login).
// "-displaced-" copies parked by /server/restore/:id/conflict/resolve are
// listed separately and never presented as the primary archive. Source:
// trashbin/ + each archive's own server.json/world/usercache.
router.get("/account/archivedServers", async (req, res) => {
  const { email, accountId, account } = req.query;
  if (!email && !accountId && !account) {
    return res.status(400).json({ error: "Provide one of: email, accountId, account" });
  }
  const found = findAccount({ email, accountId, account });
  if (!found) {
    return res.status(404).json({ error: "No matching account found", reason: "account_not_found" });
  }

  const members = resolveAccountGroup(found);
  const memberNames = members.map((m) => m.name);

  let entries = [];
  try {
    entries = fs.readdirSync("trashbin", { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch (err) {
    return res.json({ account: found.file.replace(/\.json$/, ""), groupMembers: memberNames, archives: [], displaced: [], note: "No trashbin directory on this node." });
  }

  const archives = [];
  const displaced = [];
  for (const entry of entries) {
    // "{id}-{owner}" exactly, or "{id}-{owner}-displaced-{ts}".
    const dash = entry.name.indexOf("-");
    if (dash === -1) continue;
    const id = entry.name.slice(0, dash);
    const rest = entry.name.slice(dash + 1);
    const displacedAt = rest.indexOf("-displaced-");
    const owner = displacedAt === -1 ? rest : rest.slice(0, displacedAt);
    if (!memberNames.includes(owner)) continue;
    (displacedAt === -1 ? archives : displaced).push({ id, owner, dir: `trashbin/${entry.name}` });
  }

  const describe = async (a) => {
    const dir = a.dir;
    const s = readJSON(`${dir}/server.json`);
    const countIn = (sub) => {
      try {
        return fs.readdirSync(`${dir}/${sub}`).filter((f) => !f.startsWith(".")).length;
      } catch (err) {
        return 0;
      }
    };
    let worldBytes = 0;
    try {
      if (fs.existsSync(`${dir}/world`)) worldBytes = await files.folderSizeRecursiveAsync(`${dir}/world`);
    } catch (err) {
      /* unreadable world - report 0 rather than failing the whole listing */
    }
    // Newest dated log filename is a better "last played" than folder mtime,
    // which the archiving rename itself bumps.
    let lastPlayed = null;
    try {
      const logs = fs
        .readdirSync(`${dir}/logs`)
        .filter((f) => f !== "latest.log" && /^\d{4}-\d{2}-\d{2}/.test(f))
        .sort();
      if (logs.length) lastPlayed = logs[logs.length - 1].slice(0, 10);
    } catch (err) {
      /* no logs dir */
    }
    let players = 0;
    try {
      const cache = readJSON(`${dir}/usercache.json`);
      if (Array.isArray(cache)) players = cache.length;
      else players = fs.readdirSync(`${dir}/world/playerdata`).filter((f) => f.endsWith(".dat") && !f.endsWith(".dat_old")).length;
    } catch (err) {
      /* neither source available */
    }
    const warnings = [];
    if (!fs.existsSync(`${dir}/world`)) warnings.push("missing_world");
    if (!fs.existsSync(`${dir}/server.json`)) warnings.push("missing_server_json");
    try {
      if (!fs.readdirSync(dir).some((f) => f.endsWith(".jar"))) warnings.push("missing_jar");
    } catch (err) {
      warnings.push("unreadable");
    }
    let archivedAt = null;
    try {
      archivedAt = fs.statSync(dir).mtime;
    } catch (err) {
      /* leave null */
    }
    return {
      serverId: a.id,
      owner: a.owner,
      path: dir,
      name: s.name || null,
      software: s.software || null,
      version: s.version || null,
      worldBytes,
      mods: countIn("mods"),
      plugins: countIn("plugins"),
      lastPlayed,
      playerCount: players,
      archivedAt,
      // A live server currently occupying the same id - restoring would collide.
      liveServerOnSameId: fs.existsSync(`servers/${a.id}/server.json`),
      warnings,
      restorable: warnings.length === 0,
    };
  };

  const described = await Promise.all(archives.map(describe));
  described.sort((a, b) => (b.archivedAt?.getTime?.() || 0) - (a.archivedAt?.getTime?.() || 0));

  res.json({
    account: found.file.replace(/\.json$/, ""),
    groupMembers: memberNames,
    archiveCount: described.length,
    archives: described,
    displaced: displaced.map((d) => ({ serverId: d.id, owner: d.owner, path: d.dir })),
  });
});

// GET /agent/account/locate?email=|accountId=|account=|port=
// UI: "Account > Locate Customer" - answers "which login on which node is
// this customer's server actually under". A customer with both a Google and
// an email login, or servers on two nodes, signs into the wrong one and
// reports the server as missing; the panel is telling them the truth about an
// account that simply isn't the one holding the server. Takes a billing
// email, any account identifier, or - uniquely useful - the PORT the customer
// says they connect on, since ports are `portOffset + serverId` and therefore
// name a specific server. Also decodes any `acc_` id's own node so an id
// pasted from a different node is spotted immediately rather than after a
// fruitless search here. Source: accounts/*.json on this node + servers/ +
// trashbin/, plus arithmetic on the port.
router.get("/account/locate", (req, res) => {
  const { email, accountId, account, port } = req.query;
  if (!email && !accountId && !account && !port) {
    return res.status(400).json({ error: "Provide one of: email, accountId, account, port" });
  }

  const thisNode = config.nodeName || null;

  // A port names a server id outright.
  let portLookup = null;
  if (port !== undefined) {
    const p = parseInt(port, 10);
    if (!Number.isFinite(p)) {
      return res.status(400).json({ error: "port must be a number" });
    }
    const derivedId = p - PORT_OFFSET;
    // Ids only ever run 0..maxServers on a node, so a port implying an id
    // above that cannot belong here however close to the offset it looks.
    // This is what tells "10013 is server 13 here" apart from "11003 is a
    // different node's port entirely" - the two look alike but differ by two
    // orders of magnitude in id.
    const maxServers = parseInt(config.maxServers, 10);
    const idCeiling = Number.isFinite(maxServers) ? maxServers : 1000;
    const plausible = derivedId >= 0 && derivedId <= idCeiling;
    const exists = plausible && fs.existsSync(`servers/${derivedId}/server.json`);
    const s = exists ? readJSON(`servers/${derivedId}/server.json`) : null;
    portLookup = {
      port: p,
      derivedServerId: plausible ? String(derivedId) : null,
      plausibleOnThisNode: plausible,
      existsOnThisNode: exists,
      idCeiling,
      name: s?.name || null,
      software: s?.software || null,
      version: s?.version || null,
      accountIdOnServer: s?.accountId || null,
      note: plausible
        ? `Port ${p} on this node would be server id ${derivedId} (port = ${PORT_OFFSET} + id).`
        : `Port ${p} implies server id ${derivedId}, but this node only goes up to id ${idCeiling} - so this port belongs to a DIFFERENT node. Identify that node from the port before searching here any further.`,
    };
  }

  // Any acc_ id carries the node it was minted on.
  let decodedId = null;
  const rawId = typeof accountId === "string" ? accountId : typeof account === "string" ? account : null;
  if (rawId && rawId.startsWith("acc_")) {
    try {
      const b64 = rawId.slice(4).replace(/-/g, "+").replace(/_/g, "/");
      const decoded = Buffer.from(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="), "base64").toString("utf8");
      const star = decoded.indexOf("*");
      const rest = star === -1 ? "" : decoded.slice(star + 1);
      const colon = rest.indexOf(":");
      if (star !== -1 && colon !== -1) {
        decodedId = {
          accountId: rawId,
          node: decoded.slice(0, star).replace(/\.arthmc\.xyz$/, ""),
          provider: rest.slice(0, colon),
          username: rest.slice(colon + 1),
        };
      }
    } catch (err) {
      /* not decodable */
    }
  }

  // Every login on this node sharing the customer's billing email, and what
  // each one actually holds.
  let targetEmail = typeof email === "string" ? email.toLowerCase() : null;
  if (!targetEmail) {
    const found = findAccount({ email, accountId, account });
    if (found && found.data.email) targetEmail = String(found.data.email).toLowerCase();
  }

  const logins = [];
  if (targetEmail) {
    try {
      for (const file of fs.readdirSync("accounts").filter((f) => f.endsWith(".json"))) {
        const data = readJSON(`accounts/${file}`);
        if (!data || !data.email || String(data.email).toLowerCase() !== targetEmail) continue;
        const name = file.replace(/\.json$/, "");
        const held = Array.isArray(data.servers) ? data.servers.map(String) : [];
        const live = held.filter((e) => !e.includes(":freed") && fs.existsSync(`servers/${e.split(":")[0]}/server.json`));
        let archived = 0;
        try {
          archived = fs.readdirSync("trashbin").filter((d) => d.endsWith(`-${name}`)).length;
        } catch (err) {
          /* no trashbin */
        }
        logins.push({
          account: name,
          loginMethod: data.type || name.split(":")[0] || null,
          accountId: data.accountId || null,
          heldServerIds: held,
          liveServerIds: live,
          archivedServerCount: archived,
          lastSignin: data.lastSignin || data.lastSignIn || null,
        });
      }
    } catch (err) {
      /* no accounts dir */
    }
  }
  logins.sort((a, b) => b.liveServerIds.length - a.liveServerIds.length);

  const withServers = logins.filter((l) => l.liveServerIds.length > 0);
  const findings = [];
  if (decodedId && thisNode && decodedId.node !== thisNode) {
    findings.push(
      `The account id given was minted on node "${decodedId.node}", but this is "${thisNode}". Nothing about that account lives here - re-run these lookups against ${decodedId.node}, and tell the customer to sign in there.`
    );
  }
  if (portLookup && !portLookup.plausibleOnThisNode) {
    findings.push(portLookup.note);
  }
  if (logins.length > 1) {
    findings.push(
      `This billing email has ${logins.length} separate logins on this node (${logins.map((l) => l.loginMethod || l.account).join(", ")}). ${
        withServers.length === 0
          ? "None of them currently holds a live server."
          : withServers.length === 1
            ? `Only the "${withServers[0].loginMethod}" login holds a live server (id ${withServers[0].liveServerIds.join(", ")}) - if the customer signed in with a different method they would correctly see no servers. Tell them which method to use.`
            : `${withServers.length} of them hold live servers: ${withServers.map((l) => `${l.loginMethod} -> ${l.liveServerIds.join(",")}`).join("; ")}.`
      }`
    );
  } else if (logins.length === 1 && withServers.length === 0) {
    const only = logins[0];
    findings.push(
      only.archivedServerCount > 0
        ? `The one login on this node for that email holds no live server, but has ${only.archivedServerCount} archived server(s) - see Get Archived Servers.`
        : "The one login on this node for that email holds no live server and has nothing archived. If the customer is sure they had one, it is on another node."
    );
  } else if (logins.length === 0 && targetEmail) {
    findings.push(`No account on this node ("${thisNode}") uses the billing email ${targetEmail}. The customer's account is on a different node.`);
  } else if (logins.length === 0) {
    findings.push(`No billing email could be resolved from what was given, so the logins on this node could not be listed. Supply the customer's billing email to see which login method holds their server.`);
  }
  if (portLookup && portLookup.existsOnThisNode && portLookup.accountIdOnServer) {
    const owner = logins.find((l) => l.accountId === portLookup.accountIdOnServer);
    findings.push(
      owner
        ? `The server behind port ${portLookup.port} (id ${portLookup.derivedServerId}) belongs to this customer's "${owner.loginMethod}" login.`
        : `The server behind port ${portLookup.port} (id ${portLookup.derivedServerId}) exists here but is owned by a different account than the one looked up.`
    );
  }
  if (findings.length === 0) findings.push("Nothing ambiguous about where this customer's account lives.");

  res.json({
    thisNode,
    billingEmail: targetEmail,
    decodedAccountId: decodedId,
    portLookup,
    loginCount: logins.length,
    logins,
    findings,
  });
});

// GET /agent/account/entitlements?email=|accountId=|account=
// UI: "Account > Get Entitlements" - the single most common support question
// on this panel ("Stripe says my subscription is active but the panel says
// expired") answered in one call. Cross-references, across the account's whole
// linked login group: live Stripe subscriptions and the plan each maps to
// (config.txt's basic/plus/premium/max product ids), the server ids each
// account still holds (plain vs the ":freed" released form), which of those
// ids actually have a folder on disk, and which only exist in trashbin/.
// `findings` names each mismatch in plain language so a mismatch doesn't have
// to be re-derived by hand every time. Source: accounts/*.json + servers/ +
// trashbin/ + the Stripe API.
router.get("/account/entitlements", async (req, res) => {
  const { email, accountId, account } = req.query;
  if (!email && !accountId && !account) {
    return res.status(400).json({ error: "Provide one of: email, accountId, account" });
  }
  const found = findAccount({ email, accountId, account });
  if (!found) {
    return res.status(404).json({ error: "No matching account found", reason: "account_not_found" });
  }

  const members = resolveAccountGroup(found);
  const memberNames = members.map((m) => m.name);
  const planByProduct = {};
  for (const plan of ["basic", "plus", "premium", "max"]) {
    if (config[plan]) planByProduct[config[plan]] = plan;
  }

  // Server ids this group holds, and what state each is actually in on disk.
  const holdings = [];
  for (const m of members) {
    for (const raw of Array.isArray(m.data.servers) ? m.data.servers : []) {
      const entry = String(raw);
      const id = entry.split(":")[0];
      const freed = entry.includes(":freed");
      const liveJson = `servers/${id}/server.json`;
      const live = fs.existsSync(liveJson);
      const liveServer = live ? readJSON(liveJson) : null;
      const archived = fs.existsSync(`trashbin/${id}-${m.name}`);
      holdings.push({
        serverId: id,
        heldBy: m.name,
        released: freed,
        liveFolderExists: live,
        liveOwnedByThisGroup: live
          ? [liveServer?.accountId, ...String(liveServer?.allowedAccounts || "").split(",")].some((x) => x && memberNames.some((n) => members.find((mm) => mm.name === n)?.data.accountId === x))
          : false,
        archivedCopyExists: archived,
        software: liveServer?.software || null,
        version: liveServer?.version || null,
        productID: liveServer?.productID || null,
        plan: liveServer?.productID ? planByProduct[liveServer.productID] || null : null,
        state: live ? mc.getState(id) : null,
      });
    }
  }

  // Live Stripe subscriptions for the group's billing email.
  const subscriptions = [];
  let stripeError = null;
  const billingEmails = Array.from(new Set(members.map((m) => m.data.email).filter(Boolean)));
  for (const be of billingEmails) {
    try {
      const customers = await stripe.customers.list({ email: be, limit: 5 });
      for (const cust of customers.data) {
        const subs = await stripe.subscriptions.list({ customer: cust.id, status: "all", limit: 50 });
        for (const sub of subs.data) {
          subscriptions.push({
            id: sub.id,
            status: sub.status,
            customerId: cust.id,
            billingEmail: be,
            cancelAtPeriodEnd: sub.cancel_at_period_end,
            currentPeriodEnd: sub.current_period_end,
            productIds: sub.items.data.map((it) => it.price?.product || null).filter(Boolean),
            plans: sub.items.data.map((it) => planByProduct[it.price?.product] || null).filter(Boolean),
          });
        }
      }
    } catch (err) {
      stripeError = err && err.message ? err.message : "Stripe lookup failed";
    }
  }

  const activeSubs = subscriptions.filter((s) => s.status === "active" || s.status === "trialing");
  const usableServers = holdings.filter((h) => !h.released && h.liveFolderExists);
  const findings = [];
  if (activeSubs.length > 0 && usableServers.length === 0) {
    findings.push(
      `${activeSubs.length} active/trialing Stripe subscription(s) but no usable server: this is the classic "false expiration" state. ${
        holdings.some((h) => h.archivedCopyExists)
          ? "An archived copy exists in trashbin - see Get Archived Servers to restore it."
          : holdings.some((h) => h.released)
            ? "Every held id is marked \":freed\" (released), so the panel believes nothing is owned."
            : "The account holds no server ids at all."
      }`
    );
  }
  if (activeSubs.length > usableServers.length && usableServers.length > 0) {
    findings.push(`${activeSubs.length} active subscription(s) but only ${usableServers.length} usable server(s) - the customer may be paying for a slot they cannot use.`);
  }
  if (usableServers.length > activeSubs.length) {
    findings.push(`${usableServers.length} usable server(s) but only ${activeSubs.length} active subscription(s) - a server may be running unpaid, or the subscription is under a different billing email.`);
  }
  if (subscriptions.length > 1 && billingEmails.length > 1) {
    findings.push(`This customer has more than one billing email across their linked logins (${billingEmails.join(", ")}) - duplicate subscriptions are common in this state.`);
  }
  for (const h of holdings) {
    if (h.liveFolderExists && !h.liveOwnedByThisGroup) {
      findings.push(`Server ${h.serverId} is still listed on account ${h.heldBy}, but the folder on disk belongs to a different account - the id was reassigned.`);
    }
    if (!h.liveFolderExists && !h.archivedCopyExists && !h.released) {
      findings.push(`Server ${h.serverId} is held by ${h.heldBy} but has neither a live folder nor an archive - its data is gone.`);
    }
  }
  if (findings.length === 0) findings.push("Subscriptions and owned servers line up; no entitlement mismatch found on this node.");

  res.json({
    account: found.file.replace(/\.json$/, ""),
    groupMembers: memberNames,
    billingEmails,
    holdings,
    subscriptions,
    activeSubscriptionCount: activeSubs.length,
    usableServerCount: usableServers.length,
    stripeError,
    findings,
  });
});

// GET /agent/account/byServer?serverId=2
// UI: "Account > Get Account By Server" - the owning account for a server id.
// Resolved from servers/:id/server.json's own accountId, falling back to a
// scan of accounts/*.json "servers" arrays when that field is absent or
// stale. Lets a ticket that only names a server still reach its account,
// without the caller having to hold (or correctly format) an account id.
// Source: servers/:id/server.json + accounts/*.json.
router.get("/account/byServer", (req, res) => {
  const serverId = req.query.serverId;
  if (!pathTraversal.isSafePathSegment(serverId)) {
    return res.status(400).json({ error: "Provide serverId" });
  }
  const jsonPath = `servers/${serverId}/server.json`;
  if (!fs.existsSync(jsonPath)) {
    return res.status(404).json({ error: "Server not found", reason: "server_not_found" });
  }
  const s = readJSON(jsonPath);

  let found = s.accountId ? findAccount({ accountId: s.accountId }) : null;
  if (!found && fs.existsSync("accounts")) {
    const idStr = String(serverId);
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
    server: { id: String(serverId), name: s.name || null, accountIdOnServer: s.accountId || null },
    account: toSafeAccount(found.file, found.data),
    ownerMismatch: !!(s.accountId && found.data.accountId && s.accountId !== found.data.accountId),
  });
});

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

// GET /agent/server/:id/state
// UI: "Server > Get State" - current run state (e.g. running/stopped).
// Source: in-memory state in scripts/mc.js, set at runtime rather than
// persisted to a file.
router.get("/server/:id/state", (req, res) => {
  res.json({ id: req.params.id, state: mc.getState(req.params.id) });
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
// here saves a round of manual file poking. Source: servers/:id/server.json
// plus lightweight fs.existsSync/readdirSync checks under servers/:id/.
router.get("/server/:id/config", (req, res) => {
  const id = req.params.id;
  const jsonPath = `servers/${id}/server.json`;
  if (!fs.existsSync(jsonPath)) {
    return res.status(404).json({ error: "Server not found" });
  }
  const s = readJSON(jsonPath);

  const base = `servers/${id}`;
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
// unix_args.txt file the launch line points at. Source: filesystem listing
// of servers/:id/libraries/net/{minecraftforge/forge,neoforged/neoforge},
// via the same pickLoaderBuild()/usesLoaderArgFile() logic scripts/mc.js
// uses at launch time.
router.get("/server/:id/loaderBuild", (req, res) => {
  const id = req.params.id;
  const jsonPath = `servers/${id}/server.json`;
  if (!fs.existsSync(jsonPath)) {
    return res.status(404).json({ error: "Server not found" });
  }
  const s = readJSON(jsonPath);
  const software = (s.software || "").toLowerCase();
  const loaderDirs = {
    forge: "minecraftforge/forge",
    neoforge: "neoforged/neoforge",
  };
  const loaderDir = loaderDirs[software];
  if (!loaderDir) {
    return res.status(400).json({ error: `Server software "${s.software}" has no loader build directory` });
  }
  const libDir = `servers/${id}/libraries/net/${loaderDir}`;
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
// plus its size/modified time. Source: filesystem check under
// servers/:id/..., path-traversal-checked via
// scripts/security/pathtraversal.js.
router.get("/server/:id/fileExists", (req, res) => {
  const id = req.params.id;
  const rawPath = req.query.path;
  if (!rawPath) return res.status(400).json({ error: "Provide path" });

  const resolved = pathTraversal.resolveWithin(`servers/${id}`, rawPath);
  if (!resolved) return res.status(400).json({ error: "Invalid path" });

  if (!fs.existsSync(resolved)) {
    return res.json({ id, path: rawPath, exists: false });
  }
  const stat = fs.statSync(resolved);
  res.json({
    id,
    path: rawPath,
    exists: true,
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
// Source: filesystem listing under servers/:id/..., path-traversal-checked
// via scripts/security/pathtraversal.js.
router.get("/server/:id/listDir", (req, res) => {
  const id = req.params.id;
  const rawPath = typeof req.query.path === "string" ? req.query.path : "";

  const resolved = pathTraversal.resolveWithin(`servers/${id}`, rawPath, { allowRoot: true });
  if (!resolved) return res.status(400).json({ error: "Invalid path" });
  if (!fs.existsSync(resolved)) return res.json({ id, path: rawPath || ".", exists: false });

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

  res.json({ id, path: rawPath || ".", exists: true, entryCount: entries.length, truncated: entries.length === 500, entries });
});

// GET /agent/server/:id/fileText?path=logs/latest.log&maxBytes=20000
// UI: "Server > Read Text File" - a bounded slice of one plain-text config or
// log file under a server's folder. Only text-shaped extensions are allowed
// (.log .txt .properties .yml .yaml .json .mcmeta .toml .cfg .conf .ini .sh
// .bat); anything else is refused. When the file is larger than maxBytes the
// LAST maxBytes are returned (truncatedStart: true) so a log tail is the
// default. maxBytes defaults to 20000, hard cap 200000. Source: filesystem
// read under servers/:id/..., path-traversal-checked via
// scripts/security/pathtraversal.js.
router.get("/server/:id/fileText", (req, res) => {
  const id = req.params.id;
  const rawPath = req.query.path;
  if (!rawPath) return res.status(400).json({ error: "Provide path" });

  const resolved = pathTraversal.resolveWithin(`servers/${id}`, rawPath);
  if (!resolved) return res.status(400).json({ error: "Invalid path" });

  const ALLOWED = /\.(log|txt|properties|ya?ml|json|mcmeta|toml|cfg|conf|ini|sh|bat)$/i;
  if (!ALLOWED.test(resolved)) {
    return res.status(400).json({ error: "Only plain-text config/log files can be read through this route" });
  }

  if (!fs.existsSync(resolved)) return res.json({ id, path: rawPath, exists: false });
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) return res.status(400).json({ error: "Path is a directory - use listDir" });

  let maxBytes = parseInt(req.query.maxBytes) || 20000;
  if (!Number.isFinite(maxBytes) || maxBytes < 1) maxBytes = 20000;
  if (maxBytes > 200000) maxBytes = 200000;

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
// Purpose-built for "why won't this server start". Source:
// servers/:id/logs/latest.log and servers/:id/crash-reports/.
router.get("/server/:id/logScan", (req, res) => {
  const id = req.params.id;
  const base = `servers/${id}`;
  if (!fs.existsSync(`${base}/server.json`)) {
    return res.status(404).json({ error: "Server not found" });
  }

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

  res.json({ id, logExists, logModifiedAt, tailLineCount: tail.length, tail, notableCount: notable.length, notable, newestCrashReport });
});

// Mirrors the port allocation in scripts/mc.js (`const portOffset = 10000`,
// then `port = portOffset + parseInt(id)`), which is where a server's ports
// come from - they are derived, never stored in server.json. Keep in sync.
const PORT_OFFSET = 10000;

function readPropsFile(filePath) {
  const out = {};
  try {
    for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  } catch (err) {
    return null;
  }
  return out;
}

// GET /agent/server/:id/ports
// UI: "Server > Get Ports" - every port this server should be reachable on,
// what its own config files actually declare, and where those disagree.
// Ports are derived (scripts/mc.js): primary = 10000 + id (published TCP+UDP),
// +33 = the extra UDP port (Simple Voice Chat), +66 = the web port (Dynmap /
// BlueMap). Geyser's Bedrock listener is set to the PRIMARY port, not +33.
// "Can't join / getsockopt / wrong Bedrock port" is one of the most common
// tickets on this panel and always came down to comparing these by hand.
// Source: derived allocation + servers/:id/server.properties + the Geyser and
// voicechat plugin configs.
router.get("/server/:id/ports", (req, res) => {
  const id = req.params.id;
  const base = `servers/${id}`;
  if (!fs.existsSync(`${base}/server.json`)) {
    return res.status(404).json({ error: "Server not found", reason: "server_not_found" });
  }
  const s = readJSON(`${base}/server.json`);

  const numericId = parseInt(id, 10);
  const primary = Number.isFinite(numericId) ? PORT_OFFSET + numericId : null;
  const allocated = {
    primary,
    extraUdp: primary === null ? null : primary + 33,
    web: primary === null ? null : primary + 66,
  };

  const props = readPropsFile(`${base}/server.properties`);
  const declared = props
    ? {
        "server-port": props["server-port"] ?? null,
        "query.port": props["query.port"] ?? null,
        "rcon.port": props["rcon.port"] ?? null,
        "enable-query": props["enable-query"] ?? null,
        "enable-rcon": props["enable-rcon"] ?? null,
      }
    : null;

  // Geyser's Bedrock listener: the first "port:" line in its config is the
  // bedrock block's (the later one belongs to "remote:"), same rule mc.js's
  // buildGeyserConfig() uses when it writes the value.
  let geyser = null;
  const geyserConfig = `${base}/plugins/Geyser-Spigot/config.yml`;
  if (fs.existsSync(geyserConfig)) {
    let bedrockPort = null;
    try {
      const lines = fs.readFileSync(geyserConfig, "utf8").split(/\r?\n/);
      const idx = lines.findIndex((l) => l.trim().startsWith("port:"));
      if (idx !== -1) {
        const v = parseInt(lines[idx].split(":")[1], 10);
        if (Number.isFinite(v)) bedrockPort = v;
      }
    } catch (err) {
      /* unreadable config - leave null */
    }
    geyser = {
      installed: true,
      jarPresent: fs.existsSync(`${base}/plugins/cx_geyser-spigot_Geyser.jar`),
      floodgatePresent: fs.existsSync(`${base}/plugins/cx_floodgate-spigot_Floodgate.jar`),
      bedrockPort,
    };
  } else {
    geyser = {
      installed: false,
      jarPresent: fs.existsSync(`${base}/plugins/cx_geyser-spigot_Geyser.jar`),
      floodgatePresent: fs.existsSync(`${base}/plugins/cx_floodgate-spigot_Floodgate.jar`),
      bedrockPort: null,
    };
  }

  let voicechatPort = null;
  const vcProps = readPropsFile(`${base}/plugins/voicechat/voicechat-server.properties`);
  if (vcProps && vcProps.port) voicechatPort = parseInt(vcProps.port, 10);

  const mismatches = [];
  if (primary !== null && declared && declared["server-port"] !== null && parseInt(declared["server-port"], 10) !== primary) {
    mismatches.push(`server.properties server-port is ${declared["server-port"]} but this server is only published on ${primary} - Java players cannot connect until these match.`);
  }
  if (primary !== null && geyser.installed && geyser.bedrockPort !== null && geyser.bedrockPort !== primary) {
    mismatches.push(`Geyser's Bedrock port is ${geyser.bedrockPort} but the published port is ${primary} - Bedrock players cannot connect. (Geyser is configured to share the primary port, not +33.)`);
  }
  if (geyser.jarPresent && !geyser.installed) {
    mismatches.push("The Geyser jar is present but plugins/Geyser-Spigot/config.yml does not exist yet - Geyser has not completed its first run, so no Bedrock port is listening.");
  }
  if (voicechatPort !== null && allocated.extraUdp !== null && voicechatPort !== allocated.extraUdp) {
    mismatches.push(`Simple Voice Chat is on port ${voicechatPort} but only ${allocated.extraUdp} is published for it.`);
  }
  if (!Number.isFinite(numericId)) {
    mismatches.push(`Server id "${id}" is not numeric, so no port could be derived for it - this is the port-allocation bug shape where a server ends up published on ${PORT_OFFSET}.`);
  }
  // Geyser is a Bukkit/Spigot/Paper plugin. On a modded loader there is no
  // plugin host for it to run in, so crossplay is simply not offered - worth
  // saying outright, because the customer's symptom ("Bedrock friend can't
  // join") looks identical to a port problem.
  const modded = ["forge", "neoforge", "fabric", "quilt"].includes(String(s.software || "").toLowerCase());
  if (modded) {
    mismatches.push(`This is a ${s.software} (modded) server, and Geyser crossplay is not supported on modded servers - a Bedrock or console player cannot join it at all, whatever port they use. That is a platform limitation, not a misconfiguration.`);
  }

  res.json({
    id,
    software: s.software || null,
    version: s.version || null,
    subdomain: s.subdomain || null,
    portOffset: PORT_OFFSET,
    allocated,
    declared,
    geyser,
    voicechatPort,
    specialPlugins: s.specialPlugins || [],
    mismatches,
    ok: mismatches.length === 0,
  });
});

// Ports currently in LISTEN state on this host, read straight out of
// /proc/net/tcp{,6} rather than shelling out - a pure file read with no
// process spawn, and it sees every listener regardless of who opened it
// (container, stray JVM, anything else).
function listeningPorts() {
  const ports = new Set();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const parts = line.trim().split(/\s+/);
      // st === "0A" is TCP_LISTEN; local_address is "<hexIp>:<hexPort>".
      if (parts.length < 4 || parts[3] !== "0A") continue;
      const port = parseInt(String(parts[1]).split(":")[1], 16);
      if (Number.isFinite(port)) ports.add(port);
    }
  }
  return ports;
}

// Containers publishing a given port. Same primitive commands.js's
// stopContainerOnPort() uses, but read-only and never acting on the result.
function containersOnPort(port) {
  return new Promise((resolve) => {
    execFile(
      "docker",
      ["ps", "-a", "--filter", `publish=${port}`, "--format", "{{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Image}}"],
      { timeout: 8000 },
      (err, stdout) => {
        if (err) return resolve({ available: false, containers: [] });
        const containers = String(stdout || "")
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => {
            const [containerId, names, status, image] = l.split("\t");
            return { containerId, names, status, image, running: /^Up\b/.test(status || "") };
          });
        resolve({ available: true, containers });
      }
    );
  });
}

// GET /agent/server/:id/portBinding
// UI: "Server > Get Port Binding" - whether this server's port is actually
// held right now, and by what. "Address already in use" / "Bind for :::PORT
// failed: port is already allocated" / "the panel says off but the server is
// still up" are all one situation: a previous run of this server (or a
// container from a deleted one) never released the port, so the new run
// cannot bind. Distinguishing "held by this server's own live process" from
// "held by an orphan" is the whole diagnosis, and it previously needed a shell
// on the node. Source: /proc/net/tcp{,6} LISTEN entries + `docker ps -a
// --filter publish=<port>` (read-only) + scripts/mc.js's live state.
router.get("/server/:id/portBinding", async (req, res) => {
  const id = req.params.id;
  if (!fs.existsSync(`servers/${id}/server.json`)) {
    return res.status(404).json({ error: "Server not found", reason: "server_not_found" });
  }

  const numericId = parseInt(id, 10);
  const primary = Number.isFinite(numericId) ? PORT_OFFSET + numericId : null;
  if (primary === null) {
    return res.status(400).json({ error: `Server id "${id}" is not numeric, so it has no derived port.` });
  }

  const listening = listeningPorts();
  const docker = await containersOnPort(primary);
  const panelThinksRunning = String(mc.getState(id)) === "true";
  const bound = listening.has(primary);
  const runningContainers = docker.containers.filter((c) => c.running);

  const findings = [];
  let verdict;
  if (bound && !panelThinksRunning) {
    verdict = "orphaned_listener";
    findings.push(
      `Port ${primary} is bound right now, but the panel has this server marked stopped. Something from a previous run never released it - this is the "zombie" state, and it is exactly why a start attempt returns "Address already in use" / "port is already allocated". ${
        runningContainers.length
          ? `A container is still up on this port: ${runningContainers.map((c) => `${c.names} (${c.containerId}, ${c.status})`).join(", ")} - stopping/killing that container frees it.`
          : "No Docker container is publishing this port, so the holder is a stray process rather than a managed container."
      }`
    );
  } else if (!bound && panelThinksRunning) {
    verdict = "running_but_not_listening";
    findings.push(`The panel has this server marked running but nothing is listening on ${primary} - players will get a connection error (commonly reported as "getsockopt"). The process is either still starting, has hung before binding, or died without the panel noticing.`);
  } else if (bound && panelThinksRunning) {
    verdict = "healthy";
    findings.push(`Port ${primary} is bound and the panel agrees this server is running - the port side of a "can't join" report is fine, so look at the address/port the player is using instead (see Get Ports).`);
  } else {
    verdict = "free";
    findings.push(`Port ${primary} is free and the server is stopped - nothing is blocking a start. If a start still fails with "address already in use", the conflict is on a different port (check Get Ports for the +33/+66 allocations).`);
  }

  const stale = docker.containers.filter((c) => !c.running);
  if (stale.length > 0) {
    findings.push(`${stale.length} exited container(s) still bound to this port's mapping: ${stale.map((c) => `${c.names} (${c.status})`).join(", ")}. Exited containers do not hold the port, but they do indicate repeated failed starts.`);
  }
  if (!docker.available) {
    findings.push("Docker could not be queried from this route, so container ownership of the port is unknown - the /proc listener check above is still authoritative for whether the port is held.");
  }

  res.json({
    id,
    port: primary,
    portBound: bound,
    panelThinksRunning,
    verdict,
    docker: { queried: docker.available, containers: docker.containers },
    alsoBound: {
      extraUdp: listening.has(primary + 33),
      web: listening.has(primary + 66),
    },
    findings,
  });
});

// GET /agent/server/:id/access
// UI: "Server > Get Player Access" - whitelist mode and entries, bans, ops and
// the players Minecraft has actually seen, read from the files Minecraft
// itself owns. "Someone I don't know joined and griefed", "how do I stop
// anyone from joining", and "who is this player" are recurring tickets that
// previously meant opening five JSON files by hand. Source:
// servers/:id/server.properties (white-list, enforce-whitelist, online-mode)
// plus whitelist.json, banned-players.json, banned-ips.json, ops.json and
// usercache.json.
router.get("/server/:id/access", (req, res) => {
  const id = req.params.id;
  const base = `servers/${id}`;
  if (!fs.existsSync(`${base}/server.json`)) {
    return res.status(404).json({ error: "Server not found", reason: "server_not_found" });
  }

  const props = readPropsFile(`${base}/server.properties`) || {};
  const listOf = (file) => {
    const parsed = readJSON(`${base}/${file}`);
    return Array.isArray(parsed) ? parsed : [];
  };

  const whitelist = listOf("whitelist.json");
  const bannedPlayers = listOf("banned-players.json");
  const bannedIps = listOf("banned-ips.json");
  const ops = listOf("ops.json");
  const seen = listOf("usercache.json");

  const whitelistOn = props["white-list"] === "true";
  const onlineMode = props["online-mode"] !== "false";

  // Anyone Minecraft has cached a name for who is neither whitelisted nor an
  // operator - the practical answer to "who joined that I didn't invite".
  const knownNames = new Set([...whitelist, ...ops].map((e) => String(e && e.name).toLowerCase()).filter(Boolean));
  const unrecognised = seen
    .map((e) => (e && e.name ? { name: e.name, uuid: e.uuid || null, lastSeenCacheExpiry: e.expiresOn || null } : null))
    .filter((e) => e && !knownNames.has(e.name.toLowerCase()))
    .slice(0, 100);

  const findings = [];
  findings.push(
    whitelistOn
      ? `Whitelist is ON with ${whitelist.length} player(s) allowed - nobody else can join.`
      : `Whitelist is OFF - anyone who knows the address can join, except the ${bannedPlayers.length} banned player(s). To restrict joining, turn the whitelist on and add the players who should be allowed.`
  );
  if (!whitelistOn && unrecognised.length > 0) {
    findings.push(`${unrecognised.length} player(s) have connected who are neither whitelisted nor operators: ${unrecognised.slice(0, 10).map((p) => p.name).join(", ")}${unrecognised.length > 10 ? ", …" : ""}. With the whitelist off, that is expected rather than a breach.`);
  }
  if (whitelistOn && props["enforce-whitelist"] !== "true") {
    findings.push("enforce-whitelist is not set, so players already online when the whitelist changed are not kicked automatically - only new joins are checked.");
  }
  if (!onlineMode) {
    findings.push("online-mode is off on this server: Minecraft account ownership is not verified, so usernames can be impersonated and bans by name are unreliable.");
  }
  if (ops.length > 0) {
    findings.push(`${ops.length} operator(s): ${ops.map((o) => o.name).filter(Boolean).join(", ")}. Operators bypass most restrictions, so an unexpected name here matters more than an unexpected one in the player cache.`);
  }

  res.json({
    id,
    whitelistOn,
    enforceWhitelist: props["enforce-whitelist"] === "true",
    onlineMode,
    whitelistCount: whitelist.length,
    whitelist,
    bannedPlayerCount: bannedPlayers.length,
    bannedPlayers,
    bannedIpCount: bannedIps.length,
    bannedIps,
    opCount: ops.length,
    ops,
    seenPlayerCount: seen.length,
    unrecognisedPlayers: unrecognised,
    findings,
  });
});

// GET /agent/server/:id/runtimeHealth
// UI: "Server > Get Runtime Health" - whether the panel's idea of this server
// and its actual process agree. assets/data.json's serverStateDetails is the
// supervisor's own record (shouldBeRunning, lastState, failureCount,
// lastFailure, lastSuccess); comparing it against the live in-memory state
// catches the "console is frozen / stop and restart buttons do nothing /
// server says running but isn't" class of ticket, which is otherwise
// invisible from outside. Source: assets/data.json + scripts/mc.js live state
// and lastExitInfo + the log/terminal mtimes.
router.get("/server/:id/runtimeHealth", (req, res) => {
  const id = req.params.id;
  const base = `servers/${id}`;
  if (!fs.existsSync(`${base}/server.json`)) {
    return res.status(404).json({ error: "Server not found", reason: "server_not_found" });
  }

  const data = readJSON("assets/data.json");
  const details = (data.serverStateDetails || {})[String(id)] || null;
  const liveState = mc.getState(id);
  const running = String(liveState) === "true";
  const shouldBeRunning = details ? details.shouldBeRunning === true : null;

  let logModifiedAt = null;
  let logAgeSeconds = null;
  try {
    const st = fs.statSync(`${base}/logs/latest.log`);
    logModifiedAt = st.mtime;
    logAgeSeconds = Math.round((Date.now() - st.mtimeMs) / 1000);
  } catch (err) {
    /* no log yet */
  }

  const findings = [];
  if (shouldBeRunning === true && !running) {
    findings.push("The supervisor believes this server should be running but it is not - a start attempt is failing or the process died and was not restarted.");
  }
  if (shouldBeRunning === false && running) {
    findings.push("The server is running even though the supervisor has it marked as stopped - this is the 'I stopped it and it came back' / 'stop button does nothing' shape.");
  }
  if (running && logAgeSeconds !== null && logAgeSeconds > 3600) {
    findings.push(`The server is marked running but logs/latest.log has not been written for ${Math.round(logAgeSeconds / 60)} minutes - the process is very likely hung, which is what makes the console look frozen and the stop/restart buttons appear to do nothing.`);
  }
  if (details && details.failureCount > 0) {
    findings.push(`The supervisor has recorded ${details.failureCount} consecutive start/health failure(s) for this server.`);
  }
  if (!details) {
    findings.push("This server has no entry in the supervisor's state table (assets/data.json) at all - it was never registered, or the entry was dropped.");
  }
  if (findings.length === 0) findings.push("Supervisor state and live process state agree; nothing anomalous.");

  res.json({
    id,
    liveState,
    running,
    supervisor: details
      ? {
          shouldBeRunning: details.shouldBeRunning === true,
          lastState: details.lastState ?? null,
          failureCount: details.failureCount ?? 0,
          lastFailure: details.lastFailure ?? null,
          lastSuccess: details.lastSuccess ?? null,
        }
      : null,
    stateDrift: shouldBeRunning !== null && shouldBeRunning !== running,
    lastExit: mc.getLastExitInfo(id),
    logModifiedAt,
    logAgeSeconds,
    findings,
  });
});

// GET /agent/server/:id/diskUsage
// UI: "Server > Get Disk Usage" - per-folder byte sizes for the directories
// that actually grow (world and any other world-shaped folder, mods, plugins,
// logs, backups, crash-reports, config) against this node's per-server storage
// limit. Answers both "my world is being measured far larger than it is"
// (usually a second copy of the world sitting in the server folder, which this
// lists separately) and the storage-full class of ticket. Source: recursive
// size walk under servers/:id/ plus backups/:id/ and config.txt's
// serverStorageLimit.
router.get("/server/:id/diskUsage", async (req, res) => {
  const id = req.params.id;
  const base = `servers/${id}`;
  if (!fs.existsSync(`${base}/server.json`)) {
    return res.status(404).json({ error: "Server not found", reason: "server_not_found" });
  }

  let topLevel = [];
  try {
    topLevel = fs.readdirSync(base, { withFileTypes: true });
  } catch (err) {
    return res.status(500).json({ error: "Failed to read server directory" });
  }

  const folders = [];
  let fileBytes = 0;
  for (const entry of topLevel) {
    const full = `${base}/${entry.name}`;
    if (entry.isDirectory()) {
      let bytes = 0;
      try {
        bytes = await files.folderSizeRecursiveAsync(full);
      } catch (err) {
        /* unreadable - report 0 */
      }
      // A "world-shaped" folder is one holding a level.dat; a server should
      // normally have exactly one set (world / world_nether / world_the_end).
      const worldLike = fs.existsSync(`${full}/level.dat`);
      folders.push({ name: entry.name, bytes, worldLike });
    } else {
      try {
        fileBytes += fs.statSync(full).size;
      } catch (err) {
        /* skip */
      }
    }
  }
  folders.sort((a, b) => b.bytes - a.bytes);

  let backupBytes = 0;
  let backupCount = 0;
  try {
    const bfiles = fs.readdirSync(`backups/${id}`);
    backupCount = bfiles.length;
    for (const f of bfiles) {
      try {
        backupBytes += fs.statSync(`backups/${id}/${f}`).size;
      } catch (err) {
        /* skip */
      }
    }
  } catch (err) {
    /* no backups for this server */
  }

  const totalBytes = folders.reduce((sum, f) => sum + f.bytes, 0) + fileBytes;
  const limitGB = parseFloat(config.serverStorageLimit);
  const limitBytes = Number.isFinite(limitGB) ? Math.round(limitGB * 1024 * 1024 * 1024) : null;

  const worldLike = folders.filter((f) => f.worldLike);
  const findings = [];
  const standardWorlds = new Set(["world", "world_nether", "world_the_end"]);
  const extraWorlds = worldLike.filter((f) => !standardWorlds.has(f.name));
  if (extraWorlds.length > 0) {
    findings.push(
      `${extraWorlds.length} extra world-shaped folder(s) besides the standard ones (${extraWorlds
        .map((f) => f.name)
        .join(", ")}) - these are almost certainly copies/clones of the world. They count against storage and get picked up by backups, which is what makes the reported world size look far larger than the world really is.`
    );
  }
  if (limitBytes !== null && totalBytes > limitBytes) {
    findings.push(`This server is over its ${limitGB}GB storage limit (${(totalBytes / 1024 / 1024 / 1024).toFixed(2)}GB used).`);
  } else if (limitBytes !== null && totalBytes > limitBytes * 0.9) {
    findings.push(`This server is at ${((totalBytes / limitBytes) * 100).toFixed(0)}% of its ${limitGB}GB storage limit.`);
  }
  if (findings.length === 0) findings.push("Disk usage looks normal for this server.");

  res.json({
    id,
    totalBytes,
    looseFileBytes: fileBytes,
    storageLimitGB: Number.isFinite(limitGB) ? limitGB : null,
    storageLimitBytes: limitBytes,
    percentOfLimit: limitBytes ? Math.round((totalBytes / limitBytes) * 100) : null,
    folders,
    worldLikeFolders: worldLike.map((f) => f.name),
    backups: { count: backupCount, bytes: backupBytes, note: "Backups live outside the server folder and are not included in totalBytes." },
    findings,
  });
});

// GET /agent/server/:id/subusers
// UI: "Server > Get Subusers" - the accounts granted access to this server
// besides its owner (server.json's comma-separated "allowedAccounts"), each
// resolved against the accounts on THIS node. A subuser id that resolves to
// nothing here is the usual cause of "adding a subuser does nothing" and of
// subusers getting a permission error on the server page: the account exists,
// but on a different node, so this node has nothing to grant. Source:
// servers/:id/server.json + accounts/*.json.
router.get("/server/:id/subusers", (req, res) => {
  const id = req.params.id;
  const jsonPath = `servers/${id}/server.json`;
  if (!fs.existsSync(jsonPath)) {
    return res.status(404).json({ error: "Server not found", reason: "server_not_found" });
  }
  const s = readJSON(jsonPath);

  const findByAccountId = (wanted) => {
    try {
      for (const file of fs.readdirSync("accounts").filter((f) => f.endsWith(".json"))) {
        const data = readJSON(`accounts/${file}`);
        if (data && data.accountId === wanted) return { file, data };
      }
    } catch (err) {
      /* no accounts dir */
    }
    return null;
  };

  const ownerFound = s.accountId ? findByAccountId(s.accountId) : null;
  const allowed = accountLinking.parseAllowedAccounts(s);
  const subusers = allowed.map((accId) => {
    const hit = findByAccountId(accId);
    // Account ids encode "{node}*{provider}:{identifier}" - decoding tells us
    // which node the id was minted on even when it doesn't exist here.
    let claimsNode = null;
    if (typeof accId === "string" && accId.startsWith("acc_")) {
      try {
        const b64 = accId.slice(4).replace(/-/g, "+").replace(/_/g, "/");
        const decoded = Buffer.from(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="), "base64").toString("utf8");
        const star = decoded.indexOf("*");
        if (star !== -1) claimsNode = decoded.slice(0, star).replace(/\.arthmc\.xyz$/, "");
      } catch (err) {
        /* not decodable */
      }
    }
    return {
      accountId: accId,
      existsOnThisNode: !!hit,
      account: hit ? hit.file.replace(/\.json$/, "") : null,
      email: hit ? hit.data.email || null : null,
      claimsNode,
      onWrongNode: !hit && claimsNode !== null && claimsNode !== config.nodeName,
    };
  });

  const findings = [];
  for (const su of subusers) {
    if (su.onWrongNode) {
      findings.push(`Subuser ${su.accountId} belongs to node "${su.claimsNode}" but this server is on "${config.nodeName}" - the grant can never take effect and that subuser will get a permission error on the server page.`);
    } else if (!su.existsOnThisNode) {
      findings.push(`Subuser ${su.accountId} does not resolve to any account on this node - the grant is stale or the id was mistyped.`);
    }
  }
  if (s.accountId && !ownerFound) {
    findings.push(`This server's owner accountId (${s.accountId}) does not match any account on this node - the owner cannot administer it, which shows up as a permission error for everyone including the owner.`);
  }
  if (findings.length === 0) {
    findings.push(subusers.length === 0 ? "No subusers are configured on this server." : "All subusers resolve to real accounts on this node.");
  }

  res.json({
    id,
    nodeName: config.nodeName || null,
    owner: ownerFound
      ? { accountId: s.accountId, account: ownerFound.file.replace(/\.json$/, ""), email: ownerFound.data.email || null, existsOnThisNode: true }
      : { accountId: s.accountId || null, account: null, email: null, existsOnThisNode: false },
    subuserCount: subusers.length,
    subusers,
    findings,
  });
});

// GET /agent/server/:id/backups
// UI: "Server > Get Backups" - the backup archives held for this server, with
// size and timestamp, plus how many slots the server's plan allows and any
// live backup progress. Covers "my backups are gone", "backup failed" and
// "can you restore my world from a backup", all of which previously meant
// looking in backups/{id}/ by hand. Source: backups/{id}/*.zip +
// scripts/backups.js (getBackupSlots, getBackupProgress).
router.get("/server/:id/backups", async (req, res) => {
  const id = req.params.id;
  if (!fs.existsSync(`servers/${id}/server.json`)) {
    return res.status(404).json({ error: "Server not found", reason: "server_not_found" });
  }

  const archives = [];
  try {
    for (const f of fs.readdirSync(`backups/${id}`)) {
      const full = `backups/${id}/${f}`;
      let size = null;
      let modifiedAt = null;
      try {
        const st = fs.statSync(full);
        size = st.size;
        modifiedAt = st.mtime;
      } catch (err) {
        /* skip stat */
      }
      // Backup archives are named "{epochMillis}.zip" by scripts/backups.js.
      const stamp = parseInt(f.replace(/\.zip$/, ""), 10);
      archives.push({
        file: f,
        bytes: size,
        modifiedAt,
        takenAt: Number.isFinite(stamp) && stamp > 1000000000000 ? new Date(stamp) : null,
      });
    }
  } catch (err) {
    /* no backups dir for this server */
  }
  archives.sort((a, b) => (b.takenAt?.getTime?.() || 0) - (a.takenAt?.getTime?.() || 0));

  let slots = null;
  try {
    slots = await backups.getBackupSlots(id);
  } catch (err) {
    /* slot lookup unavailable */
  }
  let progress = null;
  try {
    progress = backups.getBackupProgress(id);
  } catch (err) {
    /* no progress tracking */
  }

  const newest = archives[0] || null;
  const findings = [];
  if (archives.length === 0) {
    findings.push("No backups exist for this server on this node.");
  } else if (newest?.takenAt) {
    const ageDays = Math.floor((Date.now() - newest.takenAt.getTime()) / 86400000);
    findings.push(`${archives.length} backup(s); the newest is ${ageDays} day(s) old (${newest.takenAt.toISOString().slice(0, 10)}).`);
    if (ageDays > 7) findings.push("The newest backup is over a week old - the backup cycle may not be running for this server.");
  }

  // A backup is a zip written to the same volume, so a failed backup is very
  // often just no room for it. zip's own exit code 14 means exactly that, and
  // it reaches the customer as an opaque "Zip failed with code 14".
  try {
    if (typeof fs.statfsSync === "function" && newest?.bytes) {
      const st = fs.statfsSync("backups");
      const available = st.bavail * st.bsize;
      if (available < newest.bytes * 1.5) {
        findings.push(
          `Only ${(available / 1024 / 1024 / 1024).toFixed(2)}GB is free on the backup volume while the last backup was ${(newest.bytes / 1024 / 1024 / 1024).toFixed(2)}GB - there is not comfortably room for another. A backup that fails for this reason surfaces to the customer as "Zip failed with code 14", which is zip's own out-of-space code, not a corrupt world.`
        );
      }
    }
  } catch (err) {
    /* volume stats unavailable */
  }

  // Servers on a 6-hourly cycle accumulate a lot of these; the newest handful
  // is what a restore decision actually needs.
  const listed = archives.slice(0, 20);
  res.json({
    id,
    backupCount: archives.length,
    totalBytes: archives.reduce((sum, a) => sum + (a.bytes || 0), 0),
    archives: listed,
    archivesTruncated: archives.length > listed.length,
    slots,
    progress,
    findings,
  });
});

// GET /agent/server/:id/schedules
// UI: "Server > Get Schedules" - this server's scheduled tasks (user and
// system), each with its cron expression and next/last run, alongside the
// node's own current time and UTC offset. Schedules are stored and fired in
// the node's clock, so "my server restarts at a time I never set" is normally
// a clock/timezone offset rather than a bad schedule - which needs both halves
// side by side to see. Source: assets/schedules.json via scripts/schedules.js
// plus the node process's own clock.
router.get("/server/:id/schedules", (req, res) => {
  const id = req.params.id;
  if (!fs.existsSync(`servers/${id}/server.json`)) {
    return res.status(404).json({ error: "Server not found", reason: "server_not_found" });
  }

  let userTasks = [];
  let systemTasks = [];
  try {
    userTasks = schedules.getServerTasks(id) || [];
  } catch (err) {
    /* schedules unavailable */
  }
  try {
    systemTasks = schedules.getServerSystemTasks(id) || [];
  } catch (err) {
    /* schedules unavailable */
  }

  const now = new Date();
  const offsetMinutes = -now.getTimezoneOffset();
  const findings = [];
  if (offsetMinutes !== 0) {
    findings.push(
      `This node's clock is not UTC - it runs at UTC${offsetMinutes >= 0 ? "+" : ""}${(offsetMinutes / 60).toFixed(1)}h (${
        Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown zone"
      }). A cron expression the customer read as their own local time will fire at a different wall-clock time than they expect, which is the usual cause of "my server restarts at the wrong time".`
    );
  }
  const restartish = [...userTasks, ...systemTasks].filter((t) => /restart|stop|backup/i.test(`${t.type || ""} ${t.name || ""}`));
  if (restartish.length > 0) {
    findings.push(`${restartish.length} task(s) on this server restart, stop or back it up on a schedule: ${restartish.map((t) => `"${t.name}" (${t.schedule})`).join(", ")}.`);
  }
  if (userTasks.length === 0 && systemTasks.length === 0) {
    findings.push("This server has no scheduled tasks, so a schedule cannot explain unexpected restarts or stops.");
  }

  res.json({
    id,
    nodeTime: now,
    nodeUtcOffsetMinutes: offsetMinutes,
    nodeTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
    userTasks,
    systemTasks,
    findings,
  });
});

// GET /agent/server/:id/plugins
// UI: "Server > Get Plugins And Mods" - the jars actually installed in this
// server's plugins/ and mods/ folders, with size and install time, and the
// Geyser/Floodgate crossplay pair called out with the Geyser build number this
// node currently ships. Crossplay is the single biggest ticket category on
// this panel and the answer is almost always "which Geyser build is on the
// server vs which one is current". Source: servers/:id/plugins + /mods
// listings and assets/jars' stamped geyser-spigot-<base64>.jar name.
router.get("/server/:id/plugins", (req, res) => {
  const id = req.params.id;
  const base = `servers/${id}`;
  if (!fs.existsSync(`${base}/server.json`)) {
    return res.status(404).json({ error: "Server not found", reason: "server_not_found" });
  }
  const s = readJSON(`${base}/server.json`);

  const listJars = (sub) => {
    try {
      return fs
        .readdirSync(`${base}/${sub}`, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.jar(\.disabled)?$/i.test(e.name))
        .slice(0, 500)
        .map((e) => {
          const entry = { name: e.name, bytes: null, modifiedAt: null, disabled: e.name.endsWith(".disabled") };
          try {
            const st = fs.statSync(`${base}/${sub}/${e.name}`);
            entry.bytes = st.size;
            entry.modifiedAt = st.mtime;
          } catch (err) {
            /* skip */
          }
          return entry;
        });
    } catch (err) {
      return [];
    }
  };

  // assets/jars holds the loader/plugin pool this node installs from. The
  // Geyser jar's name carries base64("<build>:<isoTimestamp>"), the same
  // encoding scripts/mc.js decodes when it stamps a server's copy.
  let nodeGeyser = null;
  try {
    const stamped = fs.readdirSync("assets/jars").find((f) => f.startsWith("geyser-spigot-") && f.endsWith(".jar"));
    if (stamped) {
      nodeGeyser = { jar: stamped, build: null, releasedAt: null };
      try {
        const tag = stamped.replace("geyser-spigot-", "").replace(".jar", "");
        const decoded = Buffer.from(tag, "base64").toString("utf8");
        const colon = decoded.indexOf(":");
        if (colon !== -1) {
          nodeGeyser.build = decoded.slice(0, colon);
          nodeGeyser.releasedAt = decoded.slice(colon + 1);
        }
      } catch (err) {
        /* unstamped name */
      }
    }
  } catch (err) {
    /* no assets/jars */
  }

  const plugins = listJars("plugins");
  const mods = listJars("mods");
  const geyserJar = plugins.find((p) => p.name === "cx_geyser-spigot_Geyser.jar") || null;
  const floodgateJar = plugins.find((p) => p.name === "cx_floodgate-spigot_Floodgate.jar") || null;

  const findings = [];
  if (geyserJar && nodeGeyser?.build) {
    findings.push(
      `Geyser is installed (jar written ${geyserJar.modifiedAt ? new Date(geyserJar.modifiedAt).toISOString().slice(0, 10) : "unknown"}). This node currently ships Geyser build ${nodeGeyser.build}, and the server's copy is refreshed from it on restart - so if Bedrock players still cannot join on the current build, that is a Geyser-side gap for this Minecraft version, not a panel problem.`
    );
  }
  if (geyserJar && !floodgateJar) {
    findings.push("Geyser is installed without Floodgate - Bedrock players will be prompted for a Java account instead of joining directly.");
  }
  if (!geyserJar && (s.specialPlugins || []).includes("geyser")) {
    findings.push("server.json lists geyser in specialPlugins but the Geyser jar is not in plugins/ - crossplay is recorded as enabled but is not actually installed.");
  }
  if (mods.length > 0 && plugins.length > 0) {
    findings.push(`This server has both mods (${mods.length}) and plugins (${plugins.length}) installed - only a hybrid loader can run both; on a pure Forge/NeoForge/Fabric or pure Paper server one of those folders is being ignored.`);
  }
  if (findings.length === 0) findings.push(`${plugins.length} plugin jar(s) and ${mods.length} mod jar(s) installed.`);

  res.json({
    id,
    software: s.software || null,
    version: s.version || null,
    specialPlugins: s.specialPlugins || [],
    pluginCount: plugins.length,
    modCount: mods.length,
    plugins,
    mods,
    crossplay: {
      geyserInstalled: !!geyserJar,
      floodgateInstalled: !!floodgateJar,
      serverGeyserJarModifiedAt: geyserJar?.modifiedAt || null,
      nodeGeyser,
    },
    findings,
  });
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

// GET /agent/software/versions?software=paper&version=26.1.2
// UI: "Modpack > Get Software Versions" - which versions of a given server
// software this node can actually offer, from both the scraped download index
// (assets/scraper.json, "{software}-{version}-{channel}.jar" -> upstream URL)
// and the local jar pool (assets/jars). "Why is there no <version> for
// <software>" and "this loader shows no versions at all while the others do"
// are recurring tickets, and both are answered by which of those two sources
// has the entry. Pass `version` to check one specific version. Omitting
// `software` lists every software the index knows about.
router.get("/software/versions", (req, res) => {
  const { software, version } = req.query;
  if (software !== undefined && !pathTraversal.isSafePathSegment(software)) {
    return res.status(400).json({ error: "Invalid software" });
  }
  if (version !== undefined && !pathTraversal.isSafePathSegment(version)) {
    return res.status(400).json({ error: "Invalid version" });
  }

  const index = readJSON("assets/scraper.json");
  const indexKeys = Object.keys(index || {});
  let localJars = [];
  try {
    localJars = fs.readdirSync("assets/jars").filter((f) => f.endsWith(".jar"));
  } catch (err) {
    /* no jar pool */
  }

  // "{software}-{version}[-{channel}].jar" - the channel suffix is optional
  // and the version itself contains dots but never a dash.
  const parse = (name) => {
    const m = /^([a-z0-9_]+)-([0-9][^-]*)(?:-([a-z]+))?\.jar$/i.exec(name);
    return m ? { software: m[1].toLowerCase(), version: m[2], channel: m[3] || null } : null;
  };

  if (!software) {
    const bySoftware = {};
    for (const key of indexKeys) {
      const p = parse(key);
      if (!p) continue;
      bySoftware[p.software] = (bySoftware[p.software] || 0) + 1;
    }
    return res.json({ softwareCounts: bySoftware, indexedJarCount: indexKeys.length, localJarCount: localJars.length });
  }

  const want = String(software).toLowerCase();
  const indexed = indexKeys.map(parse).filter((p) => p && p.software === want);
  const local = localJars.map(parse).filter((p) => p && p.software === want);

  // The local jar pool uses "*" for a build qualifier ("1.21.10*recommended"),
  // so fold those into the plain version rather than listing each as its own
  // version - they are the same Minecraft version, not different ones.
  const baseOf = (v) => String(v).split("*")[0];
  const localByBase = new Map();
  for (const p of local) {
    const base = baseOf(p.version);
    if (!localByBase.has(base)) localByBase.set(base, new Set());
    const qualifier = p.version.includes("*") ? p.version.split("*")[1] : p.channel;
    if (qualifier) localByBase.get(base).add(qualifier);
  }

  const allBases = new Set([...indexed.map((p) => baseOf(p.version)), ...localByBase.keys()]);
  const versions = Array.from(allBases).map((v) => {
    const indexedHere = indexed.filter((p) => baseOf(p.version) === v);
    return {
      version: v,
      channels: Array.from(new Set(indexedHere.map((p) => p.channel).filter(Boolean))),
      localBuilds: Array.from(localByBase.get(v) || []),
      inDownloadIndex: indexedHere.length > 0,
      jarPresentLocally: localByBase.has(v),
    };
  });

  const findings = [];
  if (versions.length === 0) {
    findings.push(`This node knows no versions at all for "${want}" - either the name is wrong, or the scraper has never successfully indexed this software (which is what makes one loader show an empty version list while every other loader is fine).`);
  } else if (indexed.length === 0) {
    findings.push(
      `"${want}" has ${localJars.length ? local.length : 0} jar(s) in the local pool but NO entries in the scraped download index - nothing new for this software can be offered or fetched until the scraper indexes it again. This is the shape behind "every other loader lists versions but this one shows nothing".`
    );
  }
  if (version) {
    const hit = versions.find((v) => v.version === version);
    if (!hit) {
      findings.push(`${want} ${version} is NOT available on this node. It is neither in the download index nor in the local jar pool, so the panel cannot offer it - usually the upstream release is newer than this node's last successful scrape.`);
    } else if (!hit.jarPresentLocally) {
      findings.push(`${want} ${version} is in the download index but has not been downloaded to this node yet - the first server to select it will fetch it.`);
    } else {
      findings.push(`${want} ${version} is available on this node and its jar is already downloaded.`);
    }
  }
  if (findings.length === 0) findings.push(`${versions.length} version(s) of ${want} are available on this node.`);

  // Newest first, comparing version numbers segment-by-segment rather than as
  // strings (a plain string sort puts "1.9.4" above "1.21.9"). A "*qualifier"
  // suffix - the jar pool's separator for pre/beta/recommended builds - sorts
  // below the plain release of the same version.
  const versionKey = (v) => {
    const [num, qualifier] = String(v).split("*");
    return { parts: num.split(".").map((n) => parseInt(n, 10) || 0), qualifier: qualifier || "" };
  };
  versions.sort((a, b) => {
    const ka = versionKey(a.version);
    const kb = versionKey(b.version);
    const len = Math.max(ka.parts.length, kb.parts.length);
    for (let i = 0; i < len; i++) {
      const diff = (kb.parts[i] || 0) - (ka.parts[i] || 0);
      if (diff !== 0) return diff;
    }
    return ka.qualifier.localeCompare(kb.qualifier);
  });
  res.json({
    software: want,
    requestedVersion: version || null,
    versionCount: versions.length,
    versions,
    findings,
  });
});

// ---------------------------------------------------------------------------
// Infrastructure
// ---------------------------------------------------------------------------

// GET /agent/node/capacity
// UI: "Node > Get Capacity" - max vs. current server count on this node.
// Source: assets/data.json, refreshed against a live count of the servers/
// directory (same figures GET /node/ already reports to Observer).
router.get("/node/capacity", (req, res) => {
  res.json({
    maxServers: config.maxServers,
    numServers: fs.readdirSync("servers").length,
  });
});

// GET /agent/node/health
// UI: "Node > Get Health Status" - a live snapshot of the node answering the
// request: uptime, load, memory, free disk on the volume holding servers/, and
// how many servers the supervisor expects to be running vs. how many actually
// are. There is still no cross-node heartbeat (a node that is fully down
// cannot answer this at all - that itself is the signal), but "is this node
// healthy right now" was previously unanswerable even when it *was* up, which
// is what turned every partial outage into guesswork.
router.get("/node/health", (req, res) => {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();

  let disk = null;
  try {
    // statfsSync is available from Node 18.15; skip rather than fail if not.
    if (typeof fs.statfsSync === "function") {
      const st = fs.statfsSync("servers");
      const blockSize = st.bsize;
      disk = {
        totalBytes: st.blocks * blockSize,
        freeBytes: st.bfree * blockSize,
        availableBytes: st.bavail * blockSize,
        percentUsed: st.blocks ? Math.round(((st.blocks - st.bfree) / st.blocks) * 100) : null,
      };
    }
  } catch (err) {
    /* volume stats unavailable */
  }

  let serverIds = [];
  try {
    serverIds = fs.readdirSync("servers").filter((d) => fs.existsSync(`servers/${d}/server.json`));
  } catch (err) {
    /* servers dir unreadable */
  }
  const data = readJSON("assets/data.json");
  const stateDetails = data.serverStateDetails || {};
  let running = 0;
  let expectedRunning = 0;
  const drifted = [];
  for (const id of serverIds) {
    const isRunning = String(mc.getState(id)) === "true";
    const should = stateDetails[id] === undefined ? null : stateDetails[id].shouldBeRunning === true;
    if (isRunning) running++;
    if (should) expectedRunning++;
    if (should !== null && should !== isRunning) drifted.push({ id, shouldBeRunning: should, running: isRunning });
  }

  const findings = [];
  if (disk && disk.percentUsed !== null && disk.percentUsed >= 95) {
    findings.push(`The volume holding servers/ is ${disk.percentUsed}% full - server starts, world saves, uploads, extractions and backups will all start failing at this level.`);
  } else if (disk && disk.percentUsed !== null && disk.percentUsed >= 85) {
    findings.push(`The volume holding servers/ is ${disk.percentUsed}% full.`);
  }
  if (freeMem / totalMem < 0.1) {
    findings.push(`Only ${((freeMem / totalMem) * 100).toFixed(1)}% of this node's RAM is free - new server containers may fail to start or be OOM-killed.`);
  }
  if (drifted.length > 0) {
    findings.push(`${drifted.length} server(s) are not in the state the supervisor expects: ${drifted.slice(0, 10).map((d) => `${d.id} (should be ${d.shouldBeRunning ? "running" : "stopped"})`).join(", ")}${drifted.length > 10 ? ", …" : ""}. Widespread drift is what a node-level stall looks like from the outside.`);
  }
  if (os.loadavg()[0] > os.cpus().length * 2) {
    findings.push(`1-minute load average (${os.loadavg()[0].toFixed(2)}) is more than twice the CPU count (${os.cpus().length}) - the node is heavily oversubscribed and everything on it will feel slow or unresponsive.`);
  }
  if (findings.length === 0) findings.push("This node looks healthy: disk, memory and load are within normal range and supervisor state matches reality.");

  res.json({
    nodeName: config.nodeName || null,
    uptimeSeconds: Math.round(os.uptime()),
    processUptimeSeconds: Math.round(process.uptime()),
    loadAverage: os.loadavg(),
    cpuCount: os.cpus().length,
    memory: { totalBytes: totalMem, freeBytes: freeMem, percentUsed: Math.round(((totalMem - freeMem) / totalMem) * 100) },
    disk,
    servers: { total: serverIds.length, running, expectedRunning, drifted },
    maxServers: config.maxServers ? parseInt(config.maxServers, 10) : null,
    nodeTime: new Date(),
    findings,
  });
});

// GET /agent/node/storageReport
// UI: "Node > Get Storage Report" - every server on this node ranked by disk
// use, plus backups, against the volume's free space and the per-server
// limit. A node filling up does not fail politely: it corrupts world saves,
// breaks backups ("Zip failed with code 14" is zip running out of space) and
// takes out unrelated customers, and the cause is normally one server that
// has grown far past its allowance. Finding that server previously meant du
// over the whole servers/ tree by hand. Source: recursive size walk of
// servers/*/ and backups/*/ plus the volume's own free space.
router.get("/node/storageReport", async (req, res) => {
  let ids = [];
  try {
    ids = fs.readdirSync("servers").filter((d) => fs.existsSync(`servers/${d}/server.json`));
  } catch (err) {
    return res.status(500).json({ error: "Could not read servers directory" });
  }

  const limitGB = parseFloat(config.serverStorageLimit);
  const limitBytes = Number.isFinite(limitGB) ? Math.round(limitGB * 1024 * 1024 * 1024) : null;

  const rows = await Promise.all(
    ids.map(async (id) => {
      let serverBytes = 0;
      try {
        serverBytes = await files.folderSizeRecursiveAsync(`servers/${id}`);
      } catch (err) {
        /* unreadable - count as 0 */
      }
      let backupBytes = 0;
      let backupCount = 0;
      try {
        for (const f of fs.readdirSync(`backups/${id}`)) {
          backupCount++;
          try {
            backupBytes += fs.statSync(`backups/${id}/${f}`).size;
          } catch (err) {
            /* skip */
          }
        }
      } catch (err) {
        /* no backups */
      }
      const s = readJSON(`servers/${id}/server.json`);
      return {
        id,
        name: s.name || null,
        software: s.software || null,
        accountId: s.accountId || null,
        serverBytes,
        backupBytes,
        backupCount,
        totalBytes: serverBytes + backupBytes,
        overLimit: limitBytes !== null && serverBytes > limitBytes,
        percentOfLimit: limitBytes ? Math.round((serverBytes / limitBytes) * 100) : null,
      };
    })
  );
  rows.sort((a, b) => b.totalBytes - a.totalBytes);

  let disk = null;
  try {
    if (typeof fs.statfsSync === "function") {
      const st = fs.statfsSync("servers");
      disk = {
        totalBytes: st.blocks * st.bsize,
        freeBytes: st.bfree * st.bsize,
        availableBytes: st.bavail * st.bsize,
        percentUsed: st.blocks ? Math.round(((st.blocks - st.bfree) / st.blocks) * 100) : null,
      };
    }
  } catch (err) {
    /* volume stats unavailable */
  }

  const serversTotal = rows.reduce((sum, r) => sum + r.serverBytes, 0);
  const backupsTotal = rows.reduce((sum, r) => sum + r.backupBytes, 0);
  const over = rows.filter((r) => r.overLimit);
  const gb = (b) => (b / 1024 / 1024 / 1024).toFixed(2);

  const findings = [];
  if (disk && disk.percentUsed !== null && disk.percentUsed >= 90) {
    findings.push(`The volume is ${disk.percentUsed}% full with only ${gb(disk.availableBytes)}GB available. At this level world saves, uploads, extractions and backups start failing across every customer on the node, not just the one using the space.`);
  }
  if (over.length > 0) {
    findings.push(
      `${over.length} server(s) are over the ${limitGB}GB per-server limit: ${over
        .slice(0, 5)
        .map((r) => `${r.id}${r.name ? ` "${r.name}"` : ""} at ${gb(r.serverBytes)}GB (${r.percentOfLimit}%)`)
        .join(", ")}${over.length > 5 ? ", …" : ""}. This is the usual cause of a node running out of space.`
    );
  }
  if (rows.length > 0) {
    findings.push(`Largest consumer: server ${rows[0].id}${rows[0].name ? ` "${rows[0].name}"` : ""} at ${gb(rows[0].totalBytes)}GB total (${gb(rows[0].serverBytes)}GB server + ${gb(rows[0].backupBytes)}GB backups).`);
  }
  if (backupsTotal > serversTotal) {
    findings.push(`Backups (${gb(backupsTotal)}GB) take more space on this node than the servers themselves (${gb(serversTotal)}GB) - the retention/backup cycle is worth reviewing before adding disk.`);
  }
  if (findings.length === 0) findings.push("Storage on this node looks healthy.");

  res.json({
    nodeName: config.nodeName || null,
    serverCount: rows.length,
    serversTotalBytes: serversTotal,
    backupsTotalBytes: backupsTotal,
    storageLimitGB: Number.isFinite(limitGB) ? limitGB : null,
    disk,
    serversOverLimit: over.length,
    servers: rows,
    findings,
  });
});

// GET /agent/node/config
// UI: "Node > Get Configuration Health" - which optional integrations this
// node has configured, as booleans only. Never returns a secret's value: every
// entry is the presence of a config.txt key, not its contents. Nodes are
// configured individually, so "this works everywhere except us-dallas-3" is
// usually one missing key on one node - which was previously only findable by
// reading config.txt over SSH. Source: config.txt via utils.getConfig().
router.get("/node/config", (req, res) => {
  const present = (key) => typeof config[key] === "string" && config[key].trim() !== "";
  res.json({
    nodeName: config.nodeName || null,
    mode: config.mode || null,
    dockerMode: config.dockerMode === "true",
    testingMode: config.testingMode === "true",
    enableFreeTrial: config.enableFreeTrial === "true",
    enableVirusScan: config.enableVirusScan === "true",
    enableCloudflareVerify: config.enableCloudflareVerify === "true",
    maxServers: config.maxServers ? parseInt(config.maxServers, 10) : null,
    serverStorageLimit: config.serverStorageLimit ? parseFloat(config.serverStorageLimit) : null,
    idOffset: config.idOffset ? parseInt(config.idOffset, 10) : null,
    portOffset: PORT_OFFSET,
    // Presence only - never the values.
    configured: {
      googleOAuth: present("googleOAuthId") && present("googleOAuthSecret"),
      googleOAuthId: present("googleOAuthId"),
      googleOAuthSecret: present("googleOAuthSecret"),
      stripe: present("stripeKey"),
      stripeReturnUrl: present("stripeReturnUrl"),
      curseforge: present("curseforgeKey"),
      deepl: present("deeplKey"),
      cloudflare: present("cloudflareKey") && present("cloudflareZone"),
      cloudflareVerify: present("cloudflareVerifySiteKey") && present("cloudflareVerifySecretKey"),
      pepper: present("pepper"),
      forwardingPin: present("forwardingPin"),
      planProductIds: {
        basic: present("basic"),
        plus: present("plus"),
        premium: present("premium"),
        max: present("max"),
      },
    },
    findings: (() => {
      const out = [];
      if (!(present("googleOAuthId") && present("googleOAuthSecret"))) {
        out.push('Google OAuth is NOT configured on this node - anyone signing in with Google here gets "Google OAuth not configured in config.txt", even though the same login works on nodes that have it.');
      }
      if (!present("stripeKey")) out.push("No Stripe key on this node - billing, plan and subscription lookups will all fail here.");
      if (!present("curseforgeKey")) out.push("No CurseForge key - modpack search/installs sourced from CurseForge will fail on this node.");
      for (const plan of ["basic", "plus", "premium", "max"]) {
        if (!present(plan)) out.push(`No product id configured for the "${plan}" plan - servers on that plan cannot be matched to their subscription on this node.`);
      }
      if (out.length === 0) out.push("Every optional integration this node needs is configured.");
      return out;
    })(),
  });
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

module.exports = router;
