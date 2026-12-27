// Customer event history: one JSON file per account at
// logs/customers/<accountId>.json. Each file is a JSON array of events,
// oldest first, capped at MAX_EVENTS (the oldest entries drop off). Support
// reads it via GET /agent/account/events to see what a customer did and
// whether it worked.
//
// record() never throws: a logging problem must not break a customer action.
// The read-modify-write is fully synchronous, so two requests in the same
// Quartz process cannot interleave. The file is replaced with a rename so a
// crash cannot leave half a file. Never put passwords, tokens or card data in
// `details`; only short plain values are kept.
const fs = require("fs");
const path = require("path");

const MAX_EVENTS = 1000;
const DIR = "logs/customers";
const RATE_DIR = "logs/customer-event-limits";
const MAX_NONESSENTIAL = 50;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const ESSENTIAL = new Set(["server.create", "server.delete"]);
// accountId looks like "acc_" + base64url, so this also blocks "../".
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SECRET_KEY = /pass|token|salt|secret|authorization|cookie|card|cvc|iban/i;

function fileFor(accountId) {
  if (typeof accountId !== "string" || !SAFE_ID.test(accountId)) return null;
  return path.join(DIR, accountId + ".json");
}

function cleanDetails(details) {
  const out = {};
  if (!details || typeof details !== "object") return out;
  for (const key of Object.keys(details).slice(0, 20)) {
    if (SECRET_KEY.test(key) || key === "event" || key === "ts") continue;
    const v = details[key];
    if (typeof v === "string") out[key] = v.slice(0, 300);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[key] = v;
  }
  return out;
}

function readEvents(accountId) {
  const file = fileFor(accountId);
  if (!file || !fs.existsSync(file)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch (err) {
    return [];
  }
}

// Adds one event. Returns true if it was written.
function record(accountId, event, details) {
  let quotaLock;
  try {
    const file = fileFor(accountId);
    if (!file || typeof event !== "string") return false;
    fs.mkdirSync(DIR, { recursive: true });
    const now = Date.now();
    if (!ESSENTIAL.has(event)) {
      // Keep the quota independently of the 1000-event history, since a
      // burst of essential events can otherwise evict entries within a day.
      fs.mkdirSync(RATE_DIR, { recursive: true });
      const quotaFile = path.join(RATE_DIR, accountId + ".json");
      // Fail closed if another process is currently reserving this quota.
      // A leftover lock after a process crash also requires operator removal.
      quotaLock = quotaFile + ".lock";
      try { fs.mkdirSync(quotaLock); } catch (err) { quotaLock = undefined; return false; }
      let timestamps = [];
      if (fs.existsSync(quotaFile)) {
        timestamps = JSON.parse(fs.readFileSync(quotaFile, "utf8"));
        if (!Array.isArray(timestamps) || timestamps.some(t => !Number.isFinite(t))) return false;
      } else {
        // Honor recent history when the guard is first installed.
        timestamps = readEvents(accountId)
          .filter(e => e && !ESSENTIAL.has(e.event) && Number.isFinite(e.ts))
          .map(e => e.ts);
      }
      timestamps = timestamps.filter(t => t > now - WINDOW_MS);
      if (timestamps.length >= MAX_NONESSENTIAL) return false;
      timestamps.push(now);
      fs.writeFileSync(quotaFile + ".tmp", JSON.stringify(timestamps));
      fs.renameSync(quotaFile + ".tmp", quotaFile);
    }
    const events = readEvents(accountId);
    events.push({ ts: now, event, ...cleanDetails(details) });
    const trimmed = events.slice(-MAX_EVENTS);
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(trimmed));
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    console.log("customerEvents: could not write event", err && err.message);
    return false;
  } finally {
    if (quotaLock) {
      try { fs.rmdirSync(quotaLock); } catch (err) {
        console.log("customerEvents: could not release quota lock", err && err.message);
      }
    }
  }
}

// Call after the caller is authenticated. Logs one event when the response
// finishes, with the HTTP status, so failures are recorded too.
function track(req, res, account, event, details) {
  try {
    if (!account || !account.accountId) return;
    const started = Date.now();
    res.once("finish", () => {
      record(account.accountId, event, {
        ...details,
        account: req && req.headers ? req.headers.username : undefined,
        status: res.statusCode,
        ok: res.statusCode < 400,
        ms: Date.now() - started,
      });
    });
  } catch (err) {
    // never block the request
  }
}

// For results that are only known after the HTTP response (installs, expiry
// sweeps): finds the customer from the server's own record and logs there.
// The caller does not need an account object, or can pass the owner's
// accountId when the server folder has already moved (e.g. to the trashbin).
function recordForServer(serverId, event, details, ownerAccountId) {
  try {
    let accountId = ownerAccountId;
    if (!accountId) {
      const id = String(serverId);
      if (!/^[0-9]{1,9}$/.test(id)) return false;
      const file = path.join("servers", id, "server.json");
      if (!fs.existsSync(file)) return false;
      accountId = JSON.parse(fs.readFileSync(file, "utf8")).accountId;
    }
    return record(accountId, event, { serverId: String(serverId), ...details });
  } catch (err) {
    return false;
  }
}

// Newest first, with optional filters.
function list(accountId, { event, since, limit = 100, offset = 0 } = {}) {
  let events = readEvents(accountId).reverse();
  if (event) events = events.filter((e) => e.event === event);
  if (since) events = events.filter((e) => e.ts >= since);
  const total = events.length;
  const lim = Math.max(1, Math.min(MAX_EVENTS, parseInt(limit, 10) || 100));
  const off = Math.max(0, parseInt(offset, 10) || 0);
  return { total, events: events.slice(off, off + lim) };
}

module.exports = { MAX_EVENTS, MAX_NONESSENTIAL, WINDOW_MS, DIR, fileFor, record, recordForServer, track, list, readEvents };
