// Scoped read-only evidence for a server's restart investigation. This never
// returns raw console, task commands, Docker inspect payloads or file contents.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { isIsolatedSlot } = require('./staffCloneSlots');
const MAX_ENTRIES = 50000, MAX_MS = 3000, MAX_EVENTS = 100;
function readJson(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return { status:'unsafe_or_limited' };
    const buffer=Buffer.alloc(st.size+1), size=fs.readSync(fd,buffer,0,buffer.length,0), after=fs.fstatSync(fd);
    if (size !== st.size || after.size !== st.size || after.mtimeMs !== st.mtimeMs) return { status:'changed' };
    return { status:'ok', data:JSON.parse(buffer.subarray(0,size).toString('utf8')) };
  } catch (error) { return { status:error.code === 'ENOENT' ? 'missing' : 'unreadable_or_invalid' }; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
async function diskSize(root, opts = {}) {
  const started = Date.now(), limit = opts.maxEntries ?? MAX_ENTRIES, maxMs = opts.maxMs ?? MAX_MS;
  let bytes = 0, entries = 0, status = 'complete'; const stack = [];
  async function push(dirpath) {
    const handle = await fs.promises.open(dirpath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { const dir = await fs.promises.opendir(`/proc/self/fd/${handle.fd}`); stack.push({handle,dir}); }
    catch (e) { await handle.close(); throw e; }
  }
  try {
    await push(root);
    while (stack.length && status === 'complete') {
      if (Date.now() - started > maxMs) { status = 'limited'; break; }
      const frame = stack[stack.length - 1], entry = await frame.dir.read();
      if (!entry) { await frame.dir.close(); await frame.handle.close(); stack.pop(); continue; }
      if (++entries > limit) { status = 'limited'; break; }
      const child = `/proc/self/fd/${frame.handle.fd}/${entry.name}`, st = await fs.promises.lstat(child);
      if (st.isDirectory()) {
        if (stack.length >= 128) { status = 'limited'; break; }
        await push(child);
      } else bytes += st.size;
    }
  } catch (_) { status = 'unreadable_or_changed'; }
  finally { for (const frame of stack.reverse()) { try { await frame.dir.close(); } catch (_) {} try { await frame.handle.close(); } catch (_) {} } }
  return { status, bytes, entries, metric:'logical bytes, including symlink inode sizes; same file-size convention as startup check', note:'A partial result is a lower bound, not total usage.' };
}

function docker(args) {
  return new Promise((resolve, reject) => execFile('docker', args, { timeout:4000, maxBuffer:256*1024 }, (err,out) => err ? reject(err) : resolve(out)));
}
async function dockerEvidence(root, run = docker) {
  try {
    const result = { status:'ok', containers:[], history:'Only containers still present with this exact mount are inspected; removed containers are unavailable. Docker events are limited to the retained daemon history from the last 24 hours. Initiator is not recorded or proven.' };
    const text = await run(['ps','-aq','--no-trunc','--filter',`volume=${root}`]);
    const ids = text.trim() ? text.trim().split(/\s+/) : [];
    if (ids.some(id => !/^[a-f0-9]{64}$/.test(id))) throw Error('invalid docker response');
    result.truncated = ids.length > 4;
    for (const id of ids.slice(0,4)) {
      const mounts = JSON.parse(await run(['inspect','--format','{{json .Mounts}}',id]));
      if (!Array.isArray(mounts) || !mounts.some(m => m.Source === root && m.Destination === '/server')) continue;
      const raw = JSON.parse(await run(['inspect','--format','{{json .State}}',id]));
      const state = { status:typeof raw.Status === 'string' ? raw.Status : null, startedAt:raw.StartedAt || null,
        finishedAt:raw.FinishedAt || null, exitCode:Number.isInteger(raw.ExitCode) ? raw.ExitCode : null, oomKilled:typeof raw.OOMKilled === 'boolean' ? raw.OOMKilled : null };
      let events = [], eventsStatus = 'ok';
      try {
        const lines = (await run(['events','--since','24h','--until',new Date().toISOString(),'--filter',`container=${id}`,'--filter','type=container','--format','{{json .}}'])).trim().split('\n').filter(Boolean);
        events = lines.map(line => JSON.parse(line)).filter(e => ['start','stop','kill','die','restart'].includes(e.Action || e.status)).slice(-MAX_EVENTS).map(e => ({
          action:e.Action || e.status, at:Number.isFinite(e.timeNano) ? Math.floor(e.timeNano / 1e6) : Number.isFinite(e.time) ? e.time * 1000 : null,
          signal:/^\d{1,3}$/.test(String(e.Actor?.Attributes?.signal || '')) ? Number(e.Actor.Attributes.signal) : null }));
        if (lines.length > MAX_EVENTS) eventsStatus = 'truncated';
      } catch (_) { eventsStatus = 'unavailable_or_limited'; }
      result.containers.push({ id:id.slice(0,12), state, eventsStatus, events });
    }
    return result;
  } catch (_) { return { status:'unavailable_or_limited', containers:[], history:'Docker access or bounded inspection unavailable.' }; }
}
function panelEvents(id, diagnostics) {
  if (!diagnostics || typeof diagnostics.getConsoleLinesSince !== 'function') return { status:'unavailable', events:[] };
  const patterns = [
    [new RegExp(`^Attempting to restart failed server ${id} \\(Attempt (\\d+) of (\\d+)\\)`), 'watchdog_restart_attempt'],
    [new RegExp(`^Server ${id} stopped \\(exit code (null|-?\\d+)\\)`), 'panel_attach_exit'],
    [new RegExp(`^\\[Scheduler\\] Server ${id} stopped for restart$`), 'scheduled_stop_completed'],
    [new RegExp(`^Storage check failed for server ${id}:`), 'storage_check_failed'],
    [new RegExp(`^\\[AutoUpdate\\] Server ${id}:`), 'paper_auto_update'],
    [new RegExp(`^Server ${id} has failed (\\d+) times\\.`), 'watchdog_retry_limit']
  ];
  const lines = diagnostics.getConsoleLinesSince(0, null, 3000), events=[];
  for (const line of lines) {
    for (const [re,kind] of patterns) if (re.test(line.text)) { events.push({at:line.at,kind}); break; }
    const match = /^\[agent\] ACTION (server\.(?:start|stop|restart|killStaleStarting)) by .*? args=(\{.*\})$/.exec(line.text);
    if (match) {
      try { const args = JSON.parse(match[2]); if (String(args.serverId) === id) events.push({ at:line.at, kind:'agent_action_preflight_passed', action:match[1] }); } catch (_) {}
    }
  }
  return { status:'available', events:events.slice(-100), history:'In-memory ring of at most 3000 panel lines; cleared on worker restart, may have been overwritten. Agent action entries occur before execution and do not prove success; initiator identities and raw arguments are omitted.' };
}
function scheduleEvidence(id, file = 'assets/schedules.json') {
  const result = readJson(file); if (result.status !== 'ok') return { status:result.status, tasks:[] };
  const data = result.data;
  if (!data || !Array.isArray(data.userTasks) || !Array.isArray(data.systemTasks)) return { status:'invalid', tasks:[] };
  const relevant = [];
  for (const [source, tasks] of [['user',data.userTasks],['system',data.systemTasks]]) for (const task of tasks) {
    if (!task) continue;
    const globalFunction = source === 'system' && task.serverId == null && task.type === 'function' && ['autoUpdateServers','runPeriodicTasks'].includes(task.command);
    if (String(task.serverId) !== id && !globalFunction) continue;
    const type = ['restart','command','backup','function'].includes(task.type) ? task.type : 'unknown';
    const commandKind = type === 'command' && typeof task.command === 'string' && /^\/?(?:stop|restart)\s*$/i.test(task.command) ? task.command.replace(/^\//,'').trim().toLowerCase() : null;
    relevant.push({ source,type,commandKind,globalFunction:globalFunction ? task.command : null,enabled:typeof task.enabled === 'boolean' ? task.enabled : null,
      schedule:typeof task.schedule === 'string' && /^[\d* ,/\-]{1,100}$/.test(task.schedule) ? task.schedule : null,
      lastRun:typeof task.lastRun === 'string' && !Number.isNaN(Date.parse(task.lastRun)) ? task.lastRun : null,
      nextRun:typeof task.nextRun === 'string' && !Number.isNaN(Date.parse(task.nextRun)) ? task.nextRun : null });
  }
  return { status:relevant.length > 100 ? 'truncated' : 'ok', tasks:relevant.slice(0,100), note:'Commands and task names are withheld; custom commands can stop or restart a server.' };
}
async function survey({ id, mc, config, diagnostics, runDocker }) {
  if (typeof id !== 'string' || !/^(0|[1-9]\d{0,8})$/.test(id)) return { error:'invalid_id' };
  const root = path.resolve('servers', id);
  try { const st=fs.lstatSync(root); if (!st.isDirectory() || st.isSymbolicLink()) return {error:'unsafe_server_directory'}; }
  catch (e) { return { error:e.code === 'ENOENT' ? 'server_not_found' : 'server_unavailable' }; }
  const meta=readJson(path.join(root,'server.json'));
  if (meta.status !== 'ok' || !meta.data || typeof meta.data !== 'object' || Array.isArray(meta.data)) return { error:'server_metadata_unavailable' };
  const server=meta.data, data=readJson('assets/data.json');
  const record=data.status === 'ok' && data.data?.serverStateDetails?.[id];
  const watchdog = { status:data.status, isolated:isIsolatedSlot(server), record:record && typeof record === 'object' ? {
    shouldBeRunning:typeof record.shouldBeRunning === 'boolean' ? record.shouldBeRunning : null,
    lastState:typeof record.lastState === 'string' && ['true','false','starting','stopping','installing','disconnected'].includes(record.lastState) ? record.lastState : null,
    failureCount:Number.isFinite(record.failureCount) ? record.failureCount : null,
    lastFailure:Number.isFinite(record.lastFailure) ? record.lastFailure : null, lastSuccess:Number.isFinite(record.lastSuccess) ? record.lastSuccess : null } : null,
    note:'Persisted watchdog snapshot; null is not proof of no restart. Retry eligibility also depends on current state and timing.' };
  const usage = await diskSize(root);
  const startupUsage = server.software === 'quilt' ? await diskSize(path.join(root, 'server')) : usage;
  const startupLimitGB=mc.serverStorageLimitGB(server), displayLimitGB=config.plus == server.productID ? 24 : config.premium == server.productID ? 32 : config.max == server.productID ? 48 : 16;
  const docker = await dockerEvidence(root, runDocker);
  return { id, state:mc.peekState(id), lastExit:mc.getLastExitInfo(id), watchdog,
    storage:{ usage, startupUsage, startupScanScope:server.software === 'quilt' ? 'server subdirectory' : 'server root', startupLimitGB, startupLimitUnit:'decimal GB (1e9 bytes)', startupCheckSkipped:!!server.modpackCheck,
      startupLimitExceeded:startupUsage.status === 'complete' ? startupUsage.bytes / 1e9 > startupLimitGB : null,
      panelDisplayLimitBytes:displayLimitGB * 1024**3,
      note:'Startup storage check only sets panel state false and throws inside an async check; it does not itself send SIGTERM. Panel storage display uses a separate calculation.' },
    schedules:scheduleEvidence(id), panelEvents:panelEvents(id, diagnostics), docker,
    limitations:['All sources are snapshots; history may be missing, rotated, or reset. Events do not by themselves establish who initiated a stop. Last exit reflects the panel attach process and need not be the container exit.', 'Disk traversal is bounded and avoids following symlinks; changing or inaccessible trees yield incomplete results.'] };
}
module.exports = { survey, diskSize, dockerEvidence, panelEvents, scheduleEvidence };
