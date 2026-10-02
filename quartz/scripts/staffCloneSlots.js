// Pure helpers shared by everything that has to treat a staff clone slot
// differently from a customer server. No fs, no config, no side effects - mc.js,
// run.js and backups.js all require this, and requiring a module in this
// codebase must stay cheap and safe (see "Requiring a module has side effects"
// in CLAUDE.md).
//
// A staff clone (scripts/staffClone.js) is a copy of one customer server's data
// that staff can look at and experiment on. Its server.json carries:
//
//   staffClone: true    the marker every check below keys on
//   adminServer: true   the panel's existing "not a customer server" flag -
//                       the subscription sweeper, free-slot accounting,
//                       capacity count and the legacy dashboard already skip
//                       it, exactly as they do for the modpack checker's slots
//   clone: { ... }      where it came from, when, and how consistent the copy is
//
// The modpack checker's reserved slots carry modpackCheck: true instead; a clone
// is deliberately not one of those (the checker wipes and rewrites its slots
// between packs, which is the opposite of what a clone is for).

/** First slot id used when config.txt has no staffCloneServerId. */
const DEFAULT_SLOT_BASE = 51000;
/** Slots reserved for clones: base .. base + count - 1. */
const DEFAULT_SLOT_COUNT = 16;
/** The upper bound a slot id can have while 10000 + id + 66 stays a valid port. */
const MAX_SLOT_ID = 65535 - 10000 - 66;

/** True for a server.json written by the clone feature. */
function isStaffClone(server) {
  return !!server && server.staffClone === true;
}

/**
 * True for any slot that is NOT a customer server and must stay out of backups,
 * the watchdog and every boot-time auto-start: the modpack checker's throwaway
 * slots and staff clones.
 */
function isIsolatedSlot(server) {
  return !!server && (server.modpackCheck === true || server.staffClone === true);
}

/**
 * Whether run() must leave this server's ports alone. Admin servers keep a
 * hand-set port layout (see the Velocity/Geyser/voice chat branches in mc.js),
 * but a clone is flagged adminServer only to stay out of billing - it still has
 * to have its ports restamped from its own id on every start, or it would
 * advertise its source's.
 */
function keepsOwnPorts(server) {
  return !!server && server.adminServer === true && server.staffClone !== true;
}

module.exports = {
  DEFAULT_SLOT_BASE,
  DEFAULT_SLOT_COUNT,
  MAX_SLOT_ID,
  isStaffClone,
  isIsolatedSlot,
  keepsOwnPorts,
};
