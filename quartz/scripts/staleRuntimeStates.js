// Stale starting/stopping/installing states block node.refreshCode forever
// because nothing else clears them. This clears one only when runtime evidence
// proves no work remains (no tracked launch/download/stop, no container on the
// server directory or port, no socket on the game port). Any uncertainty stays a
// blocker. Entirely synchronous so it can run in the same tick as the refresh.
const fs = require('fs');
const { stoppingIsIdle } = require('./staleStartKillAction');
const TRANSITIONAL = ['starting', 'stopping', 'installing'];

function serverIds() {
  try { return fs.readdirSync('servers').filter(id => /^\d+$/.test(id)); } catch (_) { return []; }
}

// Why the evidence failed decides the status: work we can see is `active`
// (wait), anything uncertain is `needs_investigation`.
function classify(reason) {
  return /still active|running container|began during/.test(reason) ? 'active' : 'needs_investigation';
}

function inspect(mc, dependencies = {}) {
  const stale = [];
  if (typeof mc.peekState !== 'function') return stale;
  for (const id of serverIds()) {
    const state = mc.peekState(id);
    if (!TRANSITIONAL.includes(state)) continue;
    const idle = stoppingIsIdle(id, mc, dependencies);
    stale.push(idle.ok ? { serverId: id, state, proven: true }
      : { serverId: id, state, proven: false, status: classify(idle.reason), reason: idle.reason });
  }
  return stale;
}

// Clears every proven-stale state, re-verifying after the change and putting the
// state back if the evidence no longer holds. Returns what changed and what is
// still blocking.
function reconcile(mc, dependencies = {}) {
  const reconciled = [], blockers = [];
  for (const item of inspect(mc, dependencies)) {
    if (!item.proven) { blockers.push(item); continue; }
    const from = mc.reconcileStaleRuntime(item.serverId);
    if (!from) { blockers.push({ ...item, proven: false, status: 'active', reason: 'Server work began before the state could be cleared.' }); continue; }
    const again = stoppingIsIdle(item.serverId, mc, dependencies);
    if (!again.ok || mc.peekState(item.serverId) !== 'false') {
      mc.restoreStaleRuntime(item.serverId, from);
      blockers.push({ ...item, proven: false, status: classify(again.reason || ''), reason: again.reason || 'State changed during verification.' });
      continue;
    }
    reconciled.push({ serverId: item.serverId, from });
  }
  return { reconciled, blockers };
}
module.exports = { inspect, reconcile, TRANSITIONAL };
