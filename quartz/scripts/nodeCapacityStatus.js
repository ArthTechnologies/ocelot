// Capacity summary for get_node_instance_status. Uses the dashboard's own
// calculation (scripts/dashboardCapacity.js, the logic behind GET /info/capacity
// that Status.svelte reads): atCapacity = numServers >= maxServers. overCapacity
// is the stricter numServers > maxServers. agentNumServers is the separate
// get_node_capacity count (staffCloneSlots.countCapacityServers), shown only for
// comparison. Missing or invalid data is "unknown", never "ok".
const dashboard = require("./dashboardCapacity.js");

function validMax(n) { return Number.isSafeInteger(n) && n > 0 ? n : null; }

function evaluate(maxServers, numServers, extra = {}, reason) {
  const max = validMax(maxServers);
  const num = Number.isSafeInteger(numServers) && numServers >= 0 ? numServers : null;
  const reasons = reason ? [reason] : [];
  if (max === null) reasons.push("max_servers_invalid");
  if (num === null && !reason) reasons.push("server_count_invalid");
  const base = { source: "dashboard /info/capacity", ...extra };
  if (max === null || num === null) {
    return { ...base, status: "unknown", maxServers: max, numServers: num, atCapacity: null, overCapacity: null, unknownReasons: reasons };
  }
  const over = num > max, at = num >= max;
  return { ...base, status: over ? "over_capacity" : at ? "at_capacity" : "ok", maxServers: max, numServers: num,
    atCapacity: at, overCapacity: over, overBy: over ? num - max : 0 };
}

function survey({ config, fsModule, readJSON, agentCount }) {
  let agent = null;
  try { const n = agentCount(fsModule); if (Number.isSafeInteger(n) && n >= 0) agent = n; } catch (_) { /* unknown */ }
  const extra = { agentNumServers: agent };
  let r;
  try { r = dashboard.compute({ fs: fsModule, readJSON, maxServers: config && config.maxServers }); }
  catch (_) { return evaluate(null, null, extra, "capacity_calculation_failed"); }
  return evaluate(r.maxServers, r.numServers, extra);
}

module.exports = { survey, evaluate };
