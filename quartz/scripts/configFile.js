// Safe handling of config.txt: exact parsing, template merge, validation,
// serialised atomic replacement and known-good protection.
//
// Why this exists: run.js used to rewrite config.txt from the template on
// every boot with fs.writeFileSync (which truncates first), split lines on
// every '=' (cutting values short), and replaced an empty or interrupted file
// with the template defaults, which the rotating snapshots then recorded too.
// Nothing here ever logs or throws a config *value*; messages name keys only.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const configBackup = require('./configBackup.js');

const MODES = ['solo', 'user', 'provider'];
const LOCK_STALE_MS = 60 * 1000;
const LOCK_WAIT_MS = 5000;

class ConfigError extends Error {
  constructor(message, code) { super(message); this.name = 'ConfigError'; this.code = code || 'ECONFIG'; }
}

// key=value, split on the FIRST '=' only so values may contain '=' (base64
// padding, URLs with query strings). Comment lines (#) never define keys; a
// later duplicate wins, like the old parser. Values keep inner whitespace.
function parseEntries(text) {
  const entries = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trimStart().startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    if (!key) continue;
    entries.push([key, line.slice(index + 1)]);
  }
  return entries;
}
function parseConfig(text) {
  const config = {};
  for (const [key, value] of parseEntries(text)) config[key] = value;
  return config;
}

function randomSecret() { return crypto.randomBytes(32).toString('hex'); }

// Merge the current config into the template: template order and comments,
// current values. Keys the template does not know are kept (appended) rather
// than silently dropped. Returns the new text.
function mergeConfig(templateText, currentText, deps = {}) {
  const current = parseConfig(currentText);
  const used = new Set();
  const out = String(templateText).split('\n').map((line) => {
    const index = line.indexOf('=');
    if (index <= 0 || line.trimStart().startsWith('#')) return line;
    const key = line.slice(0, index).trim();
    const hasCurrent = Object.prototype.hasOwnProperty.call(current, key);
    let value = hasCurrent ? current[key] : line.slice(index + 1);
    if (hasCurrent) used.add(key);
    if (value === 'undefined') value = '';
    // Secrets are generated from fresh randomness, never derived from an
    // empty value (that would be the public hash of an empty string).
    if (key === 'pepper' && value === '') value = (deps.randomSecret || randomSecret)();
    if (key === 'forwardingSecret') {
      if (value === '') value = 'hash_' + (deps.hashNoSalt || ((v) => require('./files.js').hashNoSalt(v)))((deps.randomSecret || randomSecret)());
      else if (!value.includes('hash_')) value = 'hash_' + (deps.hashNoSalt || ((v) => require('./files.js').hashNoSalt(v)))(value);
    }
    return key + '=' + value;
  });
  const extras = Object.keys(current).filter((key) => !used.has(key)).map((key) => key + '=' + current[key]);
  while (out.length && out[out.length - 1] === '') out.pop();
  if (extras.length) out.push('', '# Settings not in the template (kept as-is):', ...extras);
  return out.join('\n') + '\n';
}

// Problems that mean "do not touch this file". Names only, never values.
function validateConfig(text, templateText) {
  const problems = [];
  if (!text || !String(text).trim()) return ['config.txt is empty'];
  const config = parseConfig(text);
  const keys = Object.keys(config);
  if (!keys.length) return ['config.txt has no key=value settings'];
  if (!MODES.includes(config.mode)) problems.push('mode must be one of ' + MODES.join(', '));
  if (config.mode === 'provider' && (!config.stripeKey || config.stripeKey.length < 10)) {
    problems.push('stripeKey is missing or too short (required when mode=provider)');
  }
  if (templateText) {
    const known = Object.keys(parseConfig(templateText));
    if (!keys.some((key) => known.includes(key) && key !== 'mode')) problems.push('config.txt has none of the expected settings');
  }
  return problems;
}

// Non-empty settings in the reference (known-good) copy that the candidate no
// longer has at all, or has blanked. A truncated or reset file loses settings;
// an older file that merely lacks newly added template keys loses none.
// Returns key names only. Deliberate removals need the known-good copy deleted.
function lostSettings(candidateText, referenceText, templateText = '') {
  const candidate = parseConfig(candidateText), reference = parseConfig(referenceText), defaults = parseConfig(templateText);
  // A lost setting that still equals the template default is restored by the
  // merge and loses nothing; only customised values count.
  return Object.keys(reference).filter((key) => reference[key] !== '' && key !== 'setup' && reference[key] !== defaults[key] && (candidate[key] === undefined || candidate[key] === ''));
}

// True when every value is empty or equals the template default. mode and the
// generated pepper are ignored: a reset file still passes for another mode.
function isDefaultOnly(text, templateText) {
  const config = parseConfig(text), defaults = parseConfig(templateText);
  return Object.keys(config).filter((key) => key !== 'mode' && key !== 'pepper').every((key) => config[key] === '' || config[key] === defaults[key]);
}

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Exclusive lock file beside config.txt. A lock is stale when its owner pid is
// gone (or, with no readable owner, older than LOCK_STALE_MS); stale locks are removed, so a crash
// can never block startup. Timing out throws ConfigError('ELOCK'); callers
// skip the rewrite instead of failing to boot.
function withLock(target, fn, options = {}) {
  const lock = target + '.lock', waitMs = options.waitMs ?? LOCK_WAIT_MS, staleMs = options.staleMs ?? LOCK_STALE_MS;
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      try { fs.writeSync(fd, token); } finally { fs.closeSync(fd); }
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let content = null, age = Infinity;
      try { content = fs.readFileSync(lock, 'utf8'); age = Date.now() - fs.statSync(lock).mtimeMs; } catch (_) { continue; }
      const owner = parseInt(content.split(':')[0], 10);
      // A live owner's lock is never removed for its age (it may just be slow
      // or paused); age only clears locks with no readable owner, e.g. a crash
      // between creating the file and writing the pid.
      if (Number.isInteger(owner) && owner > 0 ? !pidAlive(owner) : age > staleMs) {
        // Only remove the exact lock we inspected.
        try { if (fs.readFileSync(lock, 'utf8') === content) fs.unlinkSync(lock); } catch (_) {}
        continue;
      }
      if (Date.now() >= deadline) throw new ConfigError('another process is updating config.txt', 'ELOCK');
      sleep(50);
    }
  }
  try { return fn(); }
  finally { try { if (fs.readFileSync(lock, 'utf8') === token) fs.unlinkSync(lock); } catch (_) {} }
}

