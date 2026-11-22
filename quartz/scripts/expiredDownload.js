// Read-only, conservative export of an expired server. Never follow links.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream');
const zlib = require('zlib');
const C = fs.constants;
const MAX_SIZE = 25 * 1024 ** 3, MAX_FILES = 100000;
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
  const entries = []; let size = 0;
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
      if (++entries.length > MAX_FILES) throw fail('Server contains too many files to download.');
      entries[entries.length - 1] = { rel, dev: st.dev, ino: st.ino, size: st.size, dir: st.isDirectory(), mtime: st.mtimeMs };
      if (st.mtimeMs < 0 || st.mtimeMs / 1000 > 0o77777777777 || (st.isFile() && st.size > 0o77777777777)) throw fail('A server file is too large or has an unsupported timestamp. Contact support.');
      if (st.isFile()) { size += st.size; if (size > MAX_SIZE) throw fail('Server exceeds the 25 GB download limit. Contact support.'); }
      else { const child = openDir(p); try { const actual = fs.fstatSync(child); if (actual.ino !== st.ino || actual.dev !== st.dev) throw fail('Server files changed. Try again.'); walk(child, rel, depth + 1); } finally { fs.closeSync(child); } }
    }
  }
  const fd = openDir(root); try { rootDevice = fs.fstatSync(fd).dev; walk(fd, '', 0); return { entries, root: fs.fstatSync(fd) }; } finally { fs.closeSync(fd); }
}
function header(e, type = null) {
  const b = Buffer.alloc(512); const put = (s, off, len) => b.write(s, off, len, 'utf8');
  const oct = (n, len) => Math.floor(n).toString(8).padStart(len - 1, '0') + '\0';
  put(e.rel, 0, 100); put(oct(e.dir ? 0o755 : 0o644, 8), 100, 8); put(oct(0, 8), 108, 8); put(oct(0, 8), 116, 8); put(oct(e.dir ? 0 : e.size, 12), 124, 12); put(oct(e.mtime / 1000, 12), 136, 12); b.fill(32, 148, 156); put(type || (e.dir ? '5' : '0'), 156, 1); put('ustar\0', 257, 6); put('00', 263, 2); put(oct(b.reduce((a, x) => a + x, 0), 8), 148, 8); return b;
}
// POSIX PAX carries UTF-8 paths without truncating the ustar name field.
function paxPath(rel) {
  const body = ` path=${rel}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (true) {
    const actual = Buffer.byteLength(body) + String(length).length;
    if (actual === length) break;
    length = actual;
  }
  return Buffer.from(String(length) + body, 'utf8');
}
async function* tar(root, snap) {
  const rootFd = openDir(root);
  const index = new Map(snap.entries.map(e => [e.rel, e]));
  try {
    const rs = fs.fstatSync(rootFd); if (rs.ino !== snap.root.ino || rs.dev !== snap.root.dev) throw Error('Server changed');
    for (const e of snap.entries) {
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
        const f = fs.openSync(`/proc/self/fd/${parentFd}/${base}`, C.O_RDONLY | C.O_NOFOLLOW | (e.dir ? C.O_DIRECTORY : C.O_NONBLOCK));
        try {
          const st = fs.fstatSync(f);
          if (st.ino !== e.ino || st.dev !== e.dev || (e.dir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1 || st.size !== e.size || st.mtimeMs !== e.mtime)) throw Error('Server changed');
          if (Buffer.byteLength(e.rel) > 100 || /[^\x20-\x7e]/.test(e.rel)) {
            const record = paxPath(e.rel);
            yield header({ rel: 'PaxHeaders/path', dir: false, size: record.length, mtime: e.mtime }, 'x');
            yield record;
            if (record.length % 512) yield Buffer.alloc(512 - record.length % 512);
            yield header({ ...e, rel: 'PaxFiles/path' });
          } else yield header(e);
          if (!e.dir && e.size) {
            let count = 0;
            for await (const chunk of fs.createReadStream(null, { fd: f, autoClose: false, start: 0, end: e.size - 1 })) { count += chunk.length; yield chunk; }
            const after = fs.fstatSync(f);
            if (count !== e.size || after.size !== e.size || after.mtimeMs !== e.mtime || after.nlink !== 1) throw Error('Server changed');
            if (e.size % 512) yield Buffer.alloc(512 - e.size % 512);
          }
        } finally { fs.closeSync(f); }
      } finally { if (parentFd !== rootFd) fs.closeSync(parentFd); }
    }
    yield Buffer.alloc(1024);
  } finally { fs.closeSync(rootFd); }
}
function create({ root = process.cwd(), stripe }) {
  const tickets = new Map(); let active = 0;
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
        active++;
        res.set({ 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="server-${item.id}.tar.gz"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        const source = Readable.from(tar(target.p, item.snap));
        pipeline(source, zlib.createGzip(), res, () => { active--; });
      } catch (e) { res.status(e.status || 500).send(e.status ? e.message : 'Could not start the download.'); }
    },
  };
}
module.exports = { create, resolve, snapshot, tar };
