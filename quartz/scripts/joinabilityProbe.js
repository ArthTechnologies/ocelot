// Server Joinability survey (#2 of the Ocelot fundamental-failure survey).
//
// Read-mostly, bounded Java/Bedrock evidence for "can a player actually
// reach this server", without ever completing a login on either edition and
// without ever accepting a caller-supplied network target. The only host
// this module will ever contact is 127.0.0.1 at THIS server's own derived
// game port or a configured published Bedrock offset (see voiceChat.js's
// GAME_PORT_BASE convention, shared with mc.js). No other host is used, so
// it cannot become a general network scanner.
//
// Design note and its own known gap: every probe here runs *inside* Quartz,
// on the same host as the Minecraft/Geyser process it is testing. That proves
// only that SOMETHING answered the expected wire protocol on this exact local
// port, from inside the node - it does NOT by itself prove the Minecraft or
// Geyser process is the thing that answered (a reverse proxy, an unrelated
// listener that happens to be bound to the same port, or a container port
// remap on this same host could all produce the same SUCCESS verdict), and it
// proves NOTHING about whether a real player's packet would actually reach
// that port from the public internet (host firewall, cloud security group,
// NAT/port-forwarding and ISP-level blocking are all invisible from here).
// Every result below carries `vantage: "node-local"` for exactly this
// reason - there is no other vantage point available to this process, and
// this module does not invent one.
//
// UDP has no required negative acknowledgement. A `NO_RESPONSE` verdict on
// any UDP stage below is never to be read as "closed" - see each stage's own
// note. The same applies to Bedrock-client-side TCP: a `NO_RESPONSE` here
// only means no reply arrived inside the retry budget.
//
// Login is never attempted on either edition: Java stops at the Status
// state (never sends Login Start) and Bedrock stops at Unconnected
// Ping/Pong (this PR does not attempt Open Connection Request/Reply 1/2 at
// all - see the module-level comment above bedrockPingProbe for why). An
// earlier pseudocode draft of this design did include a login-state probe on
// each edition; both were removed after review because the first
// login-state packet on an offline-mode Java server (or a non-Xbox-Live-
// validating Bedrock auth-type) can cause the server to unilaterally
// complete a real session the instant it replies, with no way to undo that
// after the fact. See CLAUDE.md's "Attempted joins are read out of the
// server's own log, not inferred" note for the same principle applied to
// read-only join history.

const net = require("net");
const dgram = require("dgram");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const voice = require("./voiceChat.js");
const { geyserDisplay } = require("./manualBridge.js");
const { decide } = require("./serverCreationDecision.js");

const TCP_CONNECT_TIMEOUT_MS = 1500;
const TCP_STATUS_TIMEOUT_MS = 2000;
const UDP_TIMEOUT_MS = 800;
const UDP_RETRIES = 3;
const MAX_STATUS_RESPONSE_BYTES = 65536;
const MAX_LOG_SCAN_BYTES = 1024 * 1024;
const MAX_CONFIG_BYTES = 256 * 1024;

// Open each path component without following links. Never return file contents
// to callers; bounded reads also reject hard-linked customer-controlled files.
function readSafe(root, relative, tail = false) {
  const fds = [];
  try {
    let dir = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW); fds.push(dir);
    const parts = relative.split('/');
    for (let i = 0; i < parts.length; i++) {
      const last = i === parts.length - 1;
      const fd = fs.openSync(`/proc/self/fd/${dir}/${parts[i]}`, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (last ? fs.constants.O_NONBLOCK : fs.constants.O_DIRECTORY));
      fds.push(fd);
      if (!last) { dir = fd; continue; }
      const st = fs.fstatSync(fd), limit = tail ? MAX_LOG_SCAN_BYTES : MAX_CONFIG_BYTES;
      if (!st.isFile() || st.nlink !== 1 || (!tail && st.size > limit)) return { status: 'unsafe' };
      const length = Math.min(st.size, limit), start = st.size - length;
      const data = Buffer.alloc(length); let offset = 0;
      while (offset < length) { const n = fs.readSync(fd, data, offset, length - offset, start + offset); if (!n) return { status: 'unreadable' }; offset += n; }
      return { status: 'ok', text: data.toString('utf8'), scannedBytes: length, truncatedStart: start > 0 };
    }
  } catch (err) { return { status: err.code === 'ENOENT' ? 'missing' : ['ELOOP','ENOTDIR'].includes(err.code) ? 'unsafe' : 'unreadable' }; }
  finally { for (const fd of fds.reverse()) fs.closeSync(fd); }
}


