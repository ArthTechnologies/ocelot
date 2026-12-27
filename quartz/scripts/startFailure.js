// Startup failures: catching flags the JVM will refuse, explaining a server
// that died before the panel could attach to it, and deciding when the
// watchdog in run.js should stop retrying.
//
// Ticket #617: a customer saved "-XmX4G" (capital X). The JVM rejected it in
// 0.3 s on every start, `docker attach` then failed with "cannot attach to a
// stopped container", and that was the only line the panel ever showed. The
// watchdog never counted a start that never reached "running" as a failure,
// so it relaunched every 3 minutes forever, leaving thousands of exited
// containers behind. Everything here is dependency-free (docker access is
// injected) so tests can load it without config.txt or Docker.

const UNIT_BYTES = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
const HEAP_FLAG = /^-Xm([sx])(\d+)([kKmMgG]?)$/;
const GiB = 1024 ** 3;

function heapBytes(match) {
  return Number(match[2]) * UNIT_BYTES[match[3].toLowerCase()];
}

function suggestHeapFlag(token) {
  // "-XmX4G" / "-xmx4g" / "-XMX4G" -> "-Xmx4G"
  const kind = token.charAt(3).toLowerCase();
  return "-Xm" + kind + token.slice(4).toUpperCase();
}

// Returns { ok: true } or { ok: false, msg }. `maxRamGB` (the plan's memory,
// see mc.allocatedRamGB) is only enforced when given: setStartupFlags passes
// it, run() doesn't, so a server whose plan later shrank keeps booting as it
// did before rather than being stopped by this check.
function validateStartupFlags(flags, options = {}) {
  if (typeof flags !== "string") return { ok: false, msg: "Startup flags must be text." };
  const tokens = flags.trim().split(/\s+/).filter(Boolean);
  let xms = null;
  let xmx = null;
  for (const token of tokens) {
    if (!token.startsWith("-")) {
      return {
        ok: false,
        msg: `"${token}" is not a JVM flag. Every startup flag must start with "-" (the panel adds "-jar server.jar" itself).`,
      };
    }
    if (/^-xm[sx]/i.test(token)) {
      const match = HEAP_FLAG.exec(token);
      if (!match) {
        const hint = /^-xm[sx]\d+[kmg]?$/i.test(token) ? ` Did you mean ${suggestHeapFlag(token)}?` : "";
        return {
          ok: false,
          msg: `"${token}" is not a valid memory flag; Java would refuse to start.${hint} Use -Xmx for the maximum and -Xms for the starting memory, e.g. -Xmx4G.`,
        };
      }
      if (heapBytes(match) < 1024 * 1024) {
        return {
          ok: false,
          msg: `"${token}" is too small; Java reads a number without a unit as bytes. Add a unit, e.g. ${token}G.`,
        };
      }
      if (match[1] === "s") xms = { token, bytes: heapBytes(match) };
      else xmx = { token, bytes: heapBytes(match) };
      continue;
    }
    if (/^-xx:/i.test(token) && !/^-XX:([+-][A-Za-z0-9_]+|[A-Za-z0-9_]+=\S+)$/.test(token)) {
      return {
        ok: false,
        msg: `"${token}" is not a valid -XX option; Java would refuse to start. Use -XX:+Name, -XX:-Name or -XX:Name=value (case-sensitive).`,
      };
    }
  }
  if (xms && xmx && xms.bytes > xmx.bytes) {
    return {
      ok: false,
      msg: `${xms.token} is larger than ${xmx.token}; Java refuses to start when the starting memory exceeds the maximum.`,
    };
  }
  const maxRamGB = Number(options.maxRamGB);
  if (xmx && Number.isFinite(maxRamGB) && maxRamGB > 0 && xmx.bytes > maxRamGB * GiB) {
    return {
      ok: false,
      msg: `${xmx.token} is more memory than this server has (${maxRamGB} GB). Use -Xmx${maxRamGB}G or less.`,
    };
  }
  return { ok: true };
}

// attachLaunch (mc.js) prints this marker on stderr between `docker run` and
// `docker attach`, so Quartz knows exactly which container it created and
// can read its logs and remove it later without touching anything else.
const CONTAINER_MARKER = /\[quartz-container\] ([0-9a-f]{12,64})\r?\n?/;

