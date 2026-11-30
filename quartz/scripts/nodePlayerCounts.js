// Fresh, bounded node-local status pings. Never return the status payload itself:
// it can contain a player sample, server description, or other customer data.
const fs = require('fs');
const { javaProbe } = require('./joinabilityProbe.js');
const PAGE_SIZE = 100;
const MAX_SLOTS = 2000;
const CONCURRENCY = 5;

async function survey({ getState, offset = 0, probe = javaProbe, directory = 'servers' }) {
  if (!/^\d+$/.test(String(offset)) || !Number.isSafeInteger(Number(offset))) throw new Error('invalid_offset');
  offset = Number(offset);
  const ids = [];
  let truncated = false;
  const dir = await fs.promises.opendir(directory);
  for await (const entry of dir) {
    if (!entry.isDirectory() || !/^(0|[1-9]\d*)$/.test(entry.name)) continue;
    if (ids.length === MAX_SLOTS) { truncated = true; break; }
    ids.push(entry.name);
  }
  ids.sort((a, b) => Number(a) - Number(b));
  const selected = ids.slice(offset, offset + PAGE_SIZE);
  const servers = new Array(selected.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const index = cursor++;
      if (index >= selected.length) return;
      const id = selected[index];
      const state = getState(id);
      const row = { id, state: state ?? 'unknown', status: 'unknown', count: null };
      if (state === 'false') row.status = 'stopped';
      else if (state === 'true') {
        const port = 10000 + Number(id);
        if (Number.isSafeInteger(port) && port > 0 && port <= 65535) {
          try {
            const result = await probe('127.0.0.1', port);
            const count = result?.statusPing?.detail?.playersOnline;
            if (getState(id) === 'true' && result?.statusPing?.verdict === 'SUCCESS' && Number.isInteger(count) && count >= 0 && count <= 2147483647) {
              row.status = 'online'; row.count = count;
            }
          } catch { /* An unavailable probe is unknown. */ }
        }
      }
      servers[index] = row;
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, selected.length) }, worker));
  const complete = !truncated && offset === 0 && selected.length === ids.length && servers.every(row => row.status !== 'unknown');
  return {
    servers, offset, nextOffset: offset + selected.length < ids.length ? offset + selected.length : null,
    truncated, totalPlayers: complete ? servers.reduce((sum, row) => sum + (row.count ?? 0), 0) : null,
    complete,
    note: 'Counts are advertised by Java status responses from the node-local derived port; they can be inaccurate or change during the survey. Stopped slots have no count; other unavailable or transitional states are unknown. A null total means the full node could not be counted in this request.',
  };
}
module.exports = { survey };
