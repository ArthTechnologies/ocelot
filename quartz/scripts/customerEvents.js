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
    if (SECRET_KEY.test(key)) continue;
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
  try {
    const file = fileFor(accountId);
    if (!file || typeof event !== "string") return false;
    fs.mkdirSync(DIR, { recursive: true });
    const events = readEvents(accountId);
    events.push({ ts: Date.now(), event, ...cleanDetails(details) });
    const trimmed = events.slice(-MAX_EVENTS);
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(trimmed));
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    console.log("customerEvents: could not write event", err && err.message);
    return false;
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

module.exports = { MAX_EVENTS, DIR, fileFor, record, track, list, readEvents };