const GEYSER_JAR_NAMES = [
  "plugins/cx_geyser-spigot_Geyser.jar",
  "plugins/cx_geyser-velocity_Geyser.jar",
];
const GEYSER_CONFIG_PATHS = [
  "plugins/Geyser-Spigot/config.yml",
  "plugins/Geyser-Velocity/config.yml",
];

// ---------------------------------------------------------------------------
// Config facts (read-only, no network access)
// ---------------------------------------------------------------------------

// Mirrors portSurvey.js's property() shape (status: configured/not_found/
// ambiguous/invalid/missing/unreadable/unsafe) but for the true/false
// properties this survey needs, which property() does not parse (it only
// recognises a bare numeric value).
function readBoolProperty(root, key) {
  const file = readSafe(root, 'server.properties');
  if (file.status !== 'ok') return { status: file.status, value: null };
  const text = file.text;
  const lines = text.split(/\r?\n/).filter((l) => !/^\s*[#;]/.test(l));
  const keyPattern = new RegExp("^\\s*" + key + "\\s*=");
  const matching = lines.filter((l) => keyPattern.test(l));
  if (!matching.length) return { status: "not_found", value: null };
  if (matching.length !== 1) return { status: "ambiguous", value: null };
  const m = matching[0].match(/=\s*(true|false)\s*(?:[#;].*)?$/i);
  return m ? { status: "configured", value: m[1].toLowerCase() === "true" } : { status: "invalid", value: null };
}

// Detects Geyser by the exact installed-plugin jar filenames access.js's own
// bedrockSupport() already relies on. This is necessarily incomplete: a
// manually renamed/placed jar, Geyser running on a proxy in front of this
// server rather than on the server itself, or a future Bedrock-native server
// are all invisible to a filename check. For that reason this result is
// informational evidence only (see configFacts.caveat) and does NOT gate
// bedrockPingProbe - the survey attempts the UDP ping when it can identify a
// safe derived port, even if the jar is not detected. "unreadable" is
// reported separately so a permissions problem is never misread as "Geyser
// isn't installed".
function geyserInstalled(root) {
  let unreadable = false;
  for (const rel of GEYSER_JAR_NAMES) {
    const full = path.join(root, rel);
    try {
      const stat = fs.lstatSync(full);
      if (stat.isFile() && !stat.isSymbolicLink()) return { status: "detected", evidence: rel };
      unreadable = true;
    } catch (err) {
      if (err.code !== "ENOENT") unreadable = true;
    }
  }
  return { status: unreadable ? "unreadable" : "not_detected" };
}

// Looks for lines that plausibly name a NetherNet-related signaling setting,
// WITHOUT assuming any particular key path or schema. Ocelot's own shipped
// geyserconfig.yml template (config-version: 4) predates NetherNet entirely
// and has no such key at all, so "no_keys_found" is the expected result for
// an untouched Ocelot server and must not be read as "NetherNet is off" -
// only as "this file doesn't name it, under this exact filter".
function scanGeyserConfigForTransportHints(root) {
  for (const rel of GEYSER_CONFIG_PATHS) {
    const file = readSafe(root, rel);
    if (file.status === 'missing') continue;
    if (file.status !== 'ok') return { status: file.status, file: rel };
    const count = file.text.split(/\r?\n/).filter(line => /nethernet|warden|signal|transport/i.test(line) && !/^\s*#/.test(line)).length;
    return { status: count ? 'keys_found' : 'no_keys_found', file: rel, count };
  }
  return { status: 'no_geyser_config_found' };
}

// Bounded tail-read of logs/latest.log (same offset math as routes/agent.js's
// logScan), scanned for Geyser's own NetherNet signaling announcement
// (builtin HTTP(S) endpoint vs. the third-party Warden service - see
// server-joinability-probe-pseudocode.md section B4 for the primary-source
// citation). This is a log read, not a network probe: a match only shows
// what Geyser printed about itself, never that a remote client can actually
// complete that signaling exchange. Rotated/.gz logs are not scanned.
function scanLatestLogForSignalingAnnouncement(root) {
  const file = readSafe(root, 'logs/latest.log', true);
  if (file.status !== 'ok') return { status: file.status };
  const count = file.text.split(/\r?\n/).filter(line => /nethernet|warden/i.test(line)).length;
  return { status: count ? 'hints_found' : 'no_hints_found',
    scannedBytes: file.scannedBytes, truncatedStart: file.truncatedStart, count,
    note: 'Matching lines are not returned; a match is not proof of a working signaling service, and no match does not prove absence.' };

}

function configFacts(root) {
  const whiteList = readBoolProperty(root, "white-list");
  const enforceWhitelist = readBoolProperty(root, "enforce-whitelist");
  const onlineMode = readBoolProperty(root, "online-mode");
  const geyser = geyserInstalled(root);
  return {
    whiteList,
    enforceWhitelist,
    onlineMode,
    geyserInstalled: geyser,
    // Always scanned, regardless of geyserInstalled - both scans already
    // report their own "nothing found" status (no_geyser_config_found,
    // missing) when there is nothing to read, so gating them on a filename
    // check that is known to miss manual/proxy-fronted Geyser installs would
    // only hide hints this survey could otherwise still surface.
    transportHints: scanGeyserConfigForTransportHints(root),
    netherNetSignalingLog: scanLatestLogForSignalingAnnouncement(root),
    caveat:
      "Read from server.properties/config.yml/logs/latest.log on disk at probe time, not from the running process's memory. " +
      "whiteList is the key that actually gates a new login (server.properties's own name is \"white-list\"); " +
      "enforceWhitelist only disconnects ALREADY-connected players when the list reloads and does not by itself mean " +
      "unlisted players are rejected at login - do not treat enforceWhitelist as \"whitelist is on\". " +
      "A server can also have its live, in-memory white-list state changed by a console command or plugin without the " +
      "matching server.properties write happening first; Ocelot's own panel always writes both together, but a plugin " +
      "or raw console command is not guaranteed to. " +
      "geyserInstalled is evidence from known jar filenames only; the separate panel display decision gates the Bedrock network probe. " +
      "The probe can be skipped if its target port cannot be determined safely.",
  };
}

// ---------------------------------------------------------------------------
// Java Edition: TCP connect + Server List Ping status request. Never sends
// Handshake(nextState=2) or Login Start - see the module-level comment.
// ---------------------------------------------------------------------------

function writeVarInt(n) {
  const bytes = [];
  let value = n >>> 0;
  do {
    let b = value & 0x7f;
    value >>>= 7;
    if (value !== 0) b |= 0x80;
    bytes.push(b);
  } while (value !== 0);
  return Buffer.from(bytes);
}

function writeString(s) {
  const body = Buffer.from(s, "utf8");
  return Buffer.concat([writeVarInt(body.length), body]);
}

function writePacket(id, ...fields) {
  const body = Buffer.concat([writeVarInt(id), ...fields]);
  return Buffer.concat([writeVarInt(body.length), body]);
}

// Returns {value, next} or null if buf doesn't yet hold a complete VarInt.
function readVarInt(buf, offset) {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    if (offset + i >= buf.length) return null;
    const byte = buf[offset + i];
    if (i === 4 && (byte & 0xf0)) throw new Error('varint_too_long');
    value |= (byte & 0x7f) << (7 * i);
    if ((byte & 0x80) === 0) return { value: value >>> 0, next: offset + i + 1 };
  }
  throw new Error('varint_too_long');
}

function javaProbe(host, port) {
  return new Promise((resolve) => {
    const result = {
      tcpConnect: { verdict: "NO_RESPONSE", detail: null },
      statusPing: { verdict: "SKIPPED", detail: "tcp_connect did not succeed" },
    };
    const socket = new net.Socket();
    let buf = Buffer.alloc(0);
    let settled = false;
    let connected = false;
    let deadlineTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      try { socket.destroy(); } catch { /* already closed */ }
      resolve(result);
    };

    socket.setTimeout(TCP_CONNECT_TIMEOUT_MS);
    socket.once("timeout", () => {
      if (!connected) result.tcpConnect = { verdict: "NO_RESPONSE", detail: "connect timed out" };
      else result.statusPing = { verdict: "NO_RESPONSE", detail: "no status response before timeout" };
      finish();
    });
    socket.once("error", (err) => {
      if (!connected) result.tcpConnect = { verdict: err.code === "ECONNREFUSED" ? "REJECTED" : "TRANSPORT_ERROR", detail: err.code || String(err) };
      else result.statusPing = { verdict: "TRANSPORT_ERROR", detail: err.code || String(err) };
      finish();
    });
    // The peer closing the socket before a complete status packet arrives is
    // not a timeout and not an "error" event - without this, an incomplete
    // response (or a server that closes immediately after accepting) left
    // the promise unresolved forever instead of ever reaching the timeout.
    socket.once("close", () => {
      if (!settled && connected && result.statusPing.verdict === "SKIPPED") {
        result.statusPing = { verdict: "TRANSPORT_ERROR", detail: "connection closed before a complete status response was received" };
      }
      finish();
    });
    socket.once("connect", () => {
      connected = true;
      result.tcpConnect = { verdict: "SUCCESS", detail: null };
      socket.setTimeout(TCP_STATUS_TIMEOUT_MS);
      deadlineTimer = setTimeout(() => {
        result.statusPing = { verdict: "NO_RESPONSE", detail: "status response exceeded the total deadline" };
        finish();
      }, TCP_STATUS_TIMEOUT_MS);
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port, 0);
      // protocolVersion = -1: the conventional "unknown/any" value for a
      // status-only ping, tolerated by vanilla and the common server
      // software families this node runs - the server is expected to reply
      // to Status regardless of what this field says.
      const handshake = writePacket(0x00, writeVarInt(-1 >>> 0), writeString(host), portBuf, writeVarInt(1));
      const statusRequest = writePacket(0x00);
      socket.write(Buffer.concat([handshake, statusRequest]));
    });
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_STATUS_RESPONSE_BYTES) {
        result.statusPing = { verdict: "TRANSPORT_ERROR", detail: "response exceeded safety cap" };
        return finish();
      }
      try {
        const lenR = readVarInt(buf, 0);
        if (!lenR) return; // wait for more bytes
        const total = lenR.next + lenR.value;
        if (lenR.value === 0 || total > MAX_STATUS_RESPONSE_BYTES) throw new Error("invalid packet length");
        if (buf.length < total) return;
        const packet = buf.subarray(0, total);
        const idR = readVarInt(packet, lenR.next);
        if (!idR) throw new Error("malformed packet id");
        if (idR.value !== 0x00) throw new Error("unexpected packet id " + idR.value);
        const strR = readVarInt(packet, idR.next);
        if (!strR) throw new Error("malformed string length");
        if (strR.next + strR.value !== total) throw new Error("invalid status json length");
        const jsonBuf = packet.subarray(strR.next, total);
        const parsed = JSON.parse(jsonBuf.toString("utf8"));
        result.statusPing = {
          verdict: "SUCCESS",
          detail: {
            versionName: (parsed.version && parsed.version.name) ?? null,
            // Informational only, not a pass/fail signal: a server can
            // legitimately advertise (or, with a multi-version plugin,
            // actually accept) several protocol numbers, so a bare mismatch
            // against server.json's own recorded version string is not by
            // itself proof of staleness. No protocol<->release-name mapping
            // table is maintained by this module.
            protocolVersion: (parsed.version && parsed.version.protocol) ?? null,
            playersOnline: (parsed.players && parsed.players.online) ?? null,
            playersMax: (parsed.players && parsed.players.max) ?? null,
            description: parsed.description ?? null,
          },
        };
      } catch (err) {
        result.statusPing = { verdict: "TRANSPORT_ERROR", detail: String((err && err.message) || err) };
      }
      finish();
    });
    socket.connect(port, host);
  });
}

