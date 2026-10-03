const fs = require('fs');
const path = require('path');
const { accountFilePathFromKey } = require('./security/pathtraversal.js');

function allowed(server, account) {
  return server.staffClone === true && server.adminServer === true &&
    account.adminAccess === true && typeof account.accountId === 'string' && account.accountId.length > 0 &&
    typeof server.allowedAccounts === 'string' && server.allowedAccounts.split(',').includes(account.accountId);
}

function createCloneAccess(utils, mc) {
  function serverFor(id) {
    if (!/^\d{1,9}$/.test(String(id))) return null;
    if (!safePath(id, 'server.json')) return null;
    const server = utils.readJSON(`servers/${id}/server.json`);
    return server.staffClone === true && server.adminServer === true ? server : null;
  }
  function authenticated(req) {
    const file = accountFilePathFromKey(req.headers.username);
    if (!file || typeof req.headers.token !== 'string' || !req.headers.token) return null;
    const account = utils.readJSON(file);
    return account.token === req.headers.token && account.adminAccess === true && account.accountId ? account : null;
  }
  function claim(req, res) {
    const account = authenticated(req);
    if (!account) return res.status(403).json({ msg: 'Sign in with an administrator account on this node.' });
    const server = serverFor(req.params.id);
    if (!server) return res.status(404).json({ msg: 'Staff clone not found.' });
    const accounts = new Set(String(server.allowedAccounts || '').split(',').filter(Boolean));
    if (!accounts.has(account.accountId)) {
      accounts.add(account.accountId);
      server.allowedAccounts = [...accounts].join(',');
      // Synchronous read/write: no await between the grant's read and write.
      fs.writeFileSync(`servers/${req.params.id}/server.json`, JSON.stringify(server, null, 2));
      console.log(`[clone] admin ${req.headers.username} claimed ${req.params.id}`);
    }
    return res.json({ server, state: mc.getState(req.params.id) });
  }
  function link(req, res) {
    const server = serverFor(req.params.id);
    if (!server) return res.status(404).json({ error: 'Staff clone not found.' });
    const cfg = utils.getConfig();
    try {
      // Same public-host convention as the existing impersonateLink endpoint.
      const observer = new URL(cfg.observerUrl || 'https://servers.arthmc.xyz');
      if (!['https:', 'http:'].includes(observer.protocol) || observer.username || observer.password || observer.search || observer.hash) throw new Error();
      const userNode = `https://${utils.panelNodeHost(cfg.nodeName || 'quartz', cfg.address || 'arthmc.xyz')}/`;
      const url = new URL(`${observer.href.replace(/\/+$/, '')}/clone-access`);
      url.search = new URLSearchParams({ cloneId: String(req.params.id), userNode }).toString();
      res.json({ cloneId: String(req.params.id), userNode, url: url.href, requiresAdminLogin: true });
    } catch {
      res.status(503).json({ error: 'Configure a valid observerUrl for this node.' });
    }
  }
  function listed(account) {
    if (account.adminAccess !== true) return [];
    return fs.readdirSync('servers').filter(id => {
      const server = serverFor(id);
      return server && allowed(server, account);
    });
  }
  function guard(req, res, next) {
    const server = serverFor(req.params.id);
    if (!server) return next();
    const account = authenticated(req);
    if (!account || !allowed(server, account)) return res.status(403).json({ msg: 'Staff clone access requires a current administrator grant.' });
    let route;
    try { route = decodeURIComponent(req.path).replace(/\/+$/, '') || '/'; }
    catch { return res.status(400).json({ msg: 'Invalid path.' }); }
    // These ordinary customer controls would change clone isolation/ownership,
    // or introduce another delete mechanism. Clone cleanup stays operator-only.
    if ((req.method === 'DELETE' && route === '/') ||
        /^\/(allowAccount|claimSubdomain|deleteSubdomain|getFtpToken|backups?|scheduler)(\/|$)/.test(route) ||
        route === '/settings/setAutoUpdate') {
      return res.status(403).json({ msg: 'This customer-only operation is unavailable for staff clones. Clone deletion remains operator-only.' });
    }
    const fileRoute = route.match(/^\/files\/(read|download|delete|write|extract|compress|upload)\/(.+)$/);
    const targets = [fileRoute?.[2], req.body?.from, req.body?.to, req.query.filename].filter(x => typeof x === 'string');
    if (route.startsWith('/files/') && targets.some(raw => !safePath(req.params.id, raw))) {
      return res.status(400).json({ msg: 'Unsafe clone file path.' });
    }
    if (route === '/files/mainfolder' && (!safePath(req.params.id, `${req.params.id}.zip`) || mc.getState(req.params.id) !== 'false')) {
      return res.status(409).json({ msg: 'Stop the clone before packaging its files; the archive path must be a regular file.' });
    }
    if (route.startsWith('/files/') && req.method !== 'GET') {
      // File operations on stopped clones cannot race the JVM's symlink writes.
      if (mc.getState(req.params.id) !== 'false') return res.status(409).json({ msg: 'Stop the clone before changing its files.' });
      // Legacy unzip follows archive symlinks. Do not let it overwrite clone
      // identity/isolation metadata; staff can upload extracted files instead.
      if (route.startsWith('/files/extract/')) return res.status(403).json({ msg: 'Upload extracted files to a clone; archive extraction is unavailable.' });
      if (targets.some(x => x.split(/[*/\\]/).includes('server.json'))) return res.status(403).json({ msg: 'Clone identity metadata is protected.' });

    }
    return next();
  }
  return { claim, link, listed, guard, serverFor };
}

function safePath(id, raw) {
  const root = path.resolve(`servers/${id}`);
  const target = path.resolve(root, raw.replace(/\*/g, '/').replace(/^\/+/, ''));
  if (target !== root && !target.startsWith(root + path.sep)) return false;
  let current = root;
  for (const part of ['.', ...path.relative(root, target).split(path.sep).filter(Boolean)]) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) return false;
    } catch (err) { if (err.code !== 'ENOENT') return false; }
  }
  return true;
}
module.exports = { allowed, createCloneAccess, safePath };