function takeContainerId(text) {
  const match = CONTAINER_MARKER.exec(text);
  if (!match) return { id: null, text };
  return { id: match[1], text: text.replace(CONTAINER_MARKER, "") };
}

// stderr is a byte stream: Docker's marker can be split across data events.
function createContainerOutputReader(onId, onText) {
  const { StringDecoder } = require("string_decoder");
  const decoder = new StringDecoder("utf8");
  let pending = "";
  function drain(final) {
    let newline;
    while ((newline = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, newline + 1);
      pending = pending.slice(newline + 1);
      const parsed = takeContainerId(line);
      if (parsed.id) onId(parsed.id);
      if (parsed.text) onText(parsed.text);
    }
    // Bound memory for diagnostics that have no newline.
    if (final || pending.length > 8192) {
      if (pending) onText(pending);
      pending = "";
    }
  }
  return {
    write(chunk) { pending += decoder.write(chunk); drain(false); },
    end() { pending += decoder.end(); drain(true); },
  };
}

// The line customers most need: the JVM's own complaint if there is one,
// otherwise the last thing the process printed.
function summarizeOutput(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/cannot attach to a stopped container/i.test(line));
  const pick =
    lines.find((line) => /unrecognized|could not create the java virtual machine|invalid|error|exception/i.test(line)) ||
    lines[lines.length - 1] ||
    "";
  return pick.slice(0, 300);
}

// deps.execFile(cmd, args) -> Promise<{ stdout, stderr }> (rejects on non-zero exit).
// Reads the real exit code and output of the container Quartz started, then
// removes it only if Docker reports it exited. A container still running (e.g.
// the CLI attach died during a code refresh) is left alone.
function createStartFailureCapture(deps) {
  const execFile = deps.execFile;
  return async function captureExit(containerId, fallbackText) {
    const result = { exitCode: null, logs: "", message: "", removed: false };
    if (containerId && /^[0-9a-f]{12,64}$/.test(containerId)) {
      let status = null;
      try {
        const out = await execFile("docker", ["inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", containerId]);
        const [s, code] = String(out.stdout).trim().split(/\s+/);
        status = s;
        if (code !== undefined && /^-?\d+$/.test(code)) result.exitCode = Number(code);
      } catch (_) {}
      try {
        const out = await execFile("docker", ["logs", "--tail", "50", containerId]);
        result.logs = (String(out.stdout || "") + String(out.stderr || "")).trim();
      } catch (_) {}
      if (status === "exited") {
        try {
          await execFile("docker", ["rm", containerId]);
          result.removed = true;
        } catch (_) {}
      }
    }
    result.message = summarizeOutput(result.logs) || summarizeOutput(fallbackText) || "The server process exited before it finished starting.";
    return result;
  };
}

// Is this failure the node's fault (Docker down, disk full, port taken by a
// leftover container) rather than the server's own (bad flag, bad jar)? Node
// faults pass on their own, so they must never use up a server's retry budget:
// a 15-minute Docker outage used to park every server on the node for good.
const ENVIRONMENT_PATTERNS = [
  /docker daemon/i,
  /cannot connect to the docker/i,
  /port is already allocated/i,
  /no space left/i,
  /enospc/i,
  /enoent/i,
  /command not found/i,
  /spawn docker/i,
  /pull access denied|failed to pull|manifest unknown|i\/o timeout|tls handshake/i,
  /cannot allocate memory|out of memory|oom/i,
];
function classifyFailure(exitCode, message) {
  if (exitCode === 127 || exitCode === 125) return "environment";
  const text = String(message || "");
  return ENVIRONMENT_PATTERNS.some((re) => re.test(text)) ? "environment" : "server";
}

