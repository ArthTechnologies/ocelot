const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const http = require('node:http');
const customerLog = require('../scripts/customerLog.js');
const catalog = require('../scripts/agentCatalog.js');
if (typeof globalThis.crypto === 'undefined') globalThis.crypto = require('node:crypto').webcrypto;

const readJSON = filename => { try { return JSON.parse(fs.readFileSync(filename)); } catch { return {}; } };
// Minimal stand-in for scripts/accountLinking.js (the real one pulls in utils.js).
const accountLinking = {
  findAccountsByEmail: email => fs.readdirSync('accounts').filter(f => f.endsWith('.json'))
    .map(file => ({ file, data: readJSON('accounts/' + file) }))
    .filter(a => a.data.email && a.data.email.toLowerCase() === email.toLowerCase()),
  getLinkedAccountFiles(name, data) {
    const self = `${name}.json`;
    const files = data && data.email ? this.findAccountsByEmail(data.email).map(a => a.file) : [];
    if (!files.includes(self)) files.push(self);
    return files;
  },
};

function loadAgent() {
  const file = path.join(__dirname, '../routes/agent.js');
  const utils = { getConfig: () => ({ mode: 'provider', stripeKey: 'unused' }), readJSON };
  const sandbox = { module: { exports: {} }, console: { log: () => {}, error: () => {} },
    require: name => {
      if (name === 'express') return express;
      if (['fs', 'path', 'zlib'].includes(name)) return require(name);
      if (name === 'stripe') return () => ({});
      if (name.endsWith('/utils.js')) return utils;
      if (name.endsWith('/accountLinking.js')) return accountLinking;
      if (name.endsWith('/customerLog.js')) return customerLog;
      if (name.endsWith('/agentCatalog.js')) return catalog;
      if (name.endsWith('/package.json')) return { version: 'test' };
      return {};
    } };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  return sandbox.module.exports;
}

function loadMcp(agent) {
  const file = path.join(__dirname, '../routes/mcp.js');
  const warnings = [];
  const sandbox = { module: { exports: {} }, console: { log: () => {}, warn: m => warnings.push(m), error: m => warnings.push(m) },
    setTimeout, clearTimeout, URLSearchParams, crypto: require('node:crypto').webcrypto,
    require: name => {
      if (name === './agent.js') return agent;
      if (name.endsWith('/agentCatalog.js')) return catalog;
      if (name.endsWith('/agentActions.js')) return { lowRiskActions: () => [] };
      if (name.endsWith('/package.json')) return { version: 'test' };
      return require(name);
    } };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  return { router: sandbox.module.exports, warnings };
}

function call(router, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const query = Object.fromEntries(new URL(url, 'http://x').searchParams);
    const req = { method: 'GET', url, originalUrl: '/agent' + url, headers, query, socket: { remoteAddress: '192.0.2.10' } };
    const res = { statusCode: 200, status(n) { this.statusCode = n; return this; },
      json(body) { resolve({ status: this.statusCode, body }); } };
    router(req, res, err => err ? reject(err) : resolve({ status: 404 }));
  });
}

