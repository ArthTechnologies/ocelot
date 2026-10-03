const path = require('path');
const yauzl = require('yauzl');

function validateEntryName(name) {
  const normalized = name.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(part => part && part !== '.');
  if (!name || name.includes('\0') || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || parts.includes('..')) {
    throw new Error('Archive contains a path outside the clone.');
  }
  return parts;
}

// Inspect the central directory before unzip sees a staff-provided archive.
// Reject paths and Unix link/special-file entries that could escape the clone
// or redirect later members through a link created earlier in the archive.
function validateCloneArchive(zipPath, serverId, destination) {
  return new Promise((resolve, reject) => {
    const root = path.resolve(`servers/${serverId}`);
    const destinationPath = path.resolve(root, destination);
    if (destinationPath !== root && !destinationPath.startsWith(root + path.sep)) {
      return reject(new Error('Archive destination escapes the clone.'));
    }
    if (destinationPath === path.join(root, 'server.json')) {
      return reject(new Error('Archive destination is protected clone metadata.'));
    }

    yauzl.open(zipPath, { lazyEntries: true }, (openError, zip) => {
      if (openError) return reject(openError);
      let done = false;
      const fail = error => {
        if (done) return;
        done = true;
        zip.close();
        reject(error);
      };
      zip.on('error', fail);
      zip.on('end', () => {
        if (done) return;
        done = true;
        resolve();
      });
      zip.on('entry', entry => {
        let parts;
        try { parts = validateEntryName(entry.fileName); } catch (error) { return fail(error); }
        const target = path.resolve(destinationPath, ...parts);
        if (target !== root && !target.startsWith(root + path.sep)) {
          return fail(new Error('Archive contains a path outside the clone.'));
        }
        if (target === path.join(root, 'server.json')) {
          return fail(new Error('Archive contains protected clone metadata.'));
        }
        let current = root;
        for (const component of path.relative(root, target).split(path.sep).filter(Boolean)) {
          current = path.join(current, component);
          try {
            if (require('fs').lstatSync(current).isSymbolicLink()) {
              return fail(new Error('Archive destination contains a symbolic link.'));
            }
          } catch (error) {
            if (error.code !== 'ENOENT') return fail(error);
          }
        }
        const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
        const type = mode & 0o170000;
        if (type === 0o120000 || (type !== 0 && type !== 0o100000 && type !== 0o040000)) {
          return fail(new Error('Archive contains a symbolic link or special file.'));
        }
        zip.readEntry();
      });
      zip.readEntry();
    });
  });
}

module.exports = { validateCloneArchive, validateEntryName };