// One watchdog tick for one server. Pure: returns the updated details plus
// what to do. A start that never reached "true" is counted through
// `startFailure` (mc.getLastStartFailure), which the old true->false check
// missed.
//
// - A deliberate stop (details.deliberateStopAt, written by
//   mc.markDeliberateStop) is never a failure and is never restarted.
// - `input.startPending` (a boot start is queued or running) counts nothing:
//   the server has not been tried yet.
// - Server-caused failures back off 5, 15, 45, 120 minutes and give up after
//   MAX_RETRIES (shouldBeRunning=false, gaveUp set).
// - Node-caused failures keep retrying, backed off up to 30 minutes, and
//   never give up. They are tracked separately in environmentFailures.
const MAX_RETRIES = 6;
const RETRY_DELAY_MS = 5 * 60 * 1000;
const SERVER_BACKOFF_MS = [5, 15, 45, 120].map((m) => m * 60 * 1000);
const ENVIRONMENT_BACKOFF_MS = [5, 10, 20, 30].map((m) => m * 60 * 1000);

function backoffMs(table, failures) {
  return table[Math.min(Math.max(failures, 1), table.length) - 1];
}

function watchdogStep(previous, input) {
  const { currentState, previousState, startFailure, now, startPending } = input;
  const d = Object.assign(
    { shouldBeRunning: currentState === "true", lastState: currentState, failureCount: 0, lastFailure: null, lastSuccess: null },
    previous || {}
  );
  let action = "none";

  if (currentState === "true") {
    d.failureCount = 0;
    d.environmentFailures = 0;
    d.lastSuccess = now;
    d.shouldBeRunning = true;
    delete d.gaveUp;
    delete d.lastStartFailure;
    delete d.deliberateStopAt;
    delete d.stopReason;
    delete d.nextRetryAt;
    d.lastState = currentState;
    return { details: d, action };
  }

  // The customer (or expiry sweep, or staff) stopped it on purpose.
  if (d.deliberateStopAt) {
    d.shouldBeRunning = false;
    d.lastState = currentState;
    return { details: d, action };
  }

  const countFailure = (at) => {
    const kind = startFailure && startFailure.kind === "environment" ? "environment" : "server";
    if (kind === "environment") d.environmentFailures = (d.environmentFailures || 0) + 1;
    else d.failureCount++;
    d.lastFailure = at;
    d.lastFailureKind = kind;
    const attempts = kind === "environment" ? d.environmentFailures : d.failureCount;
    d.nextRetryAt = at + backoffMs(kind === "environment" ? ENVIRONMENT_BACKOFF_MS : SERVER_BACKOFF_MS, attempts);
  };

  if (!startPending) {
    if (currentState === "false" && previousState === "true") {
      countFailure(now);
      // The same failed boot may have happened entirely between ticks.
      if (startFailure) d.lastCountedStartFailure = startFailure.at;
    } else if (startFailure && startFailure.at > (d.lastCountedStartFailure || 0)) {
      countFailure(startFailure.at);
      d.lastCountedStartFailure = startFailure.at;
    }
  }
  if (startFailure && currentState !== "true") d.lastStartFailure = startFailure;

  if (d.shouldBeRunning && currentState === "false" && !startPending) {
    if (d.failureCount >= MAX_RETRIES) {
      d.shouldBeRunning = false;
      d.gaveUp = now;
      action = "giveUp";
    } else if (now >= (d.nextRetryAt || (d.lastFailure || 0) + RETRY_DELAY_MS)) {
      action = "restart";
    }
  }
  d.lastState = currentState;
  return { details: d, action };
}

// Boot-time migration for records written before stop intent existed. Back
// then Stop never cleared shouldBeRunning, so a server stopped just before the
// upgrade would be started again on the first boot. A stopped server with no
// failure evidence at all (no recorded start failure, no failure count) was
// stopped on purpose, so clear its flag. Returns true when it did.
function migrateLegacyStop(details, savedState, lastStartFailure) {
  if (!details || details.deliberateStopAt) return false;
  if (savedState === "true" || !details.shouldBeRunning) return false;
  if (details.gaveUp || details.lastStartFailure || lastStartFailure) return false;
  if (details.nextRetryAt) return false; // a retry is already scheduled
  details.shouldBeRunning = false;
  details.legacyStopAssumed = true;
  return true;
}

module.exports = {
  migrateLegacyStop,
  validateStartupFlags,
  takeContainerId,
  createContainerOutputReader,
  summarizeOutput,
  createStartFailureCapture,
  watchdogStep,
  classifyFailure,
  MAX_RETRIES,
  RETRY_DELAY_MS,
};
