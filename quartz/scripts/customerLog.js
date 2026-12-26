// Per-account customer event log: logs/customerlogs/{accountId}.json.
//
// Support needs to answer "what happened when this customer tried to create /
// delete a server or change their subscription?" days later, after the console
// has scrolled away. Every attempt and its outcome (including failures) is
// appended here as one JSON array per account, created on the first event
// (nothing is back-filled). Read access is the admin-only /agent surface
// (MCP tool get_customer_logs); there is no customer-facing route.
//
// Rules this module keeps so callers can use it without ceremony:
//   - It NEVER throws. A logging problem must not break the customer's action,
//     so every failure is reported on the console and swallowed.
//   - Secrets never reach disk: sensitive keys are dropped, secret-looking
//     strings are masked, and every value is length/depth/size bounded.
//   - The file name comes from account.accountId but is validated first, so an
//     odd id can never become a path (no separators, no dots).
//   - Read-modify-write is fully synchronous (no await between read and
//     write), so concurrent request handlers in this single Node process cannot
//     interleave, and the write goes through a temp file + rename so a crash
//     leaves either the old or the new file, never half of one.
//
// This module deliberately requires nothing from utils.js: utils.js calls it
// (trashbin moves), and utils/accountLinking already form a require cycle.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DIR = "logs/customerlogs";
// Oldest entries are dropped past this, so one noisy account cannot grow a
// file (and every read of it) without bound.
const MAX_ENTRIES = 1000;
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_STRING = 500;
const MAX_DEPTH = 4;
const MAX_KEYS = 30;
const MAX_ITEMS = 20;

// Key names that are never stored, whatever their value. Matched as substrings
// of the lower-cased key.
const SENSITIVE_KEY_PARTS = [
  "password", "passwd", "secret", "token", "salt", "pepper", "authorization",
  "cookie", "apikey", "api_key", "api-key", "privatekey", "private_key",
  "session", "signature", "card", "cvc", "cvv", "iban", "routing",
  "account_number", "accountnumber", "payment_method", "paymentmethod",
  "credential",
];

// Values that look like credentials even under an innocent key (an error
// message that echoes a Stripe key, a Bearer header, a client secret).
const SECRET_PATTERNS = [
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/g,
  /\bwhsec_[A-Za-z0-9]+/g,
  /\b(?:pi|seti|cs)_[A-Za-z0-9]+_secret_[A-Za-z0-9]+/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}\b/g, // JWT-ish
];

function isSensitiveKey(key) {
  const k = String(key).toLowerCase();
  return SENSITIVE_KEY_PARTS.some((part) => k.includes(part));
}

function cleanString(value) {
  let s = String(value);
  for (const re of SECRET_PATTERNS) s = s.replace(re, "[redacted]");
  return s.length > MAX_STRING ? s.slice(0, MAX_STRING) + "…" : s;
}

// Bounded, JSON-safe copy of an arbitrary value with sensitive keys removed.
function sanitize(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return cleanString(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (value instanceof Error) return summarizeError(value);
  if (typeof value !== "object") return undefined; // functions, symbols, bigint
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) {
    const out = value.slice(0, MAX_ITEMS).map((v) => {
      const s = sanitize(v, depth + 1);
      return s === undefined ? null : s;
    });
    if (value.length > MAX_ITEMS) out.push(`[+${value.length - MAX_ITEMS} more]`);
    return out;
  }
  const out = {};
  let count = 0;
  for (const key of Object.keys(value)) {
    if (isSensitiveKey(key)) continue;
    if (count++ >= MAX_KEYS) {
      out["…"] = "[more keys omitted]";
      break;
    }
    const s = sanitize(value[key], depth + 1);
    if (s !== undefined) out[key] = s;
  }
  return out;
}

// The diagnostic fields of an Error (including a Stripe error) and nothing
// else: never the request/response objects some SDK errors carry.
function summarizeError(err) {
  if (err === null || err === undefined) return null;
  if (typeof err !== "object") return { message: cleanString(err) };
  const out = {};
  for (const key of ["name", "type", "code", "decline_code", "param", "statusCode", "status"]) {
    if (typeof err[key] === "string" || typeof err[key] === "number") out[key] = err[key];
  }
  out.message = cleanString(err.message || "");
  const requestId = err.requestId || (err.raw && err.raw.requestId);
  if (typeof requestId === "string") out.requestId = requestId;
  if (typeof err.stack === "string") {
    out.stack = cleanString(err.stack.split("\n").slice(0, 4).join("\n"));
  }
  return out;
}

