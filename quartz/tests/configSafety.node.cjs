// Config reset protection: parsing, merge, validation, atomic/serialised
// replacement, known-good retention and Stripe initialisation. Fixtures use
// obviously fake values; assertions never print config contents.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process'), crypto = require('node:crypto');
const configFile = require('../scripts/configFile'), backup = require('../scripts/configBackup'), stripeClient = require('../scripts/stripeClient');
const TEMPLATE = fs.readFileSync(path.join(__dirname, '../assets/template/config.txt'), 'utf8');
const GOOD = 'mode=provider\nnodeName=n1\nstripeKey=sk_test_FAKEKEY1234567890==\npepper=fixed-pepper-value\nmaxServers=4\ncloudflareKey=a=b=c\n';
const fx = (fn) => async () => {
  const old = process.cwd(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-safety-'));
  process.chdir(dir);
  try { fs.mkdirSync('assets/template', { recursive: true }); fs.writeFileSync('assets/template/config.txt', TEMPLATE); await fn(dir); }
  finally { process.chdir(old); fs.rmSync(dir, { recursive: true, force: true }); }
};
const run = (options) => configFile.updateOnStartup(options);
const raw = () => fs.readFileSync('config.txt', 'utf8');
const rejects = (fn, code) => assert.throws(fn, (e) => e.name === 'ConfigError' && (!code || e.code === code));

test('parser splits on the first = only, ignores comments and CRLF, matches exact keys', () => {
  const c = configFile.parseConfig('# mode=solo\r\nmode=user\r\ndockerMode=false\ncloudflareKey=a=b==\nempty=\nnoequals\n=novalue\n');
  assert.equal(c.mode, 'user'); assert.equal(c.dockerMode, 'false'); assert.equal(c.cloudflareKey, 'a=b==');
  assert.equal(c.empty, ''); assert.equal(Object.keys(c).length, 4);
});
test('getConfig keeps values containing =, and rejects an empty file instead of returning blanks', fx(() => {
  const { getConfig } = require('../scripts/utils.js');
  fs.writeFileSync('config.txt', GOOD);
  assert.equal(getConfig().cloudflareKey, 'a=b=c'); assert.equal(getConfig().stripeKey, 'sk_test_FAKEKEY1234567890==');
  fs.writeFileSync('config.txt', ''); assert.throws(() => getConfig(), /empty/);
  fs.rmSync('config.txt'); assert.deepEqual(getConfig(), {});
}));
test('migration keeps existing values (including =), adds new template keys, keeps unknown keys', fx(() => {
  fs.writeFileSync('config.txt', GOOD + 'customLegacy=x=y\n');
  assert.equal(run().changed, true);
  const c = configFile.parseConfig(raw());
  assert.equal(c.stripeKey, 'sk_test_FAKEKEY1234567890=='); assert.equal(c.cloudflareKey, 'a=b=c'); assert.equal(c.maxServers, '4');
  assert.equal(c.pepper, 'fixed-pepper-value'); assert.equal(c.customLegacy, 'x=y'); assert.ok('enableFreeTrial' in c);
}));
test('an unchanged config is not rewritten (same inode and mtime) and no lock or temp files remain', fx(() => {
  fs.writeFileSync('config.txt', GOOD); run();
  const before = fs.statSync('config.txt'); const text = raw();
  assert.equal(run().changed, false); assert.equal(run().changed, false);
  const after = fs.statSync('config.txt');
  assert.equal(after.ino, before.ino); assert.equal(after.mtimeMs, before.mtimeMs); assert.equal(raw(), text);
  assert.deepEqual(fs.readdirSync('.').filter((n) => /lock|tmp/.test(n)), []);
}));
test('empty pepper gets random randomness, not the hash of an empty string, and then stays stable', fx(() => {
  fs.writeFileSync('config.txt', 'mode=solo\nnodeName=n1\npepper=\n'); run();
  const pepper = configFile.parseConfig(raw()).pepper;
  assert.match(pepper, /^[0-9a-f]{64}$/); assert.notEqual(pepper, crypto.createHash('sha256').update('').digest('hex'));
  run(); assert.equal(configFile.parseConfig(raw()).pepper, pepper);
}));
test('forwardingSecret in a template is hashed once and never derived from empty input', () => {
  const deps = { hashNoSalt: (v) => 'h(' + v + ')', randomSecret: () => 'rand' };
  const t = 'mode=user\nforwardingSecret=\n';
  assert.equal(configFile.parseConfig(configFile.mergeConfig(t, 'mode=user\nforwardingSecret=\n', deps)).forwardingSecret, 'hash_h(rand)');
  assert.equal(configFile.parseConfig(configFile.mergeConfig(t, 'mode=user\nforwardingSecret=plain\n', deps)).forwardingSecret, 'hash_h(plain)');
  assert.equal(configFile.parseConfig(configFile.mergeConfig(t, 'mode=user\nforwardingSecret=hash_abc\n', deps)).forwardingSecret, 'hash_abc');
});
test('empty, whitespace, keyless, mode-less and bad-mode configs are rejected and left byte-for-byte unchanged', fx(() => {
  for (const bad of ['', '  \n\n', '# only comments\n', 'nodeName=x\nmaxServers=2\n', 'mode=banana\nnodeName=x\n']) {
    fs.writeFileSync('config.txt', bad); rejects(() => run(), 'EINVALID'); assert.equal(raw(), bad);
  }
  assert.ok(!fs.existsSync('assets/config-backups/known-good.conf'));
}));
test('provider mode needs a stripeKey (checked on the real mode key, not on comments); other modes do not', fx(() => {
  fs.writeFileSync('config.txt', 'mode=provider\nstripeKey=\nnodeName=n\n'); rejects(() => run(), 'EINVALID');
  fs.writeFileSync('config.txt', '# mode=provider\nmode=user\nstripeKey=\nnodeName=n\n'); run();
  fs.writeFileSync('config.txt', 'mode=solo\nstripeKey=\nnodeName=n\npepper=' + configFile.parseConfig(raw()).pepper + '\n'); run();
  assert.equal(configFile.parseConfig(raw()).mode, 'solo');
}));
test('a default-only config is refused when a known-good copy has real settings', fx(() => {
  fs.writeFileSync('config.txt', GOOD); run();
  assert.ok(backup.readKnownGood().toString().includes('nodeName=n1'));
  const defaults = TEMPLATE.replace('mode=provider', 'mode=user'); fs.writeFileSync('config.txt', defaults);
  rejects(() => run(), 'EDEFAULTS'); assert.equal(raw(), defaults);
  assert.ok(backup.readKnownGood().toString().includes('nodeName=n1'));
}));
test('first-time setup output (template with chosen mode) starts normally', fx(() => {
  fs.writeFileSync('config.txt', TEMPLATE.replace('mode=provider', 'mode=solo').replace('nodeName=quartz', 'nodeName=fresh'));
  assert.equal(run().changed, true); assert.equal(configFile.parseConfig(raw()).nodeName, 'fresh');
  assert.match(configFile.parseConfig(raw()).pepper, /^[0-9a-f]{64}$/);
}));
test('an interrupted replace (rename fails) leaves the original intact and no temp file', fx(() => {
  fs.writeFileSync('config.txt', GOOD); const original = raw(), rename = fs.renameSync;
  fs.renameSync = (a, b) => { if (String(b).endsWith('config.txt')) throw Object.assign(new Error('simulated crash'), { code: 'EIO' }); return rename(a, b); };
  try { assert.throws(() => run(), /simulated crash/); } finally { fs.renameSync = rename; }
  assert.equal(raw(), original); assert.deepEqual(fs.readdirSync('.').filter((n) => /tmp|lock/.test(n)), []);
}));
test('atomicWrite refuses empty content, preserves mode, and replaces a symlink target in place', fx(() => {
  assert.throws(() => configFile.atomicWriteConfig(Buffer.alloc(0)), /empty/);
  fs.writeFileSync('real.txt', 'old=1\n', { mode: 0o640 }); fs.symlinkSync('real.txt', 'config.txt');
  configFile.atomicWriteConfig(Buffer.from('new=2\n'));
  assert.ok(fs.lstatSync('config.txt').isSymbolicLink()); assert.equal(fs.readFileSync('real.txt', 'utf8'), 'new=2\n');
  assert.equal(fs.statSync('real.txt').mode & 0o777, 0o640);
}));
test('stale locks (dead pid, or an ownerless old file) never block startup; a live fresh lock is waited out then skipped', fx(() => {
  fs.writeFileSync('config.txt', GOOD);
  fs.writeFileSync('config.txt.lock', '999999999:1:dead'); run();
  fs.writeFileSync('config.txt.lock', ''); fs.utimesSync('config.txt.lock', 1, 1); run();
  assert.ok(!fs.existsSync('config.txt.lock'));
  fs.writeFileSync('config.txt', GOOD + 'added=1\n'); fs.writeFileSync('config.txt.lock', `${process.ppid}:1:live`);
  const text = raw(), result = run({ lock: { waitMs: 150 } });
  assert.equal(result.skipped, true); assert.equal(raw(), text);
  fs.writeFileSync('config.txt', ''); rejects(() => run({ lock: { waitMs: 100 } }), 'EINVALID');
}));
test('overlapping startups serialise: valid config, one pepper, no lock left behind', fx(async (dir) => {
  fs.writeFileSync('config.txt', 'mode=solo\nnodeName=n1\npepper=\n');
  const script = `process.chdir(${JSON.stringify(dir)});try{require(${JSON.stringify(path.join(__dirname, '../scripts/configFile.js'))}).updateOnStartup();}catch(e){console.error(e.message);process.exit(2);}`;
  const codes = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => spawn(process.execPath, ['-e', script], { stdio: 'ignore' }).on('exit', resolve))));
  assert.deepEqual(codes, Array(8).fill(0));
  const c = configFile.parseConfig(raw()); assert.match(c.pepper, /^[0-9a-f]{64}$/); assert.equal(c.mode, 'solo');
  assert.deepEqual(fs.readdirSync('.').filter((n) => /tmp|lock/.test(n)), []);
  const stable = raw(); run(); assert.equal(raw(), stable);
}));
test('known-good survives rotation floods, zero-byte and default-only snapshots', fx(() => {
  fs.writeFileSync('config.txt', GOOD); run();
  assert.equal(backup.snapshot(Buffer.alloc(0)), false);
  for (let i = 0; i < 60; i++) backup.snapshot(Buffer.from('mode=user\nnodeName=flood' + i + '\n'));
  assert.equal(fs.readdirSync('assets/config-backups').filter((n) => n.endsWith('.conf') && n !== 'known-good.conf').length, 50);
  assert.ok(backup.readKnownGood().toString().includes('nodeName=n1'));
  assert.equal(fs.statSync('assets/config-backups/known-good.conf').mode & 0o777, 0o600);
  // sampling only promotes valid, non-default configs
  fs.writeFileSync('config.txt', ''); assert.equal(configFile.sampleKnownGood(), false);
  fs.writeFileSync('config.txt', TEMPLATE.replace('mode=provider', 'mode=user')); assert.equal(configFile.sampleKnownGood(), false);
  assert.ok(backup.readKnownGood().toString().includes('nodeName=n1'));
  fs.writeFileSync('config.txt', backup.readKnownGood().toString().replace('nodeName=n1', 'nodeName=n2')); assert.equal(configFile.sampleKnownGood(), true);
  assert.ok(backup.readKnownGood().toString().includes('nodeName=n2'));
}));
test('errors and logs name settings, never values', fx(() => {
  fs.writeFileSync('config.txt', 'mode=provider\nstripeKey=SECRETVALUE\n');
  try { run(); assert.fail('expected rejection'); } catch (e) { assert.ok(!e.message.includes('SECRETVALUE')); }
}));
test('Stripe client: provider mode with no key fails clearly; other modes get a client that fails only on use', () => {
  assert.throws(() => stripeClient.createStripe('', undefined, { mode: 'provider' }), /stripeKey is missing in config\.txt/);
  assert.throws(() => stripeClient.createStripe(undefined, undefined, { mode: 'provider' }), /stripeKey is missing/);
  const stub = stripeClient.createStripe('', undefined, { mode: 'user' });
  assert.ok(stub); assert.throws(() => stub.customers.list(), /stripeKey is missing/);
  const made = []; const load = () => (k, o) => { made.push([k, o]); return { real: true }; };
  assert.deepEqual(stripeClient.createStripe('sk_test_fake', undefined, { mode: 'provider', load }), { real: true });
  stripeClient.createStripe('sk_test_fake', { module: 'stripe-modern', clientOptions: { apiVersion: 'v' } }, { mode: 'provider', load });
  assert.deepEqual(made[1], ['sk_test_fake', { apiVersion: 'v' }]);
});

