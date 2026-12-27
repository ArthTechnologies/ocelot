const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const http = require('node:http');
const geyserCompat = require('../scripts/geyserCompat.js');
const catalog = require('../scripts/agentCatalog.js');
if (typeof globalThis.crypto === 'undefined') globalThis.crypto = require('node:crypto').webcrypto;

function loadAgent(logs) {
  const file = path.join(__dirname, '../routes/agent.js');
  const utils = { getConfig: () => ({ mode: 'provider', stripeKey: 'unused' }),
    readJSON: filename => { try { return JSON.parse(fs.readFileSync(filename)); } catch { return {}; } } };
  const sandbox = { module: { exports: {} }, console: { log: line => logs.push(line), error: () => {} },
    require: name => {
      if (name === 'express') return express;
      if (['fs', 'path', 'zlib'].includes(name)) return require(name);
      if (name === 'stripe') return () => ({});
      if (name.endsWith('/stripeClient.js')) return { createStripe: () => ({}) };
      if (name.endsWith('/utils.js')) return utils;
      if (name.endsWith('/geyserCompat.js')) return geyserCompat;
      if (name.endsWith('/geyserProbe.js')) return { getDefault: () => ({ list: () => [{ jobId: 'probe-test', status: 'done', cleanedUp: true }] }) };
      if (name.endsWith('/agentCatalog.js')) return catalog;
      if (name.endsWith('/package.json')) return { version: 'test' };
      return {};
    } };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  return sandbox.module.exports;
}

function loadMcp(agent) {
  const file = path.join(__dirname, '../routes/mcp.js');
  const sandbox = { module: { exports: {} }, console, setTimeout, clearTimeout, URLSearchParams,
    crypto: require('node:crypto').webcrypto,
    require: name => {
      if (name === './agent.js') return agent;
      if (name.endsWith('/agentCatalog.js')) return catalog;
      if (name.endsWith('/agentActions.js')) return { lowRiskActions: () => [] };
      if (name.endsWith('/package.json')) return { version: 'test' };
      return require(name);
    } };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  return sandbox.module.exports;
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

const stamp = build => `geyser-spigot-${Buffer.from(`${build}:2026-09-25T13:54:24.209Z`).toString('base64')}.jar`;

test('GET /agent/geyser/compat reads the node-level Geyser log, admin-gated, with an optional per-pair lookup', async () => {
  const cwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-geysercompat-'));
  try {
    process.chdir(tmp);
    fs.mkdirSync('accounts');
    fs.mkdirSync('logs');
    fs.mkdirSync('assets/jars', { recursive: true });
    fs.writeFileSync('accounts/email:admin.json', JSON.stringify({ token: 'test-token', adminAccess: true, accountId: 'admin' }));
    fs.writeFileSync('accounts/email:user.json', JSON.stringify({ token: 'test-token', adminAccess: false }));

    const logs = [];
    const agent = loadAgent(logs);

    // No log file on disk yet -> empty object, not a crash.
    const headers = { username: 'email:admin', token: 'test-token' };
    const empty = await call(agent, '/geyser/compat', headers);
    assert.equal(empty.status, 200);
    assert.equal(Object.keys(empty.body.log).length, 0);
    assert.equal(empty.body.lookup, undefined);
    assert.equal(empty.body.probes[0].cleanedUp, true);

    // Auth is enforced the same as every other /agent route.
    assert.equal((await call(agent, '/geyser/compat')).status, 401);
    assert.equal((await call(agent, '/geyser/compat', { username: 'email:user', token: 'test-token' })).status, 401);
    assert.equal((await call(agent, '/geyser/compat', { username: 'email:admin', token: 'wrong' })).status, 401);
    assert.ok(logs.some(line => line.includes('email:admin GET /agent/geyser/compat')));

    // A real verdict log, written the way scripts/geyserCompat.js writes it.
    fs.writeFileSync('assets/jars/' + stamp(1247), '');
    const compat = geyserCompat.createGeyserCompat();
    compat.startBoot(1);
    compat.observe(1, { software: 'paper', version: '1.21.1' }, 'Started Geyser on UDP port 11005');
    compat.startBoot(2);
    compat.observe(2, { software: 'paper', version: '1.20.1' }, "Error occurred while enabling Geyser-Spigot (Is it up to date?)");

    const whole = await call(agent, '/geyser/compat', headers);
    assert.equal(whole.status, 200);
    assert.equal(whole.body.log['paper-1.21.1']['1247'].status, 'ready');
    assert.equal(whole.body.log['paper-1.20.1']['1247'].status, 'notready');
    assert.equal(whole.body.lookup, undefined, 'no lookup without both software and version');

    const ready = await call(agent, '/geyser/compat?software=paper&version=1.21.1', headers);
    assert.equal(ready.body.lookup.build, '1247');
    assert.equal(ready.body.lookup.status, 'ready');
    assert.ok(ready.body.log['paper-1.21.1'], 'full log is still returned alongside lookup');

    const notReady = await call(agent, '/geyser/compat?software=paper&version=1.20.1', headers);
    assert.equal(notReady.body.lookup.build, '1247');
    assert.equal(notReady.body.lookup.status, 'notready');

    const unknown = await call(agent, '/geyser/compat?software=fabric&version=1.21.1', headers);
    assert.equal(unknown.body.lookup.build, '1247');
    assert.equal(unknown.body.lookup.status, 'unknown');

    // software alone (no version) is not enough to produce a lookup.
    const partial = await call(agent, '/geyser/compat?software=paper', headers);
    assert.equal(partial.body.lookup, undefined);

    // Catalog/route cross-check, same assertion style as other /agent tools.
    const tool = catalog.TOOLS_BY_NAME.get('get_geyser_compat');
    assert.ok(tool);
    const route = tool.route.replace(/\{([^}]+)\}/g, ':$1');
    assert.ok(agent.stack.some(layer => layer.route?.path === route && layer.route.methods.get));

    // Exercise it as an actual MCP tool call end-to-end.
    const app = express();
    app.use(express.json());
    app.use('/mcp', loadMcp(agent));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let requestId = 0;
    const rpc = async (method, params) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    try {
      const list = await rpc('tools/list', {});
      const listed = list.result.tools.find(t => t.name === 'get_geyser_compat');
      assert.ok(listed);
      assert.equal(listed.annotations.readOnlyHint, true);
      assert.equal(listed.annotations.destructiveHint, false);

      const result = await rpc('tools/call', { name: 'get_geyser_compat', arguments: { software: 'paper', version: '1.21.1' } });
      assert.equal(result.result.isError, false);
      const parsed = JSON.parse(result.result.content[0].text);
      assert.deepEqual(parsed.lookup, { build: '1247', status: 'ready' });
      assert.equal(parsed.log['paper-1.21.1']['1247'].status, 'ready');

      const noArgs = await rpc('tools/call', { name: 'get_geyser_compat', arguments: {} });
      assert.equal(noArgs.result.isError, false);
      assert.equal(JSON.parse(noArgs.result.content[0].text).lookup, undefined);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  } finally {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
