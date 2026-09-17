const fs = require("fs");
const { readJSON } = require("./utils.js");

// Free slots (account.freeServers) are servers a customer doesn't pay for:
// granted by support, or credited by the duplicate-email migration. Server
// creation (routes/server/index.js) and restore (routes/server/restore.js)
// already count them, but the two places that decide a server has lapsed -
// routes/info.js (the expired card) and utils.enforceSubscription (the daily
// stop-and-bin sweep) - only ever looked at Stripe. A customer on free slots
// alone was shown as expired and binned on the next sweep, restore or not.
//
// Resolved across the whole account group sharing a billing email, same as
// every other subscription decision: freeServers is the MAX across the group
// (the migration credited each login separately, so summing would double it),
// and live servers are those the group owns or is allowed on.

// The ids of the group's live servers its free slots cover - lowest ids
// first, so which servers stay up is stable from one sweep to the next.
// `accountFiles` are account file names ("email:foo@bar.com.json").
function freeSlotCoveredServers(accountFiles) {
  const members = accountFiles.map((file) => readJSON(`accounts/${file}`) || {});
  const freeServers = Math.max(0, ...members.map((m) => parseInt(m.freeServers) || 0));
  if (freeServers === 0) return new Set();

  const accountIds = members.map((m) => m.accountId).filter(Boolean);
  const live = new Set();
  for (const member of members) {
    for (const entry of Array.isArray(member.servers) ? member.servers : []) {
      // A ":freed" marker whose folder is back and still ours is the stale
      // marker info.js heals (code 105) - still a live server of this group.
      const id = String(entry).split(":")[0];
      if (!fs.existsSync(`servers/${id}/server.json`)) continue;
      const server = readJSON(`servers/${id}/server.json`) || {};
      if (server.adminServer) continue;
      const allowed = typeof server.allowedAccounts === "string" ? server.allowedAccounts.split(",") : [];
      if (accountIds.includes(server.accountId) || allowed.some((a) => accountIds.includes(a))) {
        live.add(id);
      }
    }
  }

  return new Set([...live].sort((a, b) => Number(a) - Number(b)).slice(0, freeServers));
}

module.exports = { freeSlotCoveredServers };
