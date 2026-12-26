// Cross-process safety of scripts/customerLog.js: several Node processes
// appending to one account's log must not lose entries or leave lock files.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const modulePath = path.resolve(__dirname, '../scripts/customerLog.js');

test('concurrent processes appending to one log lose no entries and leave no lock', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-customerloglock-'));
  try {
    const script = `const l=require(${JSON.stringify(modulePath)});let ok=0;for(let i=0;i<40;i++){if(l.record('acc_race',{event:'server.create',phase:'attempt',n:process.argv[1]+'-'+i}))ok++;}process.stdout.write(String(ok));`;
    const procs = [0, 1, 2, 3, 4].map(n => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script, String(n)], { cwd: tmp });
      let out = ''; child.stdout.on('data', d => { out += d; });
      child.on('error', reject); child.on('close', () => resolve(Number(out)));
    }));
    const written = (await Promise.all(procs)).reduce((a, b) => a + b, 0);
    const entries = JSON.parse(fs.readFileSync(path.join(tmp, 'logs/customerlogs/acc_race.json'), 'utf8'));
    assert.equal(written, 200, 'every record() reported success');
    assert.equal(entries.length, 200, 'no lost updates across processes');
    assert.equal(new Set(entries.map(e => e.n)).size, 200);
    const leftovers = fs.readdirSync(path.join(tmp, 'logs/customerlogs')).filter(f => f !== 'acc_race.json');
    assert.deepEqual(leftovers, []);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a stale lock is taken over, a live lock times out without throwing or blocking forever', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-customerloglock2-'));
  const run = code => spawnSync(process.execPath, ['-e', code], { cwd: tmp, encoding: 'utf8', timeout: 20000 });
  try {
    fs.mkdirSync(path.join(tmp, 'logs/customerlogs'), { recursive: true });
    const lock = path.join(tmp, 'logs/customerlogs/acc_lock.json.lock');
    // left behind by a crashed process 60s ago
    fs.writeFileSync(lock, '99999');
    const old = new Date(Date.now() - 60000); fs.utimesSync(lock, old, old);
    let r = run(`const l=require(${JSON.stringify(modulePath)});process.stdout.write(String(l.record('acc_lock',{event:'e'})))`);
    assert.equal(r.stdout, 'true', r.stderr);
    assert.equal(fs.existsSync(lock), false);

    // fresh lock held by someone else: record gives up after its short wait
    fs.writeFileSync(lock, '1');
    const started = Date.now();
    r = run(`const l=require(${JSON.stringify(modulePath)});process.stdout.write(String(l.record('acc_lock',{event:'e2'})))`);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'false');
    assert.ok(Date.now() - started < 10000);
    assert.ok(fs.existsSync(lock), 'a lock we did not take is left alone');
    const entries = JSON.parse(fs.readFileSync(path.join(tmp, 'logs/customerlogs/acc_lock.json'), 'utf8'));
    assert.deepEqual(entries.map(e => e.event), ['e'], 'the dropped entry did not corrupt the file');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
