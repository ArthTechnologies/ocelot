// Local, owner-only backups of config.txt. Never log or return config content.
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const DIR = 'assets/config-backups', MAX_BYTES = 1024 * 1024, KEEP = 50;
let lastDigest = null, lastFilename = null;
function readConfig() {
  let fd;
  try {
    // A configured symlink is a supported input; open its resolved target
    // without following a subsequently swapped final path component.
    const target=fs.realpathSync('config.txt');
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) throw Error('unsafe config');
    const buffer=Buffer.alloc(st.size+1), n=fs.readSync(fd,buffer,0,buffer.length,0), after=fs.fstatSync(fd);
    if (n!==st.size || after.size!==st.size || after.mtimeMs!==st.mtimeMs || fs.realpathSync('config.txt')!==target) throw Error('config changed while reading');
    return buffer.subarray(0,n);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function snapshot(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_BYTES) throw Error('invalid config snapshot');
  // A zero-byte config is never worth keeping and would only crowd out real ones.
  if (buffer.length === 0) return false;
  const hash=crypto.createHash('sha256').update(buffer).digest('hex');
  // Anchor all operations to open directories so a swapped symlink cannot
  // redirect a secret snapshot or chmod into another location.
  const flags=fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW;
  let assetsFd, dirFd;
  try {
    assetsFd=fs.openSync('assets',flags);
    const underAssets=`/proc/self/fd/${assetsFd}/config-backups`;
    try { fs.mkdirSync(underAssets,{mode:0o700}); } catch (e) { if (e.code!=='EEXIST') throw e; }
    dirFd=fs.openSync(underAssets,flags); fs.fchmodSync(dirFd,0o700);
    const dir=`/proc/self/fd/${dirFd}`;
    if (hash === lastDigest && lastFilename) {
      let cached;
      try {
        cached=fs.openSync(path.join(dir,lastFilename),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
        const st=fs.fstatSync(cached);
        if(st.isFile() && st.size===buffer.length) {
          const old=Buffer.alloc(st.size+1), n=fs.readSync(cached,old,0,old.length,0);
          if(n===st.size && crypto.createHash('sha256').update(old.subarray(0,n)).digest('hex')===hash) return false;
        }
      } catch (_) {} finally {if(cached!==undefined)fs.closeSync(cached);}
    }
    const prior=fs.readdirSync(dir).filter(name=>/^\d{13}-\d+-[a-f0-9]{12}\.conf$/.test(name)).sort();
    if (prior.length) {
      let previous;
      try {
        previous=fs.openSync(path.join(dir,prior[prior.length-1]),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
        const st=fs.fstatSync(previous);
        if (st.isFile() && st.size === buffer.length && st.size <= MAX_BYTES) {
          const old=Buffer.alloc(st.size+1), n=fs.readSync(previous,old,0,old.length,0);
          if(n===st.size && crypto.createHash('sha256').update(old.subarray(0,n)).digest('hex')===hash) { lastDigest=hash; lastFilename=prior[prior.length-1]; return false; }
        }
      } catch (_) {} finally { if(previous!==undefined)fs.closeSync(previous); }
    }
    const stem=`${String(Date.now()).padStart(13,'0')}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const temporary=path.join(dir,`.${stem}.tmp`), final=path.join(dir,`${stem}.conf`);
    let fd;
    try {
      fd=fs.openSync(temporary,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
      fs.writeFileSync(fd,buffer);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
      fs.renameSync(temporary,final); fs.fsyncSync(dirFd);
    } catch(e) { if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(temporary);}catch(_){} throw e; }
    lastDigest=hash; lastFilename=`${stem}.conf`;
    const names=fs.readdirSync(dir).filter(name=>/^\d{13}-\d+-[a-f0-9]{12}\.conf$/.test(name)).sort();
    for (const name of names.filter(name=>name!==`${stem}.conf`).slice(0,Math.max(0,names.length-KEEP))) {
      const file=path.join(dir,name);try { if(fs.lstatSync(file).isFile())fs.unlinkSync(file); } catch (_) {}
    }
  } finally { if(dirFd!==undefined)fs.closeSync(dirFd);if(assetsFd!==undefined)fs.closeSync(assetsFd); }
  return true;
}
// One protected copy that rotation never prunes: only configs the caller has
// validated (and that are not default-only) should be passed in. Replaced
// atomically, so a crash leaves the previous known-good intact.
const KNOWN_GOOD = 'known-good.conf';
function openBackupDir(create) {
  const flags=fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW;
  const assetsFd=fs.openSync('assets',flags);
  try {
    const underAssets=`/proc/self/fd/${assetsFd}/config-backups`;
    if (create) { try { fs.mkdirSync(underAssets,{mode:0o700}); } catch (e) { if (e.code!=='EEXIST') throw e; } }
    return fs.openSync(underAssets,flags);
  } finally { fs.closeSync(assetsFd); }
}
function readKnownGood() {
  let dirFd, fd;
  try {
    dirFd=openBackupDir(false);
    fd=fs.openSync(`/proc/self/fd/${dirFd}/${KNOWN_GOOD}`,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const st=fs.fstatSync(fd);
    if (!st.isFile() || st.size===0 || st.size>MAX_BYTES) return null;
    const buf=Buffer.alloc(st.size);fs.readSync(fd,buf,0,st.size,0);return buf;
  } catch (_) { return null; }
  finally { if(fd!==undefined)fs.closeSync(fd);if(dirFd!==undefined)fs.closeSync(dirFd); }
}
function saveKnownGood(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length===0 || buffer.length>MAX_BYTES) throw Error('invalid known-good config');
  const current=readKnownGood();
  if (current && current.equals(buffer)) return false;
  let dirFd, fd;
  const stem=`.known-good-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    dirFd=openBackupDir(true); fs.fchmodSync(dirFd,0o700);
    const dir=`/proc/self/fd/${dirFd}`;
    try {
      fd=fs.openSync(path.join(dir,stem),fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
      fs.writeFileSync(fd,buffer);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
      fs.renameSync(path.join(dir,stem),path.join(dir,KNOWN_GOOD));fs.fsyncSync(dirFd);
    } catch (e) { if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(path.join(dir,stem));}catch(_){} throw e; }
  } finally { if(dirFd!==undefined)fs.closeSync(dirFd); }
  return true;
}
function snapshotExisting() {
  try { return snapshot(readConfig()); }
  catch (error) { if(error.code==='ENOENT') { try { fs.lstatSync('config.txt'); } catch (missing) { if(missing.code==='ENOENT') return false; } } throw error; }
}
function watch(intervalMs = 30000) {
  const timer=setInterval(()=>{try{snapshotExisting();}catch(_){console.error('[configBackup] Unable to back up configuration.');}},intervalMs);
  timer.unref();return timer;
}
module.exports={readConfig,snapshot,snapshotExisting,watch,readKnownGood,saveKnownGood};