function isValidAccountId(accountId) {
  return typeof accountId === "string" && ACCOUNT_ID_RE.test(accountId);
}

function fileFor(accountId) {
  return path.join(DIR, accountId + ".json");
}

// Cross-process lock. Quartz normally runs one worker per node (the
// supervisor only respawns after the old one exits), but a hot reload, a
// manual second `node run` or tooling could overlap, and a read-modify-write
// would then lose entries. The lock is an O_EXCL file next to the log. It
// is taken with a short bounded wait (never indefinitely - a customer action
// must not hang on logging) and a lock older than STALE_LOCK_MS is treated as
// left behind by a crashed process and taken over.
const LOCK_WAIT_MS = 500;
const STALE_LOCK_MS = 10000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

function acquireLock(lockFile) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      try { fs.writeSync(fd, String(process.pid)); } catch (_) { /* informational only */ }
      return fd;
    } catch (e) {
      if (!e || e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lockFile).mtimeMs > STALE_LOCK_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch (_) { /* lock vanished between calls: retry */ }
      if (Date.now() >= deadline) return null;
      Atomics.wait(sleeper, 0, 0, 5);
    }
  }
}

function releaseLock(fd, lockFile) {
  try { fs.closeSync(fd); } catch (_) { /* ignore */ }
  try { fs.unlinkSync(lockFile); } catch (_) { /* ignore */ }
}

// Appends one entry. Returns true when it was written. `entry.account` should
// be the account file stem that performed or owns the action: accountIds are
// not guaranteed unique (see read()), so it is what keeps two customers who
// share an id apart.
function record(accountId, entry) {
  let lockFd = null;
  let lockFile = null;
  try {
    if (!isValidAccountId(accountId)) return false;
    const safe = sanitize({ ts: new Date().toISOString(), ...entry });
    fs.mkdirSync(DIR, { recursive: true });
    const file = fileFor(accountId);
    lockFile = file + ".lock";
    lockFd = acquireLock(lockFile);
    if (lockFd === null) throw new Error("log is locked by another process");

    let entries = [];
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!Array.isArray(parsed)) throw new Error("not an array");
        entries = parsed;
      } catch (e) {
        // Keep the unreadable file for a human instead of overwriting it.
        try {
          fs.renameSync(file, path.join(DIR, `${accountId}.corrupt-${Date.now()}.json`));
        } catch (renameErr) {
          console.error("customerLog: could not set aside unreadable log for " + accountId);
        }
        entries = [];
      }
    }
    entries.push(safe);
    if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);

    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(entries, null, 2));
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) { /* nothing to clean */ }
      throw e;
    }
    return true;
  } catch (e) {
    console.error("customerLog: could not record " + (entry && entry.event) + ": " + (e && e.message));
    return false;
  } finally {
    if (lockFd !== null) releaseLock(lockFd, lockFile);
  }
}