// Write a temp file in the same directory, fsync, verify it reads back intact,
// then rename over config.txt. A configured symlink is replaced at its target.
function atomicWriteConfig(buffer, file = 'config.txt') {
  buffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer));
  if (!buffer.length) throw new ConfigError('refusing to write an empty config.txt');
  let target = file, mode = 0o600;
  try { target = fs.realpathSync(file); mode = fs.statSync(target).mode & 0o777; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const dir = path.dirname(target);
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
    fs.writeFileSync(fd, buffer); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    if (!fs.readFileSync(temp).equals(buffer)) throw new ConfigError('temporary config did not read back intact');
    fs.renameSync(temp, target);
    let dirFd;
    try { dirFd = fs.openSync(dir, 'r'); fs.fsyncSync(dirFd); } catch (_) {} finally { if (dirFd !== undefined) fs.closeSync(dirFd); }
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {}
    try { fs.unlinkSync(temp); } catch (_) {}
    throw error;
  }
}

// Startup: validate, merge, back up, and replace only when something changed.
// Throws ConfigError (config.txt untouched) when the file looks damaged.
function updateOnStartup(options = {}) {
  const templateFile = options.template || 'assets/template/config.txt';
  const templateText = fs.readFileSync(templateFile, 'utf8');
  const file = options.file || 'config.txt';
  let target;
  try { target = fs.realpathSync(file); } catch (e) { throw new ConfigError('config.txt is missing', 'ENOENT'); }
  const run = () => {
    const original = configBackup.readConfig();
    const text = original.toString('utf8');
    const problems = validateConfig(text, templateText);
    if (problems.length) throw new ConfigError('config.txt was left unchanged: ' + problems.join('; '), 'EINVALID');
    const knownGood = configBackup.readKnownGood();
    if (knownGood && isDefaultOnly(text, templateText) && !isDefaultOnly(knownGood.toString('utf8'), templateText)) {
      throw new ConfigError('config.txt only contains default values but a known-good copy has real settings; config.txt was left unchanged', 'EDEFAULTS');
    }
    if (knownGood) {
      const lost = lostSettings(text, knownGood.toString('utf8'), templateText);
      if (lost.length) throw new ConfigError('config.txt is missing settings that the known-good copy has (' + lost.join(', ') + '), so it may be truncated; config.txt was left unchanged. Restore it from assets/config-backups/known-good.conf, or delete that file if the removal was intended', 'ETRUNCATED');
    }
    const merged = mergeConfig(templateText, text, options.deps);
    const mergedProblems = validateConfig(merged, templateText);
    if (mergedProblems.length) throw new ConfigError('merged config is invalid, config.txt was left unchanged: ' + mergedProblems.join('; '), 'EINVALID');
    try { configBackup.snapshot(original); }
    catch (_) { if (merged !== text) throw new ConfigError('could not back up config.txt, so it was not changed', 'EBACKUP'); console.error('[configBackup] Unable to back up configuration.'); }
    let changed = false;
    if (merged !== text) { atomicWriteConfig(Buffer.from(merged), file); changed = true; }
    try { configBackup.saveKnownGood(Buffer.from(merged)); } catch (_) { console.error('[configBackup] Unable to update the known-good copy.'); }
    return { changed };
  };
  try { return withLock(target, run, options.lock); }
  catch (error) {
    if (error.code !== 'ELOCK') throw error;
    // Someone else is mid-update: boot from what is on disk, read-only.
    const text = configBackup.readConfig().toString('utf8');
    const problems = validateConfig(text, templateText);
    if (problems.length) throw new ConfigError('config.txt: ' + problems.join('; '), 'EINVALID');
    console.error('[config] config.txt is being updated by another process; skipping the startup rewrite.');
    return { changed: false, skipped: true };
  }
}

// Periodic sampling: only well-formed, non-default configs reach known-good.
function sampleKnownGood(templateFile = 'assets/template/config.txt') {
  const buffer = configBackup.readConfig();
  const text = buffer.toString('utf8');
  const templateText = fs.readFileSync(templateFile, 'utf8');
  if (validateConfig(text, templateText).length || isDefaultOnly(text, templateText)) return false;
  const knownGood = configBackup.readKnownGood();
  // A partial file must not replace (or be recorded next to) the good copy.
  if (knownGood && lostSettings(text, knownGood.toString('utf8'), templateText).length) return false;
  configBackup.snapshot(buffer);
  return configBackup.saveKnownGood(buffer);
}
function watch(intervalMs = 30000) {
  const timer = setInterval(() => { try { sampleKnownGood(); } catch (_) { console.error('[configBackup] Unable to back up configuration.'); } }, intervalMs);
  timer.unref();
  return timer;
}

module.exports = { lostSettings, ConfigError, MODES, parseConfig, parseEntries, mergeConfig, validateConfig, isDefaultOnly, withLock, atomicWriteConfig, updateOnStartup, sampleKnownGood, watch };
