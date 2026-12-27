const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
// Node 18 has no global Web Crypto, which the MCP SDK needs; routes/mcp.js polyfills it at load, but here it loads in a vm.
if (typeof globalThis.crypto === 'undefined') globalThis.crypto = require('node:crypto').webcrypto;
const catalog = require('../scripts/agentCatalog.js');

function loadAgent() {
  const file = path.join(__dirname, '../routes/agent.js');
  const utils = { getConfig: () => ({ mode: 'provider', stripeKey: 'unused' }),
    readJSON: filename => { try { return JSON.parse(fs.readFileSync(filename)); } catch { return {}; } } };
  const sandbox = { module: { exports: {} }, console: { log: () => {}, error: () => {} },
    require: name => {
      if (name === 'express') return express;
      if (['fs', 'path', 'zlib'].includes(name)) return require(name);
      if (name === 'stripe') return () => ({});
      if (name.endsWith('/stripeClient.js')) return { createStripe: () => ({}) };
      if (name.endsWith('/utils.js')) return utils;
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

// GET on /mcp is answered 405 only once auth has passed, so 405 means "accepted".
function call(router, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = { method: 'GET', url, originalUrl: url, headers, socket: { remoteAddress: '192.0.2.10' } };
    const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, set() { return this; },
      json(body) { resolve({ status: this.statusCode, body, req }); } };
    router(req, res, err => err ? reject(err) : resolve({ status: 404 }));
  });
}

test('/mcp accepts Duet-allowlisted headers; /agent still only reads username/token', async () => {
  const cwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-duet-'));
  try {
    process.chdir(tmp);
    fs.mkdirSync('accounts');
    fs.writeFileSync('accounts/email:admin.json', JSON.stringify({ token: 'test-token', adminAccess: true, accountId: 'admin' }));
    fs.writeFileSync('accounts/email:user.json', JSON.stringify({ token: 'test-token', adminAccess: false }));
    const agent = loadAgent();
    const mcp = loadMcp(agent);

    // new headers work on /mcp
    assert.equal((await call(mcp, '/', { 'x-client-id': 'email:admin', 'x-api-key': 'test-token' })).status, 405);
    // legacy headers still work on /mcp
    assert.equal((await call(mcp, '/', { username: 'email:admin', token: 'test-token' })).status, 405);
    // mapped credentials are visible to the forwarded /agent calls
    const ok = await call(mcp, '/', { 'x-client-id': 'email:admin', 'x-api-key': 'test-token' });
    assert.equal(ok.req.headers.username, 'email:admin');
    assert.equal(ok.req.headers.token, 'test-token');
    // x-* wins when both are sent
    assert.equal((await call(mcp, '/', { username: 'email:user', token: 'bad', 'x-client-id': 'email:admin', 'x-api-key': 'test-token' })).status, 405);
    // rejections are unchanged
    const none = await call(mcp, '/', {});
    assert.equal(none.status, 401);
    assert.equal(none.body.reason, 'missing_headers');
    assert.equal((await call(mcp, '/', { 'x-client-id': 'email:admin' })).body.reason, 'missing_headers');
    assert.equal((await call(mcp, '/', { 'x-client-id': 'email:admin', 'x-api-key': 'wrong' })).body.reason, 'token_mismatch');
    assert.equal((await call(mcp, '/', { 'x-client-id': 'email:user', 'x-api-key': 'test-token' })).body.reason, 'not_admin');
    assert.equal((await call(mcp, '/', { 'x-client-id': 'email:nobody', 'x-api-key': 'test-token' })).body.reason, 'account_not_found');

    // regression: /agent ignores the new headers and keeps honoring username/token
    const agentCall = (headers) => call(agent, '/catalog', headers);
    assert.equal((await agentCall({ 'x-client-id': 'email:admin', 'x-api-key': 'test-token' })).status, 401);
    assert.equal((await agentCall({ 'x-client-id': 'email:admin', 'x-api-key': 'test-token' })).body.reason, 'missing_headers');
    assert.equal((await agentCall({ username: 'email:admin', token: 'test-token' })).status, 200);
  } finally {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