// A target is an accountId string, or { accountId, account } where `account`
// is the account file stem (e.g. "email:a@b.com"). Duplicates collapse.
function uniqueTargets(targets) {
  const list = Array.isArray(targets) ? targets : [targets];
  const seen = new Set();
  const out = [];
  for (const t of list) {
    const accountId = t && typeof t === "object" ? t.accountId : t;
    const stem = t && typeof t === "object" && typeof t.account === "string" && t.account ? t.account : null;
    if (!isValidAccountId(accountId)) continue;
    const key = accountId + "\u0000" + (stem || "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ accountId, account: stem });
  }
  return out;
}

// Starts a tracked action: writes an "attempt" entry now, and an "outcome"
// entry when finish() / trackResponse() settles it. `accountIds` is usually one
// id; pass the actor and the server owner when they differ so both see it.
// Safe to call with no valid id (solo mode, unmigrated account): everything
// becomes a no-op.
function begin(accountIds, event, details) {
  const ids = uniqueTargets(accountIds);
  const attemptId = crypto.randomBytes(6).toString("hex");
  const startedAt = Date.now();
  let notes = {};
  let done = false;

  const write = (extra) => {
    for (const t of ids) record(t.accountId, { event, attemptId, ...(t.account ? { account: t.account } : {}), ...extra });
  };
  write({ phase: "attempt", details });

  const handle = {
    attemptId,
    // Adds diagnostic detail to the eventual outcome entry.
    note(more) {
      try { notes = { ...notes, ...(more || {}) }; } catch (_) { /* ignore */ }
      return handle;
    },
    // Records an error for the outcome entry (Stripe/Node errors included).
    error(err) {
      notes = { ...notes, error: summarizeError(err) };
      return handle;
    },
    finish(outcome, extra) {
      if (done) return;
      done = true;
      write({
        phase: "outcome",
        outcome,
        durationMs: Date.now() - startedAt,
        ...notes,
        ...(extra || {}),
      });
    },
    // Settles the action from the HTTP response: < 400 success, otherwise
    // failure with the status and the response's own msg/error text. A request
    // that closes before a response was sent is recorded as "aborted".
    trackResponse(res) {
      if (!res || typeof res.on !== "function") return handle;
      let message = null;
      const capture = (body) => {
        try {
          if (body && typeof body === "object") {
            const text = body.msg || (typeof body.error === "string" ? body.error : null) || body.reason;
            if (typeof text === "string") message = text;
          }
        } catch (_) { /* ignore */ }
      };
      for (const method of ["json", "send"]) {
        const original = res[method];
        if (typeof original !== "function") continue;
        res[method] = function (body) {
          capture(body);
          return original.apply(this, arguments);
        };
      }
      res.on("close", () => {
        const status = res.statusCode;
        if (res.writableFinished === false || res.headersSent === false) {
          handle.finish("aborted", { httpStatus: status });
        } else {
          handle.finish(status < 400 ? "success" : "failure", {
            httpStatus: status,
            ...(message ? { message } : {}),
          });
        }
      });
      return handle;
    },
  };
  return handle;
}

// Account file stem of the account that has `accountId` AND lists the server,
// or null when none/ambiguous. Used to attribute the owner's copy of a delete
// to the right customer when two share an accountId.
function findOwnerStem(accountId, serverId) {
  try {
    if (!isValidAccountId(accountId)) return null;
    const hits = [];
    for (const f of fs.readdirSync("accounts")) {
      if (!f.endsWith(".json")) continue;
      let a;
      try { a = JSON.parse(fs.readFileSync("accounts/" + f, "utf8")); } catch (_) { continue; }
      if (a && a.accountId === accountId && Array.isArray(a.servers) && a.servers.some((v) => String(v) === String(serverId))) {
        hits.push(f.replace(/\.json$/, ""));
      }
    }
    return hits.length === 1 ? hits[0] : null;
  } catch (_) {
    return null;
  }
}

// Newest-first page of one account's entries. Never throws for a missing file.
function read(accountId, options = {}) {
  if (!isValidAccountId(accountId)) return { accountId, total: 0, entries: [], nextOffset: null, invalidAccountId: true };
  const limit = Math.min(Math.max(parseInt(options.limit, 10) || 100, 1), 500);
  const offset = Math.max(parseInt(options.offset, 10) || 0, 0);
  const file = fileFor(accountId);
  if (!fs.existsSync(file)) return { accountId, total: 0, entries: [], nextOffset: null };

  let all;
  try {
    all = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(all)) throw new Error("not an array");
  } catch (e) {
    return { accountId, total: 0, entries: [], nextOffset: null, unreadable: true, error: cleanString(e.message) };
  }

  // Two customers can share an accountId (it is derived from only the first
  // seven characters of the login name), so the file may hold both. When the
  // caller names the account file stem, only that account's entries are
  // returned; entries with no stem are returned only if `includeUnattributed`.
  let list = all.slice().reverse();
  if (typeof options.account === "string" && options.account) {
    list = list.filter((e) => e && (e.account === options.account || (!e.account && options.includeUnattributed)));
  }
  if (options.event) list = list.filter((e) => e && e.event === options.event);
  if (options.outcome) list = list.filter((e) => e && (e.outcome === options.outcome || e.phase === options.outcome));
  if (options.since) {
    const since = Date.parse(options.since);
    if (!Number.isNaN(since)) list = list.filter((e) => e && Date.parse(e.ts) >= since);
  }
  const page = list.slice(offset, offset + limit);
  return {
    accountId,
    total: list.length,
    returned: page.length,
    entries: page,
    nextOffset: offset + page.length < list.length ? offset + page.length : null,
  };
}

module.exports = {
  DIR,
  MAX_ENTRIES,
  isValidAccountId,
  sanitize,
  summarizeError,
  record,
  begin,
  read,
  findOwnerStem,
};
