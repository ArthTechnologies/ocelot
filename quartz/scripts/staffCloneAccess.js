const fs = require('fs');
const { accountFilePathFromKey } = require('./security/pathtraversal.js');

function allowed(server, account) {
  return account.adminAccess === true && typeof account.accountId === 'string' && account.accountId.length > 0 &&
    typeof server.allowedAccounts === 'string' && server.allowedAccounts.split(',').includes(account.accountId);
}

function createCloneAccess(utils, mc) {
  function serverFor(id) {
    if (!/^\d{1,9}$/.test(String(id))) return null;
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
  return { claim, link, listed, serverFor };
}
module.exports = { allowed, createCloneAccess };
