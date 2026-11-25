// Read-only, conservative export of an expired server. Never follow links.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { spawn } = require('child_process');
const C = fs.constants;
const MAX_SIZE = 25 * 1024 ** 3, MAX_FILES = 100000, MAX_NAME_BYTES = 16 * 1024 ** 2;
const fail = (message, status = 409) => Object.assign(new Error(message), { status });
const read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const openDir = p => fs.openSync(p, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
const accountEmail = a => typeof a.email === 'string' && a.email.trim() ? a.email.toLowerCase() : null;

function resolve(root, username, token, id) {
  if (!/^\d+$/.test(id) || typeof username !== 'string' || !username || /[/\\\0]/.test(username) || username.includes('..') || typeof token !== 'string' || !token) throw fail('Invalid credentials or server ID.', 401);
  const accounts = [];
  try {
    for (const file of fs.readdirSync(path.join(root, 'accounts'))) {
      if (!file.endsWith('.json')) continue;
      const p = path.join(root, 'accounts', file);
      if (!fs.lstatSync(p).isFile()) throw Error();
      const data = read(p);
      if (!data || typeof data !== 'object') throw Error();
      accounts.push({ name: file.slice(0, -5), data });
    }
  } catch { throw fail('Account ownership could not be checked. Contact support.'); }
  const self = accounts.find(a => a.name === username);
  if (!self || !self.data.accountId || typeof self.data.token !== 'string' || self.data.token !== token) throw fail('Invalid credentials.', 401);
  const email = accountEmail(self.data);
  const group = accounts.filter(a => a.name === username || (email && accountEmail(a.data) === email));
  const groupNames = new Set(group.map(a => a.name));
  const unique = accountId => {
    const matches = accounts.filter(a => a.data.accountId === accountId);
    return matches.length > 0 && new Set(matches.map(a => accountEmail(a.data) || `file:${a.name}`)).size === 1;
  };
  const ids = group.map(a => a.data.accountId).filter(unique);
  if (!ids.length || !unique(self.data.accountId)) throw fail('Account ownership is ambiguous. Contact support.');
  const candidates = [];
  function inspect(p, archiveOwner) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    if (!st.isDirectory() || st.isSymbolicLink()) throw fail('Server storage is unsafe or unavailable. Contact support.');
    let server, dir, rootStat;
    try {
      dir = openDir(p); rootStat = fs.fstatSync(dir);
      const f = fs.openSync(`/proc/self/fd/${dir}/server.json`, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
      try { const st = fs.fstatSync(f); if (!st.isFile() || st.nlink !== 1 || st.size > 1024 * 1024) throw Error(); server = JSON.parse(fs.readFileSync(f, 'utf8')); }
      finally { fs.closeSync(f); }
    } catch { if (archiveOwner && !groupNames.has(archiveOwner.name)) return; throw fail('Server ownership could not be verified. Contact support.'); }
    finally { if (dir !== undefined) fs.closeSync(dir); }
    const owner = server.accountId;
    const allowed = Array.isArray(server.allowedAccounts) ? server.allowedAccounts :
      typeof server.allowedAccounts === 'string' ? server.allowedAccounts.split(',') : [];
    const permitted = ids.includes(owner) || allowed.some(id => typeof id === 'string' && ids.includes(id));
    if (!permitted) return;
    if (archiveOwner && (owner !== archiveOwner.data.accountId || !unique(owner))) throw fail('Archived server ownership is ambiguous. Contact support.');
    if (!unique(owner)) throw fail('Server ownership is ambiguous. Contact support.');
    candidates.push({ p, server, owner, rootStat });
  }
  inspect(path.join(root, 'servers', id), null);
  for (const a of accounts) inspect(path.join(root, 'trashbin', `${id}-${a.name}`), a);
  if (candidates.length !== 1) throw fail(candidates.length ? 'More than one server copy exists. Contact support before downloading.' : 'No accessible server copy was found.', candidates.length ? 409 : 404);
  return { ...candidates[0], email, group };
}

// Snapshot inode identities; every path is opened relative to an already opened
// parent. Recheck when streaming so replacements cannot redirect the export.
function snapshot(root) {
  const entries = []; let size = 0, nameBytes = 0;
  // Refuse nested mount points, including bind mounts on the same device.
  const rootPath = fs.realpathSync(root);
  const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean).map(line => {
    const field = line.split(' ')[4];
    return field.replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8)));
  });
  if (mounts.some(m => m.startsWith(rootPath + '/'))) throw fail('Server contains a mounted filesystem that cannot be safely downloaded. Contact support.');
  let rootDevice;
  function walk(fd, prefix, depth) {
    if (depth > 32) throw fail('Server folder is too deeply nested to download.');
    for (const rawName of fs.readdirSync(`/proc/self/fd/${fd}`, { encoding: 'buffer' })) {
      const name = rawName.toString('utf8');
      if (!Buffer.from(name, 'utf8').equals(rawName) || name.includes('\\') || (!prefix && /^[A-Za-z]:/.test(name))) throw fail('A server filename cannot be safely included. Contact support.');
      const rel = prefix ? `${prefix}/${name}` : name;
      if (Buffer.byteLength(rel) > 8192 || /[\x00-\x1f\x7f]/.test(rel)) throw fail('A server filename cannot be safely included. Contact support.');
      const p = `/proc/self/fd/${fd}/${name}`;
      const st = fs.lstatSync(p);
      if (st.dev !== rootDevice) throw fail('Server contains a mounted filesystem that cannot be safely downloaded. Contact support.');
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()) || (st.isFile() && st.nlink !== 1)) throw fail('Server contains a link or special file that cannot be safely downloaded. Contact support.');
      nameBytes += Buffer.byteLength(rel);
      if (++entries.length > MAX_FILES || nameBytes > MAX_NAME_BYTES) throw fail('Server contains too many files or filename bytes to download.');
      entries[entries.length - 1] = { rel, dev: st.dev, ino: st.ino, size: st.size, dir: st.isDirectory(), mtime: st.mtimeMs };
      if (st.mtimeMs < 0 || st.mtimeMs / 1000 > 0o77777777777 || (st.isFile() && st.size > 0o77777777777)) throw fail('A server file is too large or has an unsupported timestamp. Contact support.');
      if (st.isFile()) { size += st.size; if (size > MAX_SIZE) throw fail('Server exceeds the 25 GB download limit. Contact support.'); }
      else { const child = openDir(p); try { const actual = fs.fstatSync(child); if (actual.ino !== st.ino || actual.dev !== st.dev) throw fail('Server files changed. Try again.'); walk(child, rel, depth + 1); } finally { fs.closeSync(child); } }
    }
  }
  const fd = openDir(root); try { rootDevice = fs.fstatSync(fd).dev; walk(fd, '', 0); return { entries, root: fs.fstatSync(fd) }; } finally { fs.closeSync(fd); }
}
// Open every component relative to a pinned directory, and compare it with the
// preflight snapshot.
function checkedOpen(rootFd, index, e) {
  let parentFd = rootFd, prefix = '';
  const parts = e.rel.split('/'); const base = parts.pop();
  try {
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      const next = openDir(`/proc/self/fd/${parentFd}/${part}`);
      if (parentFd !== rootFd) fs.closeSync(parentFd);
      parentFd = next;
      const st = fs.fstatSync(next), expected = index.get(prefix);
      if (!expected || st.ino !== expected.ino || st.dev !== expected.dev) throw Error('Server changed');
    }
    const fd = fs.openSync(`/proc/self/fd/${parentFd}/${base}`, C.O_RDONLY | C.O_NOFOLLOW | (e.dir ? C.O_DIRECTORY : C.O_NONBLOCK));
    try {
      const st = fs.fstatSync(fd);
      if (st.ino !== e.ino || st.dev !== e.dev || (e.dir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1 || st.size !== e.size || st.mtimeMs !== e.mtime)) throw Error('Server changed');
      return fd;
    } catch (err) { fs.closeSync(fd); throw err; }
  } finally { if (parentFd !== rootFd) fs.closeSync(parentFd); }
}

