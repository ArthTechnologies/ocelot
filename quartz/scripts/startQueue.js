// Paced server starts. The boot auto-start and the watchdog's retries used to
// fire independent timers, so after a Quartz restart or a node-wide fault dozens
// of `docker run`s could start at once. Everything here is dependency-free so a
// test can drive it with fake timers.
//
// `shouldStart(id)` is asked again right before a start, so a Stop that lands
// while a server waits in the queue wins. A start counts as finished when
// `isSettled(id)` is true (online, or back to stopped) or after `timeoutMs`,
// so one stuck server cannot stall the queue.

function createStartQueue(deps) {
  const maxConcurrent = deps.maxConcurrent || 2;
  const spacingMs = deps.spacingMs === undefined ? 10000 : deps.spacingMs;
  const timeoutMs = deps.timeoutMs || 10 * 60 * 1000;
  const setT = deps.setTimeout || setTimeout;
  const clearT = deps.clearTimeout || clearTimeout;
  const now = deps.now || Date.now;
  const waiting = [];
  const active = new Map(); // id -> { startedAt }
  let lastStartAt = -Infinity;
  let timer = null;

  function key(id) { return String(id); }

  function pump() {
    if (timer) { clearT(timer); timer = null; }
    // Retire finished starts first.
    for (const [id, info] of Array.from(active)) {
      if (deps.isSettled(id) || now() - info.startedAt >= timeoutMs) active.delete(id);
    }
    while (waiting.length && active.size < maxConcurrent) {
      const wait = lastStartAt + spacingMs - now();
      if (wait > 0) break;
      const id = waiting.shift();
      if (!deps.shouldStart(id)) continue;
      lastStartAt = now();
      active.set(id, { startedAt: lastStartAt });
      try { deps.start(id); } catch (error) { active.delete(id); if (deps.onError) deps.onError(id, error); }
    }
    if (waiting.length || active.size) {
      const wait = Math.max(1000, Math.min(5000, spacingMs - (now() - lastStartAt)));
      timer = setT(pump, wait);
      if (timer && timer.unref) timer.unref();
    }
  }

  return {
    // Queue a start unless that server is already queued or starting.
    enqueue(id) {
      const k = key(id);
      if (waiting.includes(k) || active.has(k)) return false;
      waiting.push(k);
      pump();
      return true;
    },
    // True while the server is waiting for, or in, a start: the watchdog
    // counts no failure for it, since it has not been tried yet.
    isPending(id) { return waiting.includes(key(id)) || active.has(key(id)); },
    cancel(id) {
      const i = waiting.indexOf(key(id));
      if (i !== -1) waiting.splice(i, 1);
    },
    size() { return { waiting: waiting.length, active: active.size }; },
  };
}

module.exports = { createStartQueue };
