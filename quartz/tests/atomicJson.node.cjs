const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const aj = require('../scripts/atomicJson.js');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-')); }

test('atomicWriteFile replaces the file and leaves no temp file', () => {
  const dir = tmp(); const f = path.join(dir, 'a.json');
  fs.writeFileSync(f, '{"old":true}', { mode: 0o600 });
  aj.atomicWriteFile(f, '{"new":true}');
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { new: true });
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['a.json']);
});

test('a failed write keeps the old file intact and cleans up', () => {
  const dir = tmp(); const f = path.join(dir, 'a.json');
  fs.writeFileSync(f, '{"keep":1}');
  const original = fs.writeSync;
  fs.writeSync = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };
  try { assert.throws(() => aj.atomicWriteFile(f, '{"big":1}'), /ENOSPC/); } finally { fs.writeSync = original; }
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { keep: 1 });
  assert.deepEqual(fs.readdirSync(dir), ['a.json']);
});

test('a process killed mid-write never leaves the target truncated', () => {
  const dir = tmp(); const f = path.join(dir, 'data.json');
  fs.writeFileSync(f, JSON.stringify({ serverStates: ['1:true'] }));
  // The child rewrites a large file in a loop and SIGKILLs itself at a random moment.
  const script = `
    const aj=require(${JSON.stringify(path.resolve(__dirname, '../scripts/atomicJson.js'))});
    const big={serverStates:Array.from({length:200000},(_, i)=>i+':true')};
    setTimeout(()=>process.kill(process.pid,'SIGKILL'), Math.random()*8);
    (function loop(){ aj.atomicWriteFile(${JSON.stringify(f)}, JSON.stringify(big)); setImmediate(loop); })();`;
  for (let i = 0; i < 15; i++) {
    spawnSync(process.execPath, ['-e', script], { timeout: 10000 });
    const r = aj.readJSONChecked(f);
    assert.equal(r.status, 'ok', 'round ' + i);
    assert.ok(Array.isArray(r.json.serverStates));
  }
});

test('readJSONChecked tells missing, corrupt and ok apart', () => {
  const dir = tmp();
  assert.equal(aj.readJSONChecked(path.join(dir, 'nope.json')).status, 'missing');
  fs.writeFileSync(path.join(dir, 'empty.json'), '');
  assert.equal(aj.readJSONChecked(path.join(dir, 'empty.json')).status, 'corrupt');
  fs.writeFileSync(path.join(dir, 'half.json'), '{"a":');
  assert.equal(aj.readJSONChecked(path.join(dir, 'half.json')).status, 'corrupt');
  fs.writeFileSync(path.join(dir, 'ok.json'), '{"a":1}');
  assert.deepEqual(aj.readJSONChecked(path.join(dir, 'ok.json')), { status: 'ok', json: { a: 1 } });
});

test('quarantine copies a corrupt file under logs/, once, never next to it', () => {
  const dir = tmp(); const cwd = process.cwd();
  fs.mkdirSync(path.join(dir, 'accounts'));
  fs.writeFileSync(path.join(dir, 'accounts', 'email:a@b.c.json'), '{"tok');
  process.chdir(dir);
  try {
    const name = aj.quarantineCorrupt('accounts/email:a@b.c.json');
    assert.ok(name);
    assert.equal(aj.quarantineCorrupt('accounts/email:a@b.c.json'), null);
    assert.deepEqual(fs.readdirSync('accounts'), ['email:a@b.c.json']);
    assert.equal(fs.readdirSync('logs/corrupt-json').length, 1);
  } finally { process.chdir(cwd); }
});