// Recheck every snapshot entry through descriptor-anchored opens.
function verify(root, snap) {
  const rootFd = openDir(root);
  try {
    const rs = fs.fstatSync(rootFd);
    if (rs.ino !== snap.root.ino || rs.dev !== snap.root.dev) throw Error('Server changed');
    const index = new Map(snap.entries.map(e => [e.rel, e]));
    for (const e of snap.entries) fs.closeSync(checkedOpen(rootFd, index, e));
  } catch { throw fail('Server data changed. Try again.'); }
  finally { fs.closeSync(rootFd); }
}

// Stream the system zip (Info-ZIP 3.0) to stdout. zip gets only the validated
// names on stdin: -y stores links instead of following them, -nw disables
// wildcard matching, and -MM makes a missing or unreadable file a hard error
// (exit 18) instead of a silent skip. The environment is minimal, so ZIP and
// ZIPOPT cannot add options. Every exit except 0 is a failure, including 12.
// zip opens paths itself, so the tree is rechecked once it has finished, and
// the last chunk (with the end-of-archive record) is held until that check passes.
function zip(root, snap, { command = 'zip' } = {}) {
  verify(root, snap);
  const child = spawn(command, ['-q', '-y', '-nw', '-MM', '-', '-@'], {
    cwd: root, env: { PATH: process.env.PATH || '/usr/bin:/bin', LC_ALL: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let held = null, stderr = '', running = true;
  const output = new Readable({
    read() { child.stdout.resume(); },
    destroy(err, callback) { if (running) child.kill('SIGKILL'); child.stdout.destroy(); callback(err); },
  });
  output.child = child;
  child.stdout.on('data', chunk => { if (held && !output.push(held)) child.stdout.pause(); held = chunk; });
  child.stderr.on('data', data => { if (stderr.length < 4096) stderr += data; });
  child.stdin.on('error', () => {}); // zip's exit status reports the failure.
  child.on('exit', () => { running = false; });
  child.on('error', err => { running = false; output.destroy(err); });
  child.on('close', (code, signal) => {
    running = false;
    if (output.destroyed) return;
    if (code !== 0) return output.destroy(Object.assign(Error(`zip failed (${code ?? signal}): ${stderr.trim()}`), { zipCode: code }));
    try { verify(root, snap); } catch (err) { return output.destroy(err); }
    if (held) output.push(held);
    output.push(null);
  });
  child.stdin.end(snap.entries.map(e => e.rel).join('\n') + '\n');
  return output;
}
// busy(id) reports whether a live server is running or mounted over SFTP.
// While either is true its owner can swap a folder for a symlink, and zip
// would follow it, so only quiet servers are exported.
function create({ root = process.cwd(), stripe, busy = () => false, zipCommand = 'zip' }) {
  const tickets = new Map(); let active = 0;
  const quiet = (target, id) => {
    if (target.p === path.join(root, 'servers', id) && busy(id)) throw fail('This server is still running or reachable over SFTP. Stop it and use SFTP or the file manager, or download it after it is archived.');
  };
  return {
    async info(req, res) {
      try {
        const target = resolve(root, req.headers.username, req.headers.token, req.params.id);
        let expiry = null, basis = null;
        const claimed = new Set(target.group.flatMap(a => Array.isArray(a.data.servers) ? a.data.servers.map(x => String(x).replace(/:freed$/, '')) : []));
        const freeSlots = target.group.some(a => Number(a.data.freeServers) > 0);
        if (stripe && target.email && target.group.some(a => a.data.accountId === target.owner) && !freeSlots && claimed.size === 1 && claimed.has(req.params.id)) try {
          const customers = await stripe.customers.list({ email: target.email, limit: 100 });
          if (!customers.has_more && customers.data.length && target.group.every(a => !a.data.stripeCustomerId || customers.data.some(c => c.id === a.data.stripeCustomerId))) {
            const lists = await Promise.all(customers.data.map(c => stripe.subscriptions.list({ customer: c.id, status: 'all', limit: 100 })));
            const subs = lists.flatMap(list => list.data);
            const validEnd = sub => Number.isSafeInteger(sub.ended_at) && sub.ended_at > 0 && sub.ended_at < 253402214400;
            if (lists.every(list => !list.has_more) && subs.length === 1 && subs[0].status === 'canceled' && validEnd(subs[0])) {
              expiry = subs[0].ended_at; basis = 'subscription';
            } else if (lists.every(list => !list.has_more) && subs.length && subs.every(sub => sub.status === 'incomplete_expired' && validEnd(sub))) {
              // No attempt became active. Enforcement uses the latest ended_at
              // across the account, but its sweep and Stripe recheck can defer the move.
              expiry = Math.max(...subs.map(sub => sub.ended_at)); basis = 'failed_payment';
            }
          }
        } catch {} // Unknown is safer than a guessed date.
        res.json({ expiry, basis, archiveAfter: expiry ? expiry + 604800 : null });
      } catch (e) { res.status(e.status || 500).json({ msg: e.status ? e.message : 'Could not check server data.' }); }
    },
    prepare(req, res) {
      try {
        if (active >= 2 || tickets.size >= 20) throw fail('Downloads are busy. Try again shortly.', 503);
        const target = resolve(root, req.headers.username, req.headers.token, req.params.id);
        quiet(target, req.params.id);
        const snap = snapshot(target.p);
        if (snap.root.ino !== target.rootStat.ino || snap.root.dev !== target.rootStat.dev) throw fail('Server data changed. Try again.');
        const ticket = crypto.randomBytes(32).toString('hex');
        const timer = setTimeout(() => tickets.delete(ticket), 30000); timer.unref();
        tickets.set(ticket, { target, snap, timer, id: req.params.id, username: req.headers.username, token: req.headers.token });
        res.set('Cache-Control', 'no-store').json({ ticket });
      } catch (e) { res.status(e.status || 500).json({ msg: e.status ? e.message : 'Could not prepare the download.' }); }
    },
    download(req, res) {
      const item = tickets.get(req.params.ticket); if (!item) return res.status(404).send('Download link expired. Try again.');
      tickets.delete(req.params.ticket); clearTimeout(item.timer);
      try {
        if (active >= 2) throw fail('Downloads are busy. Try again shortly.', 503);
        const target = resolve(root, item.username, item.token, item.id);
        if (target.p !== item.target.p || target.rootStat.ino !== item.snap.root.ino || target.rootStat.dev !== item.snap.root.dev) throw fail('Server data changed. Try again.');
        quiet(target, item.id);
        const source = zip(target.p, item.snap, { command: zipCommand });
        active++;
        let done = false;
        const finish = () => { if (!done) { done = true; active--; } };
        // Headers wait for zip's first bytes, so a zip that cannot start is a
        // plain error. Later failures abort the response: the client sees a
        // broken transfer, never a short file that looks complete.
        source.once('data', first => {
          res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="server-${item.id}.zip"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          res.write(first);
          source.pipe(res);
        });
        source.on('error', err => {
          if (!err.status) console.error(`Expired download of server ${item.id} failed: ${err.message}`);
          if (!res.headersSent) res.status(err.status || 500).send(err.status ? err.message : 'Could not create the download.');
          else res.destroy(err);
          finish();
        });
        source.on('end', finish);
        res.on('close', () => { if (!res.writableFinished) source.destroy(); finish(); });
      } catch (e) { res.status(e.status || 500).send(e.status ? e.message : 'Could not start the download.'); }
    },
  };
}
module.exports = { create, resolve, snapshot, zip };