const FULL = TEMPLATE.replace('stripeKey=', 'stripeKey=sk_test_FAKEKEY1234567890').replace('nodeName=quartz', 'nodeName=n1').replace('maxServers=8', 'maxServers=4');
test('a truncated provider config (mode + long stripeKey + one known key) is rejected and cannot replace known-good', fx(() => {
  fs.writeFileSync('config.txt', FULL); run();
  const good = backup.readKnownGood().toString();
  const truncated = 'mode=provider\nnodeName=n1\nstripeKey=sk_test_FAKEKEY1234567890\n';
  fs.writeFileSync('config.txt', truncated);
  rejects(() => run(), 'ETRUNCATED'); assert.equal(raw(), truncated);
  assert.equal(backup.readKnownGood().toString(), good);
  assert.ok(configFile.lostSettings(truncated, good, TEMPLATE).includes('maxServers'));
}));
test('an older config that only lacks newly added template keys still migrates and updates known-good', fx(() => {
  fs.writeFileSync('config.txt', FULL); run();
  const older = raw().split('\n').filter((l) => !/^(enableFreeTrial|staffCloneSlots|observerUrl|cloudflareVerifySiteKey)=/.test(l)).join('\n');
  fs.writeFileSync('config.txt', older.replace('maxServers=4', 'maxServers=6')); assert.equal(run().changed, true);
  const c = configFile.parseConfig(raw()); assert.equal(c.maxServers, '6'); assert.ok('enableFreeTrial' in c);
  assert.ok(backup.readKnownGood().toString().includes('enableFreeTrial='));
}));
test('periodic sampling ignores a partial or blanked config and keeps the good copy', fx(() => {
  fs.writeFileSync('config.txt', FULL); run();
  const good = backup.readKnownGood().toString(), merged = raw();
  fs.writeFileSync('config.txt', 'mode=provider\nnodeName=n1\nstripeKey=sk_test_FAKEKEY1234567890\n');
  assert.equal(configFile.sampleKnownGood(), false);
  fs.writeFileSync('config.txt', merged.replace('maxServers=4', 'maxServers='));
  assert.equal(configFile.sampleKnownGood(), false);
  assert.equal(backup.readKnownGood().toString(), good);
  fs.writeFileSync('config.txt', merged.replace('maxServers=4', 'maxServers=6')); assert.equal(configFile.sampleKnownGood(), true);
  assert.ok(backup.readKnownGood().toString().includes('maxServers=6'));
}));
test('a lock held by a live process is never removed for its age', fx(() => {
  fs.writeFileSync('config.txt', FULL); run();
  fs.writeFileSync('config.txt', FULL + 'added=1\n'); fs.writeFileSync('config.txt.lock', `${process.ppid}:1:live`); fs.utimesSync('config.txt.lock', 1, 1);
  const text = raw(); assert.equal(run({ lock: { waitMs: 150, staleMs: 1 } }).skipped, true);
  assert.equal(raw(), text); assert.equal(fs.readFileSync('config.txt.lock', 'utf8'), `${process.ppid}:1:live`);
}));
