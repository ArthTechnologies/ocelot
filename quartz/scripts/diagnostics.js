// In-memory ring buffers that make failures inside the panel observable from
// outside it (the /agent routes), instead of only ever reaching stdout.
//
// Why this exists: run.js's process-wide unhandledRejection/uncaughtException
// handlers log and carry on. That keeps one bad callback from taking every
// customer server down with it, but it also means a pipeline that throws
// halfway (a modpack install hitting "exec is not defined", say) just stops -
// no error reaches whoever is waiting on it, and from outside it looks
// exactly like a hang. Everything recorded here is bounded and lives only in
// memory; nothing is persisted and nothing here is read on a request path.
//
// No dependencies on purpose: run.js requires this from inside its console
// wrapper, before any other module is loaded.

const util = require("util");

const MAX_PROCESS_ERRORS = 100;
const MAX_CONSOLE_LINES = 3000;
const MAX_TRACE_EVENTS = 600;

const processErrors = [];
const consoleLines = [];
const installTraces = {};

function tail(value, max = 4000) {
  if (value === undefined || value === null) return null;
  const s = String(value);
  return s.length > max ? "…" + s.slice(s.length - max) : s;
}

function pushBounded(list, item, max) {
  list.push(item);
  if (list.length > max) list.splice(0, list.length - max);
}

// kind: "unhandledRejection" | "uncaughtException"
function recordProcessError(kind, err) {
  pushBounded(
    processErrors,
    {
      at: Date.now(),
      kind,
      message: err && err.message ? err.message : tail(util.inspect(err), 1000),
      stack: err && err.stack ? tail(err.stack, 3000) : null,
    },
    MAX_PROCESS_ERRORS
  );
}

function getProcessErrorsSince(sinceMs = 0) {
  return processErrors.filter((e) => e.at >= sinceMs).map((e) => ({ ...e }));
}

function recordConsoleLine(level, args) {
  let text;
  try {
    text = util.format(...args);
  } catch (e) {
    text = "[unformattable log line]";
  }
  pushBounded(consoleLines, { at: Date.now(), level, text: tail(text, 2000) }, MAX_CONSOLE_LINES);
}

// Panel console lines since a moment, optionally only those containing one of
// `needles` (e.g. a server id) - the modpack checker filters to its own slot
// so a diagnostics payload never carries other customers' log lines.
function getConsoleLinesSince(sinceMs = 0, needles = null, max = 400) {
  let lines = consoleLines.filter((l) => l.at >= sinceMs);
  if (needles && needles.length) {
    lines = lines.filter((l) => needles.some((n) => l.text.includes(n)));
  }
  return lines.slice(-max).map((l) => ({ ...l }));
}

// A timestamped, step-by-step record of one modpack install for one server
// id - reset at the start of every downloadModpack() call.
function resetInstallTrace(id) {
  installTraces[id] = { startedAt: Date.now(), truncated: false, events: [] };
}

function traceInstall(id, step, data = {}) {
  if (!installTraces[id]) resetInstallTrace(id);
  const trace = installTraces[id];
  if (trace.events.length >= MAX_TRACE_EVENTS) {
    trace.truncated = true;
    return;
  }
  // Reserved fields last, so a data key can never overwrite the event's own.
  trace.events.push({ ...data, t: Date.now() - trace.startedAt, at: Date.now(), step });
}

function getInstallTrace(id) {
  const trace = installTraces[id];
  if (!trace) return null;
  return {
    startedAt: trace.startedAt,
    truncated: trace.truncated,
    eventCount: trace.events.length,
    lastStep: trace.events.length ? trace.events[trace.events.length - 1].step : null,
    events: trace.events.map((e) => ({ ...e })),
  };
}

module.exports = {
  tail,
  recordProcessError,
  getProcessErrorsSince,
  recordConsoleLine,
  getConsoleLinesSince,
  resetInstallTrace,
  traceInstall,
  getInstallTrace,
};
