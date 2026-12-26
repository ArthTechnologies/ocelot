// The exact calculation behind GET /info/capacity, which the Observer dashboard
// (Status.svelte "Capacity" card, atCapacity => red) and nodeMonitor read.
// Moved out of routes/info.js unchanged so the route and the agent status
// check share one implementation. Differs from agent get_node_capacity, which
// uses staffCloneSlots.countCapacityServers.
function compute({ fs, readJSON, maxServers: rawMax }) {
  let maxServers = parseInt(rawMax);
  let numServers = 0;
  let folders = [];
  fs.readdirSync("servers").forEach((file) => {
    if (fs.existsSync(`servers/${file}/server.json`)) {
      try {
        if (!readJSON(`servers/${file}/server.json`).adminServer) {
          numServers++;
          folders.push(file + ":normal");
        } else {
          folders.push(file + ":admin");
        }
      } catch (e) {
        console.log(e);
        folders.push(file + ":error");
      }
    } else {
      let foundOwner = false;
      try {
        for (let i in fs.readdirSync(`accounts`)) {
          if (
            !fs.readdirSync(`accounts`)[i].includes("swp") &&
            readJSON(`accounts/${fs.readdirSync(`accounts`)[i]}`).servers.includes(file)
          ) {
            folders.push(file + ":normal");
            foundOwner = true;
            break;
          }
        }
      } catch (e) {}
      if (!foundOwner) {
        folders.push(file + ":error");
      }
      numServers++;
    }
  });
  return { atCapacity: numServers >= maxServers, numServers, maxServers, folders };
}
module.exports = { compute };
