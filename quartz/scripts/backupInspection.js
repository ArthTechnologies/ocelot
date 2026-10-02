const fs = require("node:fs");
const path = require("node:path");
const yauzl = require("yauzl");
const state = require("./backupState.js");

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function numeric(value, name) {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,15})$/.test(value) || !Number.isSafeInteger(Number(value))) {
    fail(400, `${name} must be a non-negative safe integer without leading zeros`);
  }
  return value;
}

function pageNumber(value, fallback, maximum, name) {
  if (value === undefined) return fallback;
  numeric(value, name);
  const n = Number(value);
  if (n > maximum || (name === "limit" && n < 1)) fail(400, `${name} is out of range`);
  return n;
}

// Refuse symlinked roots, server folders and ZIPs, rather than following links
// into another server's backups or outside the backup tree.
async function directory(id) {
  numeric(id, "id");
  const root = path.resolve("backups");
  const dir = path.join(root, id);
  for (const part of [root, dir]) {
    try {
      const stat = await fs.promises.lstat(part);
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail(400, "Backup directory must be a real directory");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  return dir;
}

function progress(id) {
  numeric(id, "id");
  const p = state.progress[id];
  if (!p) return null;
  // Explicit allowlist: never expose future credentials or raw spawn errors.
  const result = {};
  for (const key of ["status", "progress", "startTime", "timestamp", "totalFiles", "filesProcessed", "completedTime"]) {
    if (p[key] !== undefined) result[key] = p[key];
  }
  if (p.error) result.error = /^Zip failed with code \d+$/.test(p.error) ? p.error : "Backup job failed; consult the node's backup logs";
  return result;
}

async function inventory(id, query = {}) {
  const limit = pageNumber(query.limit, 50, 200, "limit");
  const offset = pageNumber(query.offset, 0, 1000000, "offset");
  const dir = await directory(id);
  const result = {
    id, directoryExists: !!dir, scope: "world_only", ownershipVerified: false,
    integrityVerified: false, retention: "Space-based pruning; no fixed expiry is recorded",
    warning: "Backup folders are keyed by reusable server slot id, not customer. Confirm ownership separately; archive presence does not prove a successful or restorable backup.",
    progress: progress(id), progressHistory: "In-memory only; cleared on restart and shortly after success",
    backups: [], total: 0, offset, limit, nextOffset: null,
  };
  if (!dir) return result;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const names = entries.filter(e => e.isFile() && /^(0|[1-9]\d{0,15})\.zip$/.test(e.name))
    .map(e => e.name).filter(name => Number.isSafeInteger(Number(name.slice(0, -4))) && Number(name.slice(0, -4)) <= 8640000000000000)
    .sort((a, b) => Number(b.slice(0, -4)) - Number(a.slice(0, -4)));
  result.total = names.length;
  const selected = names.slice(offset, offset + limit);
  for (const name of selected) {
    try {
      const stat = await fs.promises.lstat(path.join(dir, name));
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const timestamp = name.slice(0, -4);
      const current = state.progress[id];
      result.backups.push({ timestamp, createdAt: new Date(Number(timestamp)).toISOString(),
        sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString(),
        status: current && String(current.timestamp) === timestamp ? current.status : "unverified",
      });
    } catch (error) {
      if (error.code !== "ENOENT") throw error; // pruning raced this read
    }
  }
  if (offset + limit < names.length) result.nextOffset = offset + limit;
  return result;
}

async function contents(id, timestamp, query = {}) {
  numeric(timestamp, "timestamp");
  const limit = pageNumber(query.limit, 100, 500, "limit");
  const offset = pageNumber(query.offset, 0, 100000, "offset");
  const dir = await directory(id);
  if (!dir) fail(404, "Backup not found");
  const p = state.progress[id];
  if (p && String(p.timestamp) === timestamp && p.status === "in_progress") fail(409, "Backup is still being written");
  const file = path.join(dir, `${timestamp}.zip`);
  let handle;
  try {
    const fileStat = await fs.promises.lstat(file);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) fail(400, "Backup must be a regular ZIP file");
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) fail(400, "Backup must be a regular ZIP file");
    // Own the file handle: yauzl.fromFd closes even with autoClose:false.
    const reader = new yauzl.RandomAccessReader();
    reader.read = (buffer, offset, length, position, callback) => {
      handle.read(buffer, offset, length, position).then(
        result => callback(null, result.bytesRead), callback
      );
    };
    return await new Promise((resolve, reject) => {
      // Read only ZIP directory metadata. Never extract or read entry payloads.
      yauzl.fromRandomAccessReader(reader, stat.size, { lazyEntries: true, autoClose: false }, (error, zip) => {
        if (error) return reject(Object.assign(new Error("Backup ZIP directory is unreadable or incomplete"), { status: 422 }));
        const result = { id, timestamp, entries: [], total: zip.entryCount, offset, limit,
          nextOffset: offset + limit < zip.entryCount ? offset + limit : null,
          integrityVerified: false, warning: "Directory listing only; entry data and CRCs are not verified. Paths are untrusted archive metadata." };
        let index = 0;
        let returnedBytes = 0;
        const timer = setTimeout(() => finish(new Error("Backup inspection timed out")), 10000);
        let settled = false;
        function finish(err) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          zip.close();
          if (err) reject(Object.assign(new Error("Backup ZIP directory is unreadable or incomplete"), { status: 422 }));
          else {
            result.nextOffset = offset + result.entries.length < result.total && result.entries.length > 0
              ? offset + result.entries.length : null;
            resolve(result);
          }
        }
        zip.on("error", finish);
        zip.on("end", () => finish());
        zip.on("entry", entry => {
          if (index++ >= offset) {
            const metadata = { path: entry.fileName, sizeBytes: entry.uncompressedSize,
              compressedBytes: entry.compressedSize, directory: entry.fileName.endsWith("/") };
            const bytes = Buffer.byteLength(JSON.stringify(metadata));
            if (result.entries.length && returnedBytes + bytes > 200000) return finish();
            returnedBytes += bytes;
            result.entries.push(metadata);
          }
          if (result.entries.length >= limit) finish();
          else zip.readEntry();
        });
        zip.readEntry();
      });
    });
  } catch (error) {
    if (error.code === "ENOENT") fail(404, "Backup not found");
    if (error.code === "ELOOP") fail(400, "Symlinked backups are not allowed");
    throw error;
  } finally {
    if (handle) await handle.close();
  }
}

module.exports = { inventory, contents, progress };