// ---------------------------------------------------------------------------
// Bedrock / RakNet: Unconnected Ping/Pong ONLY.
//
// This PR deliberately stops here and does not attempt Open Connection
// Request/Reply 1 & 2 (the RakNet connection-negotiation handshake). Doing
// that correctly requires exact MTU/field handling this module cannot
// validate against a real client in this environment, and a subtly wrong
// hand-rolled implementation would show up as false NO_RESPONSE verdicts -
// indistinguishable from an actually-unreachable server. Flagged as a
// follow-up; see the PR description.
// ---------------------------------------------------------------------------

const RAKNET_MAGIC = Buffer.from([
  0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe, 0xfd, 0xfd, 0xfd, 0xfd, 0x12, 0x34, 0x56, 0x78,
]);

function bedrockPingProbe(host, port) {
  return new Promise((resolve) => {
    const clientGuid = crypto.randomBytes(8);
    const socket = dgram.createSocket("udp4");
    let attempt = 0;
    let settled = false;
    let timer = null;
    // Every ping time this probe has actually sent, so an incoming Pong can
    // be checked against something this probe itself originated rather than
    // accepted on faith - see the message handler below.
    const sentPingTimes = [];

    const finish = (verdict) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { socket.close(); } catch { /* already closed */ }
      resolve(verdict);
    };

    function send() {
      const pingTime = Buffer.alloc(8);
      pingTime.writeBigInt64BE(BigInt(Date.now()));
      sentPingTimes.push(pingTime);
      const packet = Buffer.concat([Buffer.from([0x01]), pingTime, RAKNET_MAGIC, clientGuid]);
      timer = setTimeout(retryOrGiveUp, UDP_TIMEOUT_MS);
      socket.send(packet, port, host, (err) => {
        if (err) finish({ verdict: "TRANSPORT_ERROR", detail: err.code || String(err) });
      });
    }
    function retryOrGiveUp() {
      attempt += 1;
      if (attempt >= UDP_RETRIES) {
        // UDP has no required negative ack. This is NOT "closed" - see the
        // module-level comment and the interpretation matrix in the design doc.
        return finish({ verdict: "NO_RESPONSE", detail: `no Unconnected Pong after ${UDP_RETRIES} attempts` });
      }
      send();
    }

    socket.once("error", (err) => finish({ verdict: "TRANSPORT_ERROR", detail: err.code || String(err) }));
    // Any process on the loopback namespace can send this socket a UDP
    // packet - a stray broadcast, another test, or something hostile probing
    // right back. A bare "starts with 0x1c" check would call any of those a
    // SUCCESS. Every check below has to pass before this is treated as real
    // evidence that the target actually answered:
    socket.on("message", (msg, rinfo) => {
      // 1) Sender identity: only the exact host:port this probe sent to may
      // answer. Anything else is ignored outright, never counted as evidence
      // about the port actually being probed.
      if (rinfo.address !== host || rinfo.port !== port) return;
      if (msg.length < 1 || msg[0] !== 0x1c) return; // not Unconnected Pong; keep waiting
      const MIN_LEN = 1 + 8 + 8 + 16 + 2; // id + pingTime + serverGUID + magic + stringLen
      if (msg.length < MIN_LEN) return finish({ verdict: "TRANSPORT_ERROR", detail: "pong shorter than minimum expected length" });
      // 2) Echoed timestamp: a genuine RakNet Unconnected Pong echoes back
      // the exact ping time it was sent in response to. If this 8-byte field
      // doesn't match one this probe actually sent, it isn't a reply to this
      // probe's own ping (e.g. unrelated traffic that happens to start with
      // 0x1c) - ignore it and keep waiting for the real one or time out.
      const echoedPingTime = msg.slice(1, 9);
      if (!sentPingTimes.some((sent) => sent.equals(echoedPingTime))) return;
      // 3) RakNet offline-message magic: the 16-byte constant every genuine
      // RakNet offline message carries. From the right sender and echoing
      // our own timestamp but with the wrong magic is a malformed/wrong-
      // protocol reply, not evidence of a real RakNet responder.
      const magic = msg.slice(17, 33);
      if (!magic.equals(RAKNET_MAGIC)) return finish({ verdict: "TRANSPORT_ERROR", detail: "pong carried the wrong RakNet offline-message magic" });
      // 4) Declared length vs actual bytes: don't let a string-length field
      // that overruns the packet silently truncate into a shorter, wrong
      // serverIdString - treat that mismatch as a malformed reply instead.
      const strLen = msg.readUInt16BE(33);
      if (msg.length < 35 + strLen) return finish({ verdict: "TRANSPORT_ERROR", detail: "pong's declared server-id length exceeds the bytes actually received" });
      const serverIdString = msg.slice(35, 35 + strLen).toString("utf8");
      finish({ verdict: "SUCCESS", detail: { serverIdString } });
    });
    socket.bind(0, () => send());
  });
}

