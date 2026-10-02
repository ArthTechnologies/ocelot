const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quartz-refresh-'));
  fs.mkdirSync(path.join(root, 'assets'));
  const calls = [];
  const mcContainer = { Id: 'mc-id', Config: { OpenStdin: true, StdinOnce: false }, State: { Running: true },
    Mounts: [{ Type: 'bind', Source: path.join(root, 'servers/1'), Destination: '/server' }] };
  const ftpContainer = { Id: 'ftp-id', Name: '/sftp_server', Mounts: [], State: { Running: true } };
  const containers = [mcContainer, ftpContainer];
  const localPath = { ...path, resolve: (...args) => path.resolve(root, ...args) };
  const module = { exports: {} };
  const childProcess = { execFileSync(bin, args) {
    calls.push([bin, ...args]);
    assert.equal(bin, 'docker');
    if (args[0] === 'ps') return containers.map(c => c.Id).join('\n');
    assert.equal(args[0], 'inspect');
    const found = args.slice(1).map(id => containers.find(c => c.Id === id));
    if (found.some(c => !c)) throw new Error('No such container');
    return JSON.stringify(found);
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../scripts/refreshCode.js'), 'utf8'), {
    require: name => name === 'path' ? localPath : name === 'child_process' ? childProcess : require(name),
    process: { cwd: () => root, send() {} }, module, console,
  });
  const mc = { snapshotForRefresh: () => [{ id: '1', state: 'true', output: 'console' }],
    restoreAfterRefresh: (...args) => calls.push(['restoreMC', ...args]) };
  const ftp = { snapshotForRefresh: () => ({ users: ['user:secret:mount:1'] }),
    restoreAfterRefresh: saved => calls.push(['restoreFTP', saved]) };
  return { root, calls, mcContainer, ftpContainer, mc, ftp, api: module.exports,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('refresh hands off exact container IDs and FTP credentials without stopping or recreating workloads', () => {
  const f = fixture();
  try {
    const saved = f.api.prepare(f.mc, f.ftp, { dockerMode: 'true' });
    assert.equal(saved.servers[0].containerId, 'mc-id');
    assert.equal(saved.ftp.containerId, 'ftp-id');
    assert.equal(fs.statSync(path.join(f.root, 'assets/refresh-code.json')).mode & 0o777, 0o600);
    f.api.restore(f.api.load(), f.mc, f.ftp);
    assert.equal(f.calls.filter(c => c[0] === 'restoreMC').length, 1);
    assert.equal(f.calls.find(c => c[0] === 'restoreFTP')[1].users[0], 'user:secret:mount:1');
    assert.ok(f.api.load(), 'checkpoint retained until readiness');
    f.api.complete();
    assert.equal(f.api.load(), null);
  } finally { f.cleanup(); }
});

test('refresh proposal validation does not create a recovery checkpoint', () => {
  const f = fixture();
  try {
    const saved = f.api.preflight(f.mc, f.ftp, { dockerMode: true });
    assert.equal(saved.servers[0].containerId, 'mc-id');
    assert.equal(f.api.load(), null);
    assert.equal(fs.existsSync(path.join(f.root, 'assets/refresh-code.json.tmp')), false);
    assert.equal(f.calls.some(call => call[0].startsWith('restore')), false);
  } finally { f.cleanup(); }
});

test('unsafe preflight refuses non-Docker mode, transitional servers, and stdin that closes on detach', () => {
  const f = fixture();
  try {
    assert.throws(() => f.api.prepare(f.mc, f.ftp, { dockerMode: false }), /Docker mode/);
    f.mcContainer.Config.StdinOnce = true;
    assert.throws(() => f.api.prepare(f.mc, f.ftp, { dockerMode: true }), /normal restart/);
    f.mcContainer.Config.StdinOnce = false;
    f.mc.snapshotForRefresh = () => { throw new Error('Server is installing'); };
    assert.throws(() => f.api.prepare(f.mc, f.ftp, { dockerMode: true }), /installing/);
    assert.equal(f.api.load(), null);
  } finally { f.cleanup(); }
});

test('failed recovery keeps checkpoint and validates every container before restoring', () => {
  const f = fixture();
  try {
    const saved = f.api.prepare(f.mc, f.ftp, { dockerMode: true });
    f.mcContainer.Mounts[0].Source = '/someone-elses-server';
    assert.throws(() => f.api.restore(saved, f.mc, f.ftp), /ownership mismatch/);
    assert.ok(f.api.load());
    assert.equal(f.calls.filter(c => c[0].startsWith('restore')).length, 0);
  } finally { f.cleanup(); }
});

test('a container that stopped during the refresh is not reported online', () => {
  const f = fixture();
  try {
    const saved = f.api.prepare(f.mc, f.ftp, { dockerMode: true });
    f.mcContainer.State.Running = false;
    f.api.restore(saved, f.mc, f.ftp);
    assert.equal(f.calls.filter(c => c[0] === 'restoreMC').length, 0);
  } finally { f.cleanup(); }
});

test('supervisor replaces the worker and retains terminal stdin across repeated refreshes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quartz-supervisor-'));
  const entry = path.join(root, 'entry.cjs');
  const supervisor = path.resolve(__dirname, '../scripts/supervisor.js');
  fs.writeFileSync(entry, `if (!process.env.QUARTZ_WORKER) { require(${JSON.stringify(supervisor)}).supervise(__filename); }
  else { console.log('ready ' + process.pid); process.stdin.on('data', d => process.exit(d.toString().trim() === 'refreshCode' ? 75 : 0)); }`);
  const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pids = [];
  let errors = '';
  child.stderr.on('data', d => { errors += d; });
  child.stdout.on('data', chunk => {
    for (const line of chunk.toString().trim().split('\n')) {
      if (!line.startsWith('ready ')) continue;
      pids.push(line);
      child.stdin.write(pids.length < 3 ? 'refreshCode\n' : 'exit\n');
    }
  });
  const timer = setTimeout(() => child.kill(), 10000);
  try {
    const code = await new Promise(resolve => child.on('exit', resolve));
    assert.equal(code, 0, errors);
    assert.equal(new Set(pids).size, 3);
  } finally { clearTimeout(timer); child.kill(); fs.rmSync(root, { recursive: true, force: true }); }
});
