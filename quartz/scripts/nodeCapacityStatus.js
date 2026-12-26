// Capacity summary for get_node_instance_status. Same source as get_node_capacity
// (config.maxServers vs staffCloneSlots.countCapacityServers) so the two tools
// agree. Semantics follow the dashboard (Status.svelte / GET /info/capacity):
// atCapacity = numServers >= maxServers. overCapacity is the stricter
// numServers > maxServers. Missing or invalid data is "unknown", never "ok".
function parseMax(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === "string" && /^\s*\d+\s*$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function evaluate(maxServers, numServers, reason) {
  const max = parseMax(maxServers);
  const num = Number.isSafeInteger(numServers) && numServers >= 0 ? numServers : null;
  const reasons = [];
  if (reason) reasons.push(reason);
  if (max === null) reasons.push("max_servers_invalid");
  if (num === null && !reason) reasons.push("server_count_invalid");
  if (max === null || num === null) {
    return { status: "unknown", maxServers: max, numServers: num, atCapacity: null, overCapacity: null,
      unknownReasons: reasons };
  }
  const over = num > max, at = num >= max;
  return { status: over ? "over_capacity" : at ? "at_capacity" : "ok", maxServers: max, numServers: num,
    atCapacity: at, overCapacity: over, overBy: over ? num - max : 0 };
}

function survey({ config, fsModule, count }) {
  try { fsModule.readdirSync("servers"); }
  catch (_) { return evaluate(config && config.maxServers, null, "servers_directory_unreadable"); }
  let num = null;
  try { num = count(fsModule); } catch (_) { /* unknown */ }
  return evaluate(config && config.maxServers, num);
}

module.exports = { survey, evaluate, parseMax };