// ---------------------------------------------------------------------------
// Survey entry point
// ---------------------------------------------------------------------------

// Only ever probes servers/{id} on 127.0.0.1. Trashed/non-live servers and
// any caller-supplied host/port are refused - there is no parameter that
// reaches the network layer except the id, and the id only ever selects
// this node's own derived game port or known published Bedrock offset.
function bedrockTarget(root, server, base) {
  const rel = server.software === 'velocity' ? 'plugins/Geyser-Velocity/config.yml' : 'plugins/Geyser-Spigot/config.yml';
  const file = readSafe(root, rel);
  if (typeof server.startupFlags === 'string' && /(?:^|\s)-D(?:geyserUdpPort|pluginUdpPort|geyserRaknetPort)=/i.test(server.startupFlags))
    return { port: null, source: 'unknown', reason: 'Geyser startup flags may override the configured listener.' };
  if (file.status === 'ok') {
    let inBedrock = false, sections = 0, ports = [], clones = [];
    for (const line of file.text.split(/\r?\n/)) {
      if (/^bedrock\s*:\s*(?:#.*)?$/.test(line)) { sections++; inBedrock = true; continue; }
      if (inBedrock && /^\S/.test(line) && !/^#/.test(line)) inBedrock = false;
      if (!inBedrock) continue;
      if (/^  port\s*:/.test(line)) {
        const portLine = line.match(/^  port\s*:\s*(\d+)\s*(?:#.*)?$/);
        ports.push(portLine ? Number(portLine[1]) : null);
      }
      if (/^  clone-remote-port\s*:/i.test(line)) {
        const cloneLine = line.match(/^  clone-remote-port\s*:\s*(true|false)\s*(?:#.*)?$/i);
        clones.push(cloneLine ? cloneLine[1].toLowerCase() === 'true' : null);
      }
    }
    const configured = sections === 1 && ports.length === 1 ? ports[0] : null;
    const clone = clones.length > 1 || clones.includes(true) || clones.includes(null);
    if (clone) return { port: null, source: 'unknown', reason: 'clone-remote-port can override the configured listener.' };
    if (configured && [base, base + 33, base + 66].includes(configured) && configured <= 65535)
      return { port: configured, source: 'config', reason: 'Config is an observation, not proof of the running listener.' };
    return { port: null, source: 'unknown', reason: 'Configured Bedrock port is missing, ambiguous or outside this server’s published ports.' };
  }
  if (file.status === 'missing' && server.differentGeyserPort !== 1 && server.differentGeyserPort !== 2)
    return { port: base, source: 'default', reason: 'No managed Geyser config found; this is a best-effort default.' };
  return { port: null, source: 'unknown', reason: `Bedrock port evidence is ${file.status}.` };
}

async function survey({ id, getState }) {
  if (!/^(0|[1-9][0-9]{0,4})$/.test(String(id)) || voice.gamePortFor(id) > 65535) {
    return { error: "invalid_id" };
  }
  const root = path.resolve("servers", String(id));
  let serverJson;
  function missingServer() {
    let ownershipEvidence;
    try { ownershipEvidence = decide('ownershipEvidence', { id: String(id) }); }
    catch (_) { ownershipEvidence = { complete:false, error:'Ownership evidence unavailable.' }; }
    return { id, status:'server_not_created', message:'No server.json is present for this slot.', ownershipEvidence };
  }
  try {
    if (fs.lstatSync(root).isSymbolicLink() || !fs.lstatSync(root).isDirectory()) {
      return { id, error: "unsafe_server_directory" };
    }
    const metadata = readSafe(root, 'server.json');
    if (metadata.status === 'missing') return missingServer();
    if (metadata.status !== 'ok') return { id, error: 'server_metadata_' + metadata.status };
    serverJson = JSON.parse(metadata.text);
    if (!serverJson || typeof serverJson !== 'object' || Array.isArray(serverJson)) return { id, error: 'server_metadata_invalid' };
  } catch (err) {
    return err.code === "ENOENT" ? missingServer() : { id, error: "server_metadata_unreadable" };
  }

  const state = typeof getState === "function" ? getState(id) : null;
  const port = voice.gamePortFor(id);
  const gameRoot = serverJson.software === 'quilt' ? path.join(root, 'server') : root;
  const facts = configFacts(gameRoot);
  const bedrockPort = bedrockTarget(gameRoot, serverJson, port);
  let display;
  try { display = geyserDisplay(serverJson, path.join(root, 'plugins'), true); }
  catch (_) { display = { enabled:null, status:'unknown' }; }
  const bedrockReason = display.enabled === false
    ? 'The panel does not display a Bedrock address: Geyser is not listed in the server settings or detected in its supported plugin locations. Other installations may exist.'
    : display.enabled === null ? 'The panel Bedrock display evidence is unreadable or ambiguous.' : null;

  // mc.getState() returns several non-"true" strings and they are not
  // interchangeable: "starting"/"installing" mean the server is on its way
  // up but not yet confirmed online, "stopping" means it is shutting down,
  // "disconnected" means Quartz's own process lost track of a container that
  // may well still be running, and only "false" means actually stopped. Only
  // "true" is treated as "attempt a probe"; every other value gets its own
  // explanation rather than being flattened into a generic "stopped" story.
  const stateNote = (() => {
    switch (state) {
      case "false": return 'Server state is "false" (stopped) - no network probe attempted.';
      case "starting": return 'Server state is "starting" - the server is coming up but has not yet been confirmed online, so no network probe was attempted. A probe moments later could find it answering.';
      case "installing": return 'Server state is "installing" - no Minecraft process has started yet, so no network probe was attempted.';
      case "stopping": return 'Server state is "stopping" - the server is shutting down, so no network probe was attempted; it may still answer for a brief window.';
      case "disconnected": return 'Server state is "disconnected" - Quartz lost track of this server\'s container on a failed reattach. This does NOT mean the server is stopped: the container itself may still be running and reachable even though Quartz cannot currently observe it. No network probe was attempted from this state.';
      default: return `Server state is "${state ?? "unknown"}", not "true" - no network probe attempted.`;
    }
  })();

  if (state !== "true") {
    return {
      id,
      vantage: "node-local",
      state: state ?? "unknown",
      port,
      java: {
        tcpConnect: { verdict: "SKIPPED", detail: stateNote },
        statusPing: { verdict: "SKIPPED", detail: "depends on tcpConnect" },
      },
      bedrock: display.enabled === true ? { port: bedrockPort, unconnectedPing: { verdict: "SKIPPED", detail: stateNote } } : null,
      bedrockReason,
      configFacts: facts,
      recordedVersion: serverJson.version || null,
      limitations: [stateNote],
    };
  }

  const java = await javaProbe("127.0.0.1", port);
  // Jar detection is informational; a configured port is used only when it
  // is one of this server's published ports and no override is known.
  const bedrock = display.enabled !== true ? null : { port: bedrockPort, unconnectedPing: bedrockPort.port === null
    ? { verdict: 'SKIPPED', detail: bedrockPort.reason }
    : await bedrockPingProbe("127.0.0.1", bedrockPort.port) };

  return {
    id,
    vantage: "node-local",
    state,
    port,
    java,
    bedrock,
    bedrockReason,
    configFacts: facts,
    recordedVersion: serverJson.version || null,
    limitations: [
      "This probe runs on the same host as the server it tests (vantage: node-local) and reports only that something answered the expected wire protocol on this exact local port, from inside the node. It does NOT establish public/external reachability, and a SUCCESS verdict does not by itself prove the Minecraft/Geyser process itself is the responder - a reverse proxy, an unrelated listener bound to the same port, or a container port remap on this host could produce the same result.",
      "A SUCCESS status_ping or unconnectedPing result is not proof a real player can join: both stop before any login-state packet on either edition (see the module header comment).",
      "The panel Bedrock display decision gates the ping. Missing, ambiguous or overridden port evidence can also skip it; disk config may differ from the running listener.",
      "This survey does not implement the RakNet connection-negotiation handshake (Open Connection Request/Reply 1 & 2); bedrock.unconnectedPing is the deepest Bedrock-transport check.",
      "NetherNet hints do not prove transport or signaling behavior; only the uncompressed log tail is scanned, without returning config or log lines.",
      "A NO_RESPONSE verdict on any UDP stage is never proof the port is closed - UDP silence is ambiguous by protocol design.",
    ],
  };
}

module.exports = {
  survey,
  configFacts,
  readBoolProperty,
  geyserInstalled,
  scanGeyserConfigForTransportHints,
  scanLatestLogForSignalingAnnouncement,
  javaProbe,
  bedrockPingProbe,
  writeVarInt,
  writeString,
  writePacket,
  readVarInt,
  bedrockTarget,
};
