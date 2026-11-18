// Read-only diagnostic: authenticate exactly as the panel's SFTP user and
// compare the chroot's /server listing with the live host folder. No caller
// controls the host, port, SFTP path, username or password.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { Client, utils } = require('ssh2');
const LIMIT = 1000;
function hostKey() {
  return new Promise((resolve, reject) => {
    const files = ['ssh_host_ed25519_key.pub', 'ssh_host_rsa_key.pub', 'ssh_host_ecdsa_key.pub'], keys = [];
    function next() {
      if (!files.length) return keys.length ? resolve(keys) : reject(new Error('host_key_unavailable'));
      execFile('docker', ['exec', 'sftp_server', 'cat', '/etc/ssh/' + files.shift()], { timeout: 3000, maxBuffer: 16384 }, (err, out) => {
        if (!err) {
          const parsed = utils.parseKey(out);
          if (parsed && !(parsed instanceof Error) && !Array.isArray(parsed)) keys.push(parsed.getPublicSSH());
        }
        next();
      });
    }
    next();
  });
}
function hostListing(id) {
  const root = path.join('servers', id), st = fs.lstatSync(root);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('unsafe_server_directory');
  const dir = fs.opendirSync(root), names = [];
  try { let entry; while ((entry = dir.readSync())) { if (names.length >= LIMIT) return { names, complete:false }; names.push(entry.name); } }
  finally { dir.closeSync(); }
  return { names:names.sort(), complete:true };
}
function connectAndList({ port, username, password, key, clientFactory = () => new Client(), timeoutMs = 10000 }) {
  return new Promise(resolve => {
    const client = clientFactory(); let finished = false, keyMismatch = false;
    const timer = setTimeout(() => finish({ status:'timeout' }), timeoutMs);
    function finish(result) { if (finished) return; finished = true; clearTimeout(timer); client.end(); resolve(result); }
    client.on('error', error => finish({ status:keyMismatch ? 'host_key_mismatch' : error.level === 'client-authentication' ? 'authentication_failed' : 'connection_failed' }));
    client.on('close', () => finish({ status:'connection_closed' }));
    client.on('ready', () => client.sftp((err, sftp) => {
      if (err) return finish({ status:'sftp_unavailable' });
      sftp.on('error', () => finish({ status:'sftp_unavailable' }));
      sftp.opendir('/server', (error, handle) => {
        if (error) return finish({ status:'listing_failed' });
        const names = [];
        function read() {
          sftp.readdir(handle, (readError, entries) => {
            if (readError && readError.code !== 1) return finish({ status:'listing_failed' });
            if (entries === false || (readError && readError.code === 1)) { sftp.close(handle, () => {}); return finish({ status:'ok', names:names.sort(), complete:true }); }
            for (const entry of entries) {
              if (entry.filename === '.' || entry.filename === '..') continue;
              if (typeof entry.filename !== 'string' || entry.filename.includes('/') || entry.filename.length > 255) return finish({ status:'invalid_listing' });
              if (names.length >= LIMIT) return finish({ status:'ok', names:names.sort(), complete:false });
              names.push(entry.filename);
            }
            read();
          });
        }
        read();
      });
    }));
    try { client.connect({ host:'127.0.0.1', port, username, password, readyTimeout:timeoutMs,
      hostVerifier: actual => { const valid = Buffer.isBuffer(actual) && key.some(expected => actual.equals(expected)); if (!valid) keyMismatch = true; return valid; } }); }
    catch (_) { finish({ status:'connection_failed' }); }
  });
}
async function survey({ id, accountName, config, ftp, getHostKey = hostKey, connect = connectAndList }) {
  if (typeof id !== 'string' || !/^\d{1,9}$/.test(id) || typeof accountName !== 'string' || !/^[^/\\\x00]+$/.test(accountName) || accountName === '.' || accountName === '..') return { error:'invalid_input' };
  const port = 10000 + Number(config.idOffset) + 99;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || config.dockerMode !== 'true') return { id, status:'configuration_unavailable' };
  let account, before;
  try {
    const file = path.join('accounts', accountName + '.json'), st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 1024 * 1024) throw Error();
    account = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(account.servers) || !account.servers.some(value => String(value) === id) || typeof account.accountId !== 'string' || !/^acc_[A-Za-z0-9_-]+$/.test(account.accountId)) return { id, status:'account_not_listed' };
    const meta = fs.lstatSync(path.join('servers', id, 'server.json'));
    if (!meta.isFile() || meta.isSymbolicLink()) throw Error();
    before = hostListing(id);
  } catch (_) { return { id, status:'local_evidence_unavailable' }; }
  const username = account.accountId.replace('acc_', '').slice(-6) + '.' + id;
  let password;
  try { password = ftp.getTempToken(username); } catch (_) {}
  if (typeof password !== 'string' || !password) return { id, status:'credentials_not_ready' };
  let key;
  try { key = await getHostKey(); if (!Array.isArray(key) || !key.length || key.some(value => !Buffer.isBuffer(value))) throw Error(); }
  catch (_) { return { id, status:'host_key_unavailable' }; }
  const remote = await connect({ port, username, password, key });
  if (remote.status !== 'ok') return { id, status:remote.status, vantage:'node-local' };
  let after;
  try { after = hostListing(id); } catch (_) { return { id, status:'local_evidence_unavailable' }; }
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  const complete = remote.complete && before.complete && after.complete;
  const matches = complete && !changed ? JSON.stringify(remote.names) === JSON.stringify(after.names) : null;
  const secrets = [password, account.token, account.password, account.salt].filter(value => typeof value === 'string' && value.length >= 8);
  const listing = remote.names.map(name => secrets.some(secret => name.includes(secret)) ? '[redacted]' : name);
  return { id, status:'ok', vantage:'node-local', listing, listingComplete:remote.complete,
    localListingComplete:after.complete, matchesLocal:matches, changedDuringCheck:changed,
    explanation: matches === true ? 'The SFTP and local server directory listings match.' : matches === false ? 'The SFTP and local server directory listings differ; check for a stale or incorrect mount.' : 'The listing comparison is incomplete or changed during the check.',
    limitations:['An empty listing can be valid; comparison is based on names only and is a point-in-time node-local check.', 'Does not establish external network reachability or compare file contents.'] };
}
module.exports = { survey, connectAndList, hostListing, hostKey };
