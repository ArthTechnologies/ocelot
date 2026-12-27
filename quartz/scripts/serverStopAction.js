// "server.stop" for /agent/actions - approval-only through Vega, never a
// low-risk MCP tool (stopping disconnects players).
//
// It used to call mc.stop() and answer "asked to stop" straight away, which
// told an operator nothing about whether the server actually went down - and
// the next step after a stop (a config edit that requires a stopped server, a
// version change) needs exactly that. This sends the same graceful `stop` the
// panel's Stop button does and then waits for the panel to see the process
// exit, reporting what really happened. It never kills anything itself: a
// server that ignores `stop` is reported as still stopping, not as stopped.

// States a graceful stop can actually act on. "installing" is left out because
// the installer path overwrites "stopping" with "starting" once the install
// finishes, so the stop would silently be lost; "disconnected" (a server the
// panel failed to reattach after a code refresh) has no console to send
// `stop` to; "stopping" is already in progress.
const STOPPABLE = new Set(["true", "starting"]);

function createStopAction(mc, options) {
  const opts = options || {};
  const timeoutMs = opts.timeoutMs || 90 * 1000;
  const pollMs = opts.pollMs || 500;
  const fs = opts.fs || require("fs");

  function plan({ serverId }) {
    const no = (reason) => ({ ok: false, reason });
    if (!/^\d+$/.test(String(serverId))) return no(`"${serverId}" is not a numeric server id.`);
    if (!fs.existsSync(`servers/${serverId}/server.json`)) return no(`No server ${serverId} exists on this node.`);
    const state = mc.getState(serverId);
    if (!state || state === "false") return no(`Server ${serverId} is already stopped.`);
    if (state === "stopping") return no(`Server ${serverId} is already stopping. Poll get_server_state until it reads "false".`);
    if (!STOPPABLE.has(state)) {
      return no(`Server ${serverId} is "${state}", which a graceful stop can't act on reliably. Wait for it to settle, then read get_server_state again.`);
    }
    return {
      ok: true,
      currentState: state,
      effect: `Sends server ${serverId} the console "stop" command so it saves and shuts down, then waits up to ${Math.round(timeoutMs / 1000)}s for the process to exit. Anyone online is disconnected.`,
      reversible: true,
    };
  }

  return {
    title: "Stop a server and wait until it is stopped",
    description:
      "Approval required through Vega. Sends the console \"stop\" command and waits for the panel to report state \"false\". The modded launcher's force-kill fallback is disabled for this stop. stopped:false means the wait expired; the server remains stopping and must not be treated as stopped. Refuses when already stopped or stopping, or installing/disconnected. Does not edit configuration or restart the server.",
    params: { serverId: "The numeric server id." },
    preflight: plan,
    execute({ serverId }) {
      const checked = plan({ serverId });
      if (!checked.ok) throw new Error(checked.reason);
      const startedAt = Date.now();
      if (mc.markDeliberateStop) mc.markDeliberateStop(serverId, "staff");
      mc.stop(serverId, { gracefulOnly: true });
      return new Promise((resolve) => {
        const timer = setInterval(() => {
          const state = mc.getState(serverId);
          const elapsedMs = Date.now() - startedAt;
          if (state === "false") {
            clearInterval(timer);
            const lastExit = mc.getLastExitInfo ? mc.getLastExitInfo(serverId) : null;
            return resolve({
              done: true,
              stopped: true,
              state,
              elapsedMs,
              lastExit,
              detail: `Server ${serverId} stopped after ${Math.round(elapsedMs / 1000)}s.`,
            });
          }
          if (elapsedMs >= timeoutMs) {
            clearInterval(timer);
            return resolve({
              done: false,
              stopped: false,
              state,
              elapsedMs,
              detail: `Server ${serverId} was asked to stop but is still "${state}" after ${Math.round(elapsedMs / 1000)}s. Nothing was force-killed. Read get_server_state again before treating it as stopped.`,
            });
          }
        }, pollMs);
      });
    },
  };
}

module.exports = { createStopAction };
