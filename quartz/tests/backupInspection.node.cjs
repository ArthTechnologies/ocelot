const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const express = require('express');
const http = require('node:http');
const inspection = require('../scripts/backupInspection.js');
const state = require('../scripts/backupState.js');
const catalog = require('../scripts/agentCatalog.js');
// Node 18 has no global Web Crypto, which the MCP SDK needs; routes/mcp.js polyfills it at load, but here it loads in a vm.
if (typeof globalThis.crypto === 'undefined') globalThis.crypto = require('node:crypto').webcrypto;

function loadAgent(logs) {
  const file = path.join(__dirname, '../routes/agent.js');
  const utils = { getConfig: () => ({ mode: 'provider', stripeKey: 'unused', maxServers: '8' }),
    readJSON: filename => { try { return JSON.parse(fs.readFileSync(filename)); } catch { return {}; } } };
  const sandbox = { module: { exports: {} }, console: { log: line => logs.push(line), error: () => {} },
    require: name => {
      if (name === 'express') return express;
      if (['fs', 'path', 'zlib'].includes(name)) return require(name);
      if (name === 'stripe') return () => ({});
      if (name.endsWith('/stripeClient.js')) return { createStripe: () => ({}) };
      if (name.endsWith('/utils.js')) return utils;
      if (name.endsWith('/backupInspection.js')) return inspection;
      if (name.endsWith('/serverCreationSurvey.js')) return require('../scripts/serverCreationSurvey.js');
      if (name.endsWith('/nodeInstanceStatus.js')) return require('../scripts/nodeInstanceStatus.js');
      if (name.endsWith('/nodeCapacityStatus.js')) return require('../scripts/nodeCapacityStatus.js');
      if (name.endsWith('/staffCloneSlots.js')) return require('../scripts/staffCloneSlots.js');
      if (name.endsWith('/joinabilityProbe.js')) return require('../scripts/joinabilityProbe.js');
      if (name.endsWith('/serverRestartSurvey.js')) return { survey: async ({id}) => ({ id, status:'fixture' }) };
      if (name.endsWith('/sftpSurvey.js')) return { survey: async ({id,accountName}) => ({ id, account:accountName, status:'fixture' }) };
      if (name.endsWith('/mc.js')) return { peekState: () => 'false' };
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
    const req = { method: 'GET', url, originalUrl: '/agent' + url, headers, socket: { remoteAddress: '192.0.2.10' } };
    const res = { statusCode: 200, status(n) { this.statusCode = n; return this; },
      json(body) { resolve({ status: this.statusCode, body }); } };
    router(req, res, err => err ? reject(err) : resolve({ status: 404 }));
  });
}

