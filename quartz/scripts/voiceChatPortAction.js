const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const voiceChat = require("./voiceChat.js");
const servicePorts = require("./servicePorts.js");

// "server.setVoiceChatPort" for /agent/actions - approval-only through Vega.
//
// Fixes a server whose Simple Voice Chat config points at a port Docker
// doesn't publish, without opening a general file-write path: the only file
// it can touch is the voicechat-server.properties the server's software
// loads; it updates `port` and a matching voice_host port. The target is
// the one mc.js publishes for this server (game port + 33 normally, or + 66 with Geyser). The caller can't
// supply a path or a port. expectedCurrentPort binds the approval to the value
// that was inspected, so a proposal can't be replayed over a config that has
// changed since. The original file is archived under voice-config-changes/
// before the edit, and the server is left stopped.

const MAX_ID = 1000000;

function createVoicePortAction(mc) {
  function plan({ serverId, expectedCurrentPort }) {
    const no = (reason) => ({ ok: false, reason });
    if (!/^\d+$/.test(String(serverId)) || Number(serverId) >= MAX_ID) return no(`"${serverId}" is not a numeric server id.`);
    if (voiceChat.intendedVoicePort(serverId) > 65535) return no("This server id's derived voice port is outside the UDP port range.");
    const base = `servers/${serverId}`;
    const configPath = `${base}/server.json`;
    if (!fs.existsSync(configPath)) return no(`No server ${serverId} exists on this node.`);
    if (fs.lstatSync(base).isSymbolicLink() || fs.lstatSync(configPath).isSymbolicLink()) return no("Linked server paths require manual review.");

    const state = mc.getState(serverId);
    if (state !== "false") return no(`Server ${serverId} is "${state}". Stop it (server.stop) before changing its voice chat config.`);

    let server;
    try {
      server = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch (e) {
      return no(`Server ${serverId}'s server.json could not be read.`);
    }
    const software = String(server.software || "").toLowerCase();
    const root = voiceChat.serverRoot(serverId, software);
    const location = voiceChat.locationFor(software);
    const geyser = servicePorts.hasGeyser(root, software);
    if (server.adminServer && !geyser) return no("Admin servers keep their own port layout; change this one by hand.");
    let gamePort;
    try { gamePort = servicePorts.actualGamePort(root, software, serverId, !!server.adminServer); }
    catch (error) { return no(error.message); }
    const jars = voiceChat.findVoiceChatJars(root, location);
    if (jars.length === 0) {
      return no(`No Simple Voice Chat ${location.kind} jar is in ${location.jarDir}/ for this ${software || "unknown"} server, so there is nothing to configure.`);
    }

    const resolved = voiceChat.resolveConfigPath(root, location.configRel);
    if (!resolved.ok) {
      return no(
        resolved.missing
          ? `${location.configRel} has not been generated yet. Start the server once so the ${location.kind} writes it; the panel then sets the port itself.`
          : `Refusing to edit ${location.configRel}: ${resolved.reason}`
      );
    }

    const text = fs.readFileSync(resolved.fullPath, "utf8");
    const ports = voiceChat.readPorts(text);
    const current = ports.length ? ports[ports.length - 1] : "none";
    const expected = String(expectedCurrentPort).trim();
    if (expected !== current) {
      return no(`The voice chat port is now ${current}, not ${expected} as inspected. Read ${location.configRel} again and create a new proposal.`);
    }

    const port = gamePort + (geyser ? 66 : 33);
    if (port > 65535) return no("This server id's derived voice port is outside the UDP port range.");
    if (!voiceChat.setPortInText(text, port).changed) return no(`Server ${serverId}'s voice chat is already on port ${port}.`);

    return {
      ok: true,
      currentState: "stopped",
      reversible: true,
      path: path.posix.join(root, location.configRel),
      location: location.kind,
      jars,
      from: current,
      to: String(port),
      gamePort,
      effect: `Sets port=${port} in ${path.posix.join(root, location.configRel)} (currently ${current}) - the UDP port published for server ${serverId}'s voice chat (game port ${gamePort} + ${port - gamePort}). Keeps other settings and updates voice_host only when it refers to the previous listener port. The original file is archived first, and the server stays stopped.`,
    };
  }

  return {
    title: "Point a stopped server's voice chat at its published port",
    description:
      "Approval required through Vega. Sets `port` in the Simple Voice Chat config the server's software loads - config/voicechat/voicechat-server.properties for Fabric/Quilt/Forge/NeoForge (mod), plugins/voicechat/voicechat-server.properties otherwise (plugin) - to the UDP port this node publishes for it: game port + 33 normally, or + 66 with Geyser. No path or port can be supplied. Requires the server to be stopped (use server.stop first) and the config to already exist; refuses symlinked paths. expectedCurrentPort is the port value read from the config when the proposal was made (\"none\" if the key is missing); execution refuses if it no longer matches. Archives the original file under voice-config-changes/ and leaves the server stopped - start it afterwards with start_server or server.verifyBoot. Does not inspect Docker or test connectivity.",
    params: {
      serverId: "Numeric server id.",
      expectedCurrentPort: "The port value currently in the server's voicechat-server.properties, as read with read_server_text_file (\"none\" if there is no port line).",
    },
    preflight: plan,
    execute(args) {
      // Rechecked immediately before writing, including for direct callers.
      const checked = plan(args);
      if (!checked.ok) throw new Error(checked.reason);
      const original = fs.readFileSync(checked.path);
      const updated = voiceChat.setPortInText(original.toString("utf8"), checked.to);

      const archive = `voice-config-changes/${args.serverId}-${randomUUID()}`;
      fs.mkdirSync(archive, { recursive: true });
      fs.writeFileSync(`${archive}/${voiceChat.CONFIG_NAME}`, original, { flag: "wx" });
      fs.writeFileSync(
        `${archive}/change.json`,
        JSON.stringify({ serverId: String(args.serverId), path: checked.path, from: checked.from, to: checked.to, at: new Date().toISOString() }, null, 2),
        { flag: "wx" }
      );

      // In place, so the file keeps the owner the container needs; put the
      // original bytes back if the write fails partway.
      try {
        fs.writeFileSync(checked.path, updated.text, "utf8");
      } catch (error) {
        fs.writeFileSync(checked.path, original);
        throw error;
      }

      return {
        done: true,
        started: false,
        path: checked.path,
        from: checked.from,
        to: checked.to,
        archive,
        detail: `Voice chat port set to ${checked.to} (was ${checked.from}). Original kept in ${archive}. The server is still stopped.`,
      };
    },
  };
}

module.exports = { createVoicePortAction };
