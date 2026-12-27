// Crash-safe JSON files. utils.writeJSON used to truncate the file and then
// write it, so a kill or a full disk in between left an empty or half-written
// file. readJSON then returned {} for it, and the next code to run saw an
// account with no servers or a data.json with no serverStates (which drives
// auto-start after a reboot). Dallas 3's config.txt had zero-byte copies from
// exactly this. Dependency-free so tests can load it without config.txt.

const fs = require("fs");
const path = require("path");

let counter = 0;

// Write to a temp file in the same folder, fsync it, then rename over the
// target. A reader sees the old file or the new one, never a mix. Throws on
// failure and removes its temp file.
function atomicWriteFile(file, text) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${++counter}`);
  let fd = null;
  try {
    let mode = 0o644;
    try { mode = fs.statSync(file).mode & 0o777; } catch (_) {}
    fd = fs.openSync(tmp, "w", mode);
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw error;
  }
}

// { status: "ok" | "missing" | "corrupt", json, error }. "corrupt" covers an
// empty file and one that does not parse, which readJSON flattens into {}.
function readJSONChecked(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { status: "missing", json: {} };
    return { status: "corrupt", json: {}, error };
  }
  try {
    return { status: "ok", json: JSON.parse(text) };
  } catch (error) {
    return { status: "corrupt", json: {}, error };
  }
}

// Keep a copy of an unreadable file for a human, once per path per process.
// It goes under logs/corrupt-json/, not next to the original: folders such as
// accounts/ are scanned and every file in them is read as a record.
const quarantined = new Set();
function quarantineCorrupt(file) {
  if (quarantined.has(file)) return null;
  quarantined.add(file);
  try {
    const dir = path.join("logs", "corrupt-json");
    fs.mkdirSync(dir, { recursive: true });
    const name = `${Date.now()}-${String(file).replace(/[\\/]+/g, "_")}`;
    fs.copyFileSync(file, path.join(dir, name));
    return name;
  } catch (_) {
    return null;
  }
}

module.exports = { atomicWriteFile, readJSONChecked, quarantineCorrupt };