test('backup metadata is bounded, credential-free and read-only; real routes enforce admin auth/audit', async () => {
  const cwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-backup-'));
  try {
    process.chdir(tmp);
    assert.equal((await inspection.inventory('2')).directoryExists, false);
    assert.equal(fs.existsSync('backups'), false, 'read must not initialize backup directories');
    assert.equal(require.cache[require.resolve('../scripts/backups.js')], undefined, 'scheduler never imported');
    fs.mkdirSync('backups/2', { recursive: true });
    fs.mkdirSync('fixture/servers/2/world', { recursive: true });
    fs.writeFileSync('fixture/servers/2/world/level.dat', 'private world bytes');
    fs.writeFileSync('fixture/servers/2/world/other.dat', 'other');
    execFileSync('zip', ['-q', '-r', path.join(tmp, 'backups/2/1700000000000.zip'), 'servers'], { cwd: 'fixture' });
    fs.writeFileSync('backups/2/1700000001000.zip', 'partial zip');
    fs.writeFileSync('backups/2/not-a-backup.txt', 'secret');
    fs.symlinkSync(path.join(tmp, 'fixture/servers/2/world/level.dat'), 'backups/2/1700000002000.zip');
    const original = fs.readFileSync('backups/2/1700000000000.zip');
    const first = await inspection.inventory('2', { limit: '1' });
    assert.equal(first.total, 2);
    assert.equal(first.nextOffset, 1);
    assert.equal(first.backups[0].timestamp, '1700000001000');
    assert.equal(first.backups[0].status, 'unverified');
    assert.equal(first.ownershipVerified, false);
    const second = await inspection.inventory('2', { offset: '1' });
    assert.equal(second.backups[0].sizeBytes, original.length);
    assert.equal(second.nextOffset, null);
    for (const id of ['../2', '2/..', '02', '-2', '9007199254740992']) await assert.rejects(inspection.inventory(id), { status: 400 });
    for (const limit of ['0', '201', '1.5', ['1'], 'Infinity']) await assert.rejects(inspection.inventory('2', { limit }), { status: 400 });
    await assert.rejects(inspection.contents('2', '../secret'), { status: 400 });
    await assert.rejects(inspection.contents('2', '1700000002000'), { status: 400 });
    await assert.rejects(inspection.contents('2', '1700000003000'), { status: 404 });
    await assert.rejects(inspection.contents('2', '1700000001000'), { status: 422 });
    const page = await inspection.contents('2', '1700000000000', { limit: '2' });
    assert.equal(page.entries.length, 2);
    assert.equal(page.nextOffset, 2);
    const rest = await inspection.contents('2', '1700000000000', { offset: '2' });
    assert.ok(rest.entries.some(e => e.path === 'servers/2/world/level.dat'));
    assert.equal(rest.nextOffset, null);
    assert.equal(rest.integrityVerified, false);
    state.progress['2'] = { timestamp: 1700000000000, status: 'in_progress', progress: 42, key: 'secret', error: 'credential in raw spawn failure' };
    assert.equal(inspection.progress('2').progress, 42);
    assert.ok(!JSON.stringify(inspection.progress('2')).includes('secret'));
    assert.ok(!JSON.stringify(inspection.progress('2')).includes('credential'));
    await assert.rejects(inspection.contents('2', '1700000000000'), { status: 409 });
    delete state.progress['2'];
    fs.symlinkSync(path.join(tmp, 'backups/2'), 'backups/3');
    await assert.rejects(inspection.inventory('3'), { status: 400 });
    fs.mkdirSync('accounts');
    fs.writeFileSync('accounts/email:admin.json', JSON.stringify({ token: 'test-token', adminAccess: true, accountId: 'admin' }));
    fs.writeFileSync('accounts/email:user.json', JSON.stringify({ token: 'test-token', adminAccess: false }));
    const logs = [];
    const agent = loadAgent(logs);
    assert.equal((await call(agent, '/server/2/backups')).status, 401);
    assert.equal((await call(agent, '/server/2/backups', { username: 'email:user', token: 'test-token' })).status, 401);
    assert.equal((await call(agent, '/server/2/backups', { username: 'email:admin', token: 'wrong' })).status, 401);
    const headers = { username: 'email:admin', token: 'test-token' };
    for (const url of ['/server/2/backups', '/server/2/backups/1700000000000/contents', '/server/2/backups/progress']) {
      const result = await call(agent, url, headers);
      assert.equal(result.status, 200);
      assert.ok(!JSON.stringify(result.body).includes('private world bytes'));
      assert.ok(!JSON.stringify(result.body).includes('test-token'));
      assert.ok(logs.some(line => line.includes('email:admin GET /agent' + url)));
    }
    assert.equal((await call(agent, '/server/nope/backups', headers)).status, 400);
    assert.equal((await call(agent, '/server/2/backups/1700000001000/contents', headers)).status, 422);
    for (const name of ['get_server_backups', 'list_backup_contents', 'get_backup_progress']) {
      const tool = catalog.TOOLS_BY_NAME.get(name);
      assert.ok(tool);
      const route = tool.route.replace(/\{([^}]+)\}/g, ':$1');
      assert.ok(agent.stack.some(layer => layer.route?.path === route && layer.route.methods.get));
    }
    // Exercise the real stateless MCP transport and in-process agent dispatch.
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
      for (const name of ['get_server_backups', 'list_backup_contents', 'get_backup_progress', 'survey_server_joinability']) {
        const tool = list.result.tools.find(t => t.name === name);
        assert.equal(tool.annotations.readOnlyHint, true);
        assert.equal(tool.annotations.destructiveHint, false);
      }
      const result = await rpc('tools/call', { name: 'get_server_backups', arguments: { id: '2', limit: 1 } });
      assert.equal(result.result.isError, false);
      assert.equal(JSON.parse(result.result.content[0].text).backups.length, 1);
      const manifest = await rpc('tools/call', { name: 'list_backup_contents', arguments: { id: '2', timestamp: '1700000000000', limit: 2 } });
      assert.equal(manifest.result.isError, false);
      assert.equal(JSON.parse(manifest.result.content[0].text).entries.length, 2);
      const job = await rpc('tools/call', { name: 'get_backup_progress', arguments: { id: '2' } });
      assert.equal(JSON.parse(job.result.content[0].text).progress, null);
      const bad = await rpc('tools/call', { name: 'list_backup_contents', arguments: { id: '2', timestamp: '1700000001000' } });
      assert.equal(bad.result.isError, true);
      const unsafe = await rpc('tools/call', { name: 'get_server_backups', arguments: { id: '../2' } });
      assert.equal(unsafe.result.isError, true);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    assert.deepEqual(fs.readFileSync('backups/2/1700000000000.zip'), original);
    assert.equal(fs.existsSync('servers'), false, 'no archive extraction');
  } finally {
    delete state.progress['2'];
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('creation survey is directly available through authenticated read-only MCP', async () => {
  const cwd = process.cwd(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-creation-mcp-'));
  process.chdir(tmp);
  try {
    for (const dir of ['accounts', 'servers', 'logs', 'trashbin']) fs.mkdirSync(dir);
    fs.writeFileSync('accounts/email:test.json', JSON.stringify({ accountId:'a', email:'test@example', token:'secret-fixture', servers:['7'], freeServers:1 }));
    fs.writeFileSync('logs/subscriptions.json', '[]');
    const agent = loadAgent([]), app = express(); app.use(express.json()); app.use('/mcp', loadMcp(agent));
    const server = http.createServer(app); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method:'POST', headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'survey_server_creation',arguments:{id:'7',account:'email:test',name:'World',software:'paper',version:'1'}}})
      });
      const body = await response.json(); assert.equal(body.result.isError, false);
      const result = JSON.parse(body.result.content[0].text); assert.equal(result.created, false); assert.equal(result.creation.outcome, 'eligible');
      assert.equal(JSON.stringify(result).includes('secret-fixture'), false);
      assert.equal(fs.existsSync('servers/7'), false);
      fs.mkdirSync('servers/7');
      fs.writeFileSync('servers/7/server.json', JSON.stringify({ id:'7', accountId:'acc_dXMtZGFsbGFzLTEqZW1haWw6ZW1tb250bw', allowedAccounts:'' }));
      fs.writeFileSync('accounts.tsv', '\nunknown\tfields\nother\tsynthetic-token\n');
      const conflictResponse = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method:'POST', headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'survey_server_creation',arguments:{id:'7',account:'email:test'}}})
      });
      const conflict = await conflictResponse.json(); assert.equal(conflict.result.isError, false);
      const surveyed = JSON.parse(conflict.result.content[0].text);
      assert.equal(surveyed.ownershipConflict, undefined);
      assert.equal(JSON.stringify(surveyed).includes('secret-fixture'),false);
      const joinabilityTool = catalog.TOOLS_BY_NAME.get('survey_server_joinability');
      assert.ok(joinabilityTool);
      assert.ok(agent.stack.some(layer => layer.route?.path === '/server/:id/joinabilitySurvey' && layer.route.methods.get));
      const joinResponse = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method:'POST', headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'survey_server_joinability',arguments:{id:'7'}}})
      });
      const joined = await joinResponse.json(); assert.equal(joined.result.isError,false);
      const report = JSON.parse(joined.result.content[0].text);
      assert.equal(report.state,'false'); assert.equal(report.java.statusPing.verdict,'SKIPPED');
      assert.equal(report.bedrock,null); assert.match(report.bedrockReason,/panel does not display/);
      assert.equal((await call(agent, '/server/7/joinabilitySurvey')).status,401);
      assert.ok(catalog.TOOLS_BY_NAME.get('get_node_instance_status'));
      assert.equal((await call(agent, '/node/instance-status')).status,401);
      const nodeResponse = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method:'POST', headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:6,method:'tools/call',params:{name:'get_node_instance_status',arguments:{}}})
      });
      const nodeResult = await nodeResponse.json(); assert.equal(nodeResult.result.isError,false);
      const nodeReport=JSON.parse(nodeResult.result.content[0].text);assert.equal(nodeReport.nodeName.status,'unavailable');
      assert.equal(nodeReport.instances.status!==undefined,true);assert.equal(nodeReport.capacity.status,'ok');assert.equal(nodeReport.capacity.maxServers,8);assert.equal(nodeReport.capacity.numServers,1);assert.equal(nodeReport.capacity.agentNumServers,1);assert.equal(nodeReport.capacity.overCapacity,false);
      assert.doesNotMatch(JSON.stringify(nodeReport),/secret-fixture/);
      assert.ok(catalog.TOOLS_BY_NAME.get('survey_server_restart'));
      assert.equal((await call(agent, '/server/7/restartSurvey')).status,401);
      const restartResponse = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method:'POST', headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:5,method:'tools/call',params:{name:'survey_server_restart',arguments:{id:'7'}}})
      });
      const restartResult = await restartResponse.json(); assert.equal(restartResult.result.isError,false);
      assert.equal(JSON.parse(restartResult.result.content[0].text).status,'fixture');
      assert.ok(catalog.TOOLS_BY_NAME.get('survey_server_sftp'));
      assert.equal((await call(agent, '/server/7/sftpSurvey')).status,401);
      const sftpResponse = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method:'POST', headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'survey_server_sftp',arguments:{id:'7',account:'email:test'}}})
      });
      const sftpResult = await sftpResponse.json(); assert.equal(sftpResult.result.isError,false);
      const sftpReport = JSON.parse(sftpResult.result.content[0].text);
      assert.equal(sftpReport.status,'fixture'); assert.equal(sftpReport.account,'email:test');
      fs.writeFileSync('accounts/email:admin.json',JSON.stringify({token:'admin-fixture',adminAccess:true,accountId:'admin'}));
      const bad = await call(agent, '/server/99999/joinabilitySurvey', {username:'email:admin', token:'admin-fixture'});
      assert.equal(bad.status,400); assert.equal(bad.body.error,'invalid_id');

    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  } finally { process.chdir(cwd); fs.rmSync(tmp,{recursive:true,force:true}); }
});