test('GET /agent/account/logs is admin-gated, linked-aware, and exposed as an MCP tool', async () => {
  const cwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-customerlogagent-'));
  try {
    process.chdir(tmp);
    fs.mkdirSync('accounts');
    const w = (n, o) => fs.writeFileSync(`accounts/${n}.json`, JSON.stringify(o));
    w('email:admin', { token: 'test-token', adminAccess: true, accountId: 'acc_admin' });
    w('email:user', { token: 'test-token', adminAccess: false });
    w('email:cust', { email: 'c@example.com', accountId: 'acc_cust', servers: ['1'] });
    w('discord:cust', { email: 'c@example.com', accountId: 'acc_cust_d', servers: [] });
    w('google:noid', { email: 'c@example.com', servers: [] });
    w('email:other', { email: 'o@example.com', accountId: 'acc_other' });

    customerLog.record('acc_cust', { event: 'server.create', phase: 'outcome', outcome: 'failure', httpStatus: 400, message: 'No slots', password: 'hunter2' });
    customerLog.record('acc_cust', { event: 'subscription.cancel', phase: 'outcome', outcome: 'success' });
    customerLog.record('acc_cust_d', { event: 'server.delete', phase: 'outcome', outcome: 'success' });
    customerLog.record('acc_other', { event: 'server.create', phase: 'outcome', outcome: 'success' });
    customerLog.record('acc_gone', { event: 'server.delete', phase: 'outcome', outcome: 'success', via: 'account-delete' });

    const agent = loadAgent();
    const admin = { username: 'email:admin', token: 'test-token' };

    // Same gate as every other /agent route.
    assert.equal((await call(agent, '/account/logs?email=c@example.com')).status, 401);
    assert.equal((await call(agent, '/account/logs?email=c@example.com', { username: 'email:user', token: 'test-token' })).status, 401);
    assert.equal((await call(agent, '/account/logs?email=c@example.com', { username: 'email:admin', token: 'bad' })).status, 401);

    assert.equal((await call(agent, '/account/logs', admin)).status, 400);
    assert.equal((await call(agent, '/account/logs?email=nobody@example.com', admin)).status, 404);

    // Default: the whole email group, newest first, no other customer's data.
    const all = await call(agent, '/account/logs?email=c@example.com', admin);
    assert.equal(all.status, 200);
    assert.equal(all.body.linked, true);
    const byId = Object.fromEntries(all.body.accounts.map(a => [a.account, a]));
    assert.equal(Object.keys(byId).length, 3);
    assert.equal(byId['email:cust'].total, 2);
    assert.equal(byId['email:cust'].entries[0].event, 'subscription.cancel');
    assert.equal(byId['discord:cust'].entries[0].event, 'server.delete');
    assert.equal(byId['google:noid'].total, 0);
    assert.ok(byId['google:noid'].note);
    assert.ok(!JSON.stringify(all.body).includes('hunter2'));
    assert.ok(!JSON.stringify(all.body).includes('acc_other'));

    // linked=false narrows to one account; filters apply.
    const one = await call(agent, '/account/logs?account=email:cust&linked=false', admin);
    assert.equal(one.body.accounts.length, 1);
    const failures = await call(agent, '/account/logs?account=email:cust&linked=false&outcome=failure', admin);
    assert.equal(failures.body.accounts[0].total, 1);
    assert.equal(failures.body.accounts[0].entries[0].message, 'No slots');
    const paged = await call(agent, '/account/logs?account=email:cust&linked=false&limit=1&offset=1', admin);
    assert.equal(paged.body.accounts[0].entries[0].event, 'server.create');

    // A deleted account's log is still readable by its exact accountId.
    const gone = await call(agent, '/account/logs?accountId=acc_gone', admin);
    assert.equal(gone.status, 200);
    assert.equal(gone.body.accounts[0].accountFileMissing, true);
    assert.equal(gone.body.accounts[0].entries[0].via, 'account-delete');
    assert.equal((await call(agent, '/account/logs?accountId=../etc', admin)).status, 404);

    // Catalog <-> route sync, and an end-to-end MCP call.
    const tool = catalog.TOOLS_BY_NAME.get('get_customer_logs');
    assert.ok(tool);
    assert.ok(agent.stack.some(l => l.route && l.route.path === tool.route && l.route.methods.get));
    const { router: mcpRouter, warnings } = loadMcp(agent);
    assert.deepEqual(warnings.filter(m => /customer|account\/logs|no tool|no route/i.test(String(m))), []);

    const app = express();
    app.use(express.json());
    app.use('/mcp', mcpRouter);
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    let id = 0;
    const rpc = async (method, params) => {
      const resp = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      });
      return resp.json();
    };
    try {
      const list = await rpc('tools/list', {});
      const listed = list.result.tools.find(t => t.name === 'get_customer_logs');
      assert.ok(listed);
      assert.equal(listed.annotations.readOnlyHint, true);
      assert.equal(listed.annotations.destructiveHint, false);
      const res = await rpc('tools/call', { name: 'get_customer_logs', arguments: { account: 'email:cust', linked: false, event: 'server.create' } });
      // MCP calls arrive from loopback, which agentAuth trusts.
      assert.equal(res.result.isError, false);
      const parsed = JSON.parse(res.result.content[0].text);
      assert.equal(parsed.accounts[0].total, 1);
    } finally {
      server.closeAllConnections();
      await new Promise(r => server.close(r));
    }
  } finally {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// accountId is "acc_" + base64url(node*email:<first 7 login chars>), so two
// customers can legitimately share one. Their logs live in one file (the id
// stays in the filename) but every entry carries the account file stem and
// readers filter on it.
test('colliding accountIds never mix or expose distinct customers\' logs', async () => {
  const cwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-customerlogcollide-'));
  try {
    process.chdir(tmp);
    fs.mkdirSync('accounts');
    const w = (n, o) => fs.writeFileSync(`accounts/${n}.json`, JSON.stringify(o));
    const SHARED = 'acc_c2hhcmVk';
    w('email:admin', { token: 'test-token', adminAccess: true, accountId: 'acc_admin' });
    w('email:johnsmith@gmail.com', { email: 'john@gmail.com', accountId: SHARED, servers: ['3'] });
    w('email:johnsmith@yahoo.com', { email: 'john@yahoo.com', accountId: SHARED, servers: ['4'] });
    w('email:unique@x.com', { email: 'u@x.com', accountId: 'acc_unique', servers: [] });

    const begin = (stem, event) => { const h = customerLog.begin({ accountId: SHARED, account: stem }, event, { serverId: '1' }); h.finish('success'); };
    begin('email:johnsmith@gmail.com', 'server.create');
    begin('email:johnsmith@yahoo.com', 'server.delete');
    customerLog.record(SHARED, { event: 'server.trash', phase: 'outcome', outcome: 'success' }); // no stem: legacy/unattributed
    customerLog.record('acc_unique', { event: 'server.create', phase: 'outcome', outcome: 'success' }); // unattributed but id is unique

    assert.equal(customerLog.read(SHARED).total >= 5, true, 'one file holds all entries (id stays in the filename)');
    assert.ok(fs.existsSync(`logs/customerlogs/${SHARED}.json`));

    const agent = loadAgent();
    const admin = { username: 'email:admin', token: 'test-token' };
    const gmail = await call(agent, '/account/logs?account=email:johnsmith@gmail.com&linked=false', admin);
    const yahoo = await call(agent, '/account/logs?account=email:johnsmith@yahoo.com&linked=false', admin);
    const events = r => r.body.accounts[0].entries.map(e => e.event).sort();
    assert.equal(events(gmail).join(), 'server.create,server.create');
    assert.equal(events(yahoo).join(), 'server.delete,server.delete');
    for (const r of [gmail, yahoo]) {
      assert.equal(r.body.accounts[0].sharedAccountId, true);
      assert.ok(r.body.accounts[0].note);
      assert.ok(r.body.accounts[0].entries.every(e => e.event !== 'server.trash'), 'unattributed entries are withheld on a shared id');
    }
    assert.ok(!JSON.stringify(gmail.body).includes('yahoo'), 'no trace of the other customer');
    assert.ok(!JSON.stringify(yahoo.body).includes('gmail'));

    // A unique id still shows its unattributed entries and is not flagged.
    const uniq = await call(agent, '/account/logs?account=email:unique@x.com&linked=false', admin);
    assert.equal(uniq.body.accounts[0].entries.length, 1);
    assert.ok(!uniq.body.accounts[0].sharedAccountId);

    // read() filter and findOwnerStem unit behaviour
    assert.equal(customerLog.read(SHARED, { account: 'email:johnsmith@yahoo.com' }).entries.length, 2);
    assert.equal(customerLog.read(SHARED, { account: 'email:johnsmith@yahoo.com', includeUnattributed: true }).entries.length, 3);
    assert.equal(customerLog.findOwnerStem('acc_unique', '9'), null);
    w('email:unique@x.com', { email: 'u@x.com', accountId: 'acc_unique', servers: ['9'] });
    assert.equal(customerLog.findOwnerStem('acc_unique', '9'), 'email:unique@x.com');
    assert.equal(customerLog.findOwnerStem(SHARED, '3'), 'email:johnsmith@gmail.com');
    w('email:johnsmith@yahoo.com', { email: 'john@yahoo.com', accountId: SHARED, servers: ['3'] });
    assert.equal(customerLog.findOwnerStem(SHARED, '3'), null, 'ambiguous owner is not guessed');

    // Linked-account access still works: a customer's other login with another id.
    w('discord:john', { email: 'john@gmail.com', accountId: 'acc_disc', servers: [] });
    customerLog.record('acc_disc', { event: 'server.delete', phase: 'outcome', outcome: 'success', account: 'discord:john' });
    const linked = await call(agent, '/account/logs?email=john@gmail.com', admin);
    const stems = linked.body.accounts.map(a => a.account).sort();
    assert.equal(JSON.stringify(stems), JSON.stringify(['discord:john', 'email:johnsmith@gmail.com']));
    assert.ok(!JSON.stringify(linked.body).includes('yahoo'));
  } finally {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
