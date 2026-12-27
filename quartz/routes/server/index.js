const express = require("express");
const path = require("path");
const router = express.Router();
const files = require("../../scripts/files.js");
const f = require("../../scripts/mc.js");
const manualBridge = require("../../scripts/manualBridge.js");
const multer = require("multer");
const upload = multer({ dest: "assets/uploads/" });
const readJSON = require("../../scripts/utils.js").readJSON;
const data = readJSON("assets/data.json");
const JsDiff = require("diff");
const config = require("../../scripts/utils.js").getConfig();
const ftp = require("../../scripts/ftp.js");
const exec = require("child_process").exec;
const fs = require("fs");
const writeJSON = require("../../scripts/utils.js").writeJSON;
const utils = require("../../scripts/utils.js");

const stripeKey = config.stripeKey;
const stripe = require("../../scripts/stripeClient.js").createStripe(stripeKey);
const mode = config.mode;
const enableVirusScan = JSON.parse(config.enableVirusScan);
const portOffset = 10000;
const idOffset = parseInt(config.idOffset);
const stats = require("../../scripts/stats.js");
const backups = require("../../scripts/backups.js");
const security = require("../../scripts/security/rce.js");
const pathTraversal = require("../../scripts/security/pathtraversal.js");
const schedules = require("../../scripts/schedules.js");

const checkSubscriptions = require("../../scripts/utils.js").checkSubscriptions;

const { detectJavaVersion } = require("../../scripts/serverJavaVersion.js");
const creationDecision = require("../../scripts/serverCreationDecision.js");
const customerEvents = require("../../scripts/customerEvents.js");

// Creating a server only prepares it; it is not booted. The choices made on the
// create page are kept in server.json and mc.run() applies them as a brand-new
// install the first time the server is started (see pendingFirstRun there).
function deferFirstRun(id, body) {
  const file = `servers/${id}/server.json`;
  const server = readJSON(file);
  server.pendingFirstRun = {
    software: body.software,
    version: body.version,
    addons: body.addons,
    cmd: body.cmd,
    modpackURL: body.modpackURL,
    modpackID: body.modpackID,
    modpackVersionID: body.modpackVersionID,
  };
  writeJSON(file, server);
}

// Loader-specific runtime caches that must not survive a software/version
// switch — leaving them in place makes mc.js think the new loader is
// already installed (or resolves the wrong loader version) and the
// install step gets skipped, producing a bogus "failed to install" error.
const MODDED_SOFTWARE = ["forge", "neoforge", "quilt", "fabric"];
function clearLoaderInstallArtifacts(id) {
  const bases = [`servers/${id}`, `servers/${id}/server`];
  for (const base of bases) {
    for (const dir of ["libraries", ".fabric", "versions"]) {
      const target = `${base}/${dir}`;
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
  }
}

function writeServer(
  id,
  owner,
  state,
  name,
  software,
  version,
  productID,
  allowedAccounts,
  specialDatapacks,
  specialPlugins
) {
  let tsv = fs.readFileSync("servers.tsv", "utf8").split("\n");
  let row =
    [
      id,
      owner,
      state,
      name,
      software,
      version,
      productID,
      allowedAccounts,
      specialDatapacks,
      specialPlugins,
    ].join("\t") + "\n";
  let alreadyExists = false;
  for (let i in tsv) {
    if (tsv[i].split("\t")[0] == id) {
      alreadyExists = true;
      tsv[i] = row;
    }
  }
  if (!alreadyExists) {
    tsv.push(row);
  }
  fs.writeFileSync("servers.tsv", tsv.join("\n"));
}

const cloneAccess = require("../../scripts/staffCloneAccess.js").createCloneAccess(utils, f);
router.post("/:id/clone/claim", cloneAccess.claim);

router.use("/:id/files", require("./files.js"));
router.use("/:id/proxy", require("./proxy.js"));
router.use("/:id/terminal", require("./terminal.js"));
router.use("/:id/settings", require("./settings.js"));
router.use("/:id/scheduler", require("./scheduler.js"));
router.use("/:id/access", require("./access.js"));


// Only return this customer's port evidence. A missing observation is never
// presented as a free port: the survey cannot see every host namespace.
router.get("/:id/port-usage", async function (req, res) {
  const id = req.params.id;
  if (!/^\d+$/.test(id)) return res.status(400).json({ msg: "Invalid server." });
  if (!fs.existsSync(`servers/${id}/server.json`)) return res.status(404).json({ msg: "Server not found." });
  const account = readJSON("accounts/" + req.headers.username + ".json");
  if (!utils.hasAccess(req.headers.token, account, id)) return res.status(401).json({ msg: "Invalid credentials." });
  try {
    const names = fs.readdirSync("servers").filter(x => /^\d+$/.test(x)).sort((a, b) => Number(a) - Number(b));
    const offset = names.indexOf(id);
    if (offset < 0 || offset >= 2000) return res.status(404).json({ msg: "Server not available for inspection." });
    const result = await require("../../scripts/portSurvey.js").survey({ config, getState: f.peekState, offset, limit: 1 });
    const server = result.servers && result.servers[0];
    if (!server || server.error) return res.status(503).json({ msg: "Port information is unavailable." });
    res.json({ installed: server.installed, configured: server.configured,
      expectedLaunch: server.expectedLaunch, published: server.published,
      note: "Port use outside these known plugins and host listeners cannot be fully checked." });
  } catch (_) { res.status(503).json({ msg: "Port information is unavailable." }); }
});

// The change is saved for the next launch; it never restarts a server.
router.post("/:id/migrate-bedrock-port", async function (req, res) {
  const id = req.params.id;
  if (!/^\d+$/.test(id) || !fs.existsSync(`servers/${id}/server.json`)) return res.status(404).json({msg:"Server not found."});
  const account = readJSON("accounts/" + req.headers.username + ".json");
  if (!utils.hasAccess(req.headers.token, account, id)) return res.status(401).json({msg:"Invalid credentials."});
  try {
    const survey = require("../../scripts/portSurvey.js");
    const names = fs.readdirSync("servers").filter(x => /^\d+$/.test(x)).sort((a,b) => Number(a)-Number(b));
    const offset = names.indexOf(id);
    if (offset < 0 || offset >= 2000) return res.status(503).json({msg:"Port information is unavailable."});
    const docker = await survey.dockerEvidence(path.resolve("servers"));
    const report = await survey.survey({config, getState:f.peekState, offset, limit:1, collectDocker:async()=>docker});
    // Re-read after asynchronous inspection to avoid overwriting other changes.
    if (!utils.hasAccess(req.headers.token, readJSON("accounts/" + req.headers.username + ".json"), id)) return res.status(401).json({msg:"Invalid credentials."});
    const server = readJSON(`servers/${id}/server.json`);
    const decision = require("../../scripts/secondPortDecision.js").decide({id, server, record:report.servers?.[0], docker, serverIds:names});
    if (!decision.ok) return res.status(409).json({msg:decision.reason});
    if (!decision.alreadySelected) {
      server.differentGeyserPort = 2;
      fs.writeFileSync(`servers/${id}/server.json`, JSON.stringify(server, null, 2));
    }
    return res.json({msg:"Saved. Restart the server to apply the new Bedrock port.", port:decision.target});
  } catch (_) { return res.status(503).json({msg:"The port could not be checked. Please try again."}); }
});

router.get(`/reserve`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  if (token === account.token || mode === "solo") {
    let resObj = { atCapacity: true, id: -1 };
    //see if there is an available id
    let id = -1;  // Initialize to -1 instead of idOffset - 1
    let serversFolder = fs.readdirSync("servers");
    
    // If no servers exist, start with idOffset
    if (serversFolder.length == 0) {
      id = idOffset;
      resObj.atCapacity = false;
    } else {
      //remove any non-numerical folders
      serversFolder = serversFolder.filter((item) => {
        return !isNaN(parseInt(item));
      });
      //sort numerically
      serversFolder.sort((a, b) => {
        return parseInt(a) - parseInt(b);
      });
      
      // Only look for IDs starting from idOffset
      for (let i = idOffset; i < idOffset + parseInt(config.maxServers); i++) {
        if (!fs.existsSync("servers/" + i)) {
          id = i;
          resObj.atCapacity = false;
          break;
        }
      }
    }
    
    resObj.id = id;
    res.status(200).json(resObj);
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.get(`/claim/:id`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let id = req.params.id;
  if (!Array.isArray(account.servers)) {
    return res.status(401).json({ msg: `Invalid credentials.` });
  }
  if ((token === account.token && account != undefined) || mode === "solo") {
    if (id < idOffset + parseInt(config.maxServers)) {
      console.log(account.servers + " servers");
      let hasPayedForServer = false;
      console.log("claiming server " + id);
      if (mode === "provider") {
        stripe.customers.list(
          {
            limit: 100,
            email: account.email,
          },
          function (err, customers) {
            if (err) {
              console.log("Error listing Stripe customers for " + account.email);
              console.log(err);
              res.status(502).json({ msg: `Could not verify subscription. Please try again.` });
            } else {
              console.log(
                "hasPayedForServer1: " + email + req.headers.username
              );

              // Check if customer exists before trying to get subscriptions
              if (!customers.data || customers.data.length === 0) {
                console.log("No Stripe customer found for email: " + account.email);
                // No Stripe customer, so no paid subscriptions - only check free servers
                let freeServers = 0;
                if (account.freeServers != undefined) {
                  freeServers = parseInt(account.freeServers);
                }
                hasPayedForServer = freeServers > account.servers.length;
                console.log(
                  "hasPayedForServer (no customer): " +
                    freeServers +
                    " > " +
                    account.servers.length
                );

                if (hasPayedForServer) {
                  if (
                    !account.servers.includes(id) &&
                    !fs.existsSync("servers/" + id)
                  ) {
                    account.servers.push(id);
                    writeJSON("accounts/" + email + ".json", account);
                    //to-do: make a way to write the account tsv file
                    fs.mkdirSync("servers/" + id);
                    res.status(200).json({ msg: `Success. Server claimed.` });
                  } else {
                    res.status(400).json({ msg: `Server already claimed.` });
                  }
                } else {
                  res
                    .status(400)
                    .json({ msg: `You have not paid for this server.` });
                }
                return;
              }

              stripe.subscriptions.list(
                {
                  customer: customers.data[0].id,
                  limit: 100,
                },
                function (err, subscriptions) {
                  if (err) {
                    console.log("Error listing Stripe subscriptions for " + account.email);
                    console.log(err);
                    res.status(502).json({ msg: `Could not verify subscription. Please try again.` });
                    return;
                  }
                  console.log("hasPayedForServer2");
                  // Use the same status decision as server creation and the
                  // agent survey: an incomplete payment does not buy a slot.
                  const claimDecision = creationDecision.decide('subscriptions', {
                    subscriptions, account, full: account.servers.length,
                  });
                  const subs = claimDecision.subs;
                  let freeServers = 0;
                  if (account.freeServers != undefined) {
                    freeServers = parseInt(account.freeServers);
                  }
                  console.log("account.servers: " + JSON.stringify(account));
                  try {
                    hasPayedForServer =
                      subs + freeServers > account.servers.length;
                    console.log(
                      "hasPayedForServer3: " +
                        subs +
                        " " +
                        freeServers +
                        ">" +
                        account.servers.length
                    );
                  } catch (err) {
                    hasPayedForServer = false;
                  }

                  if (hasPayedForServer) {
                    if (
                      !account.servers.includes(id) &&
                      !fs.existsSync("servers/" + id)
                    ) {
                      account.servers.push(id);
                      writeJSON("accounts/" + email + ".json", account);
                      //to-do: make a way to write the account tsv file
                      fs.mkdirSync("servers/" + id);
                      res.status(200).json({ msg: `Success. Server claimed.` });
                    } else {
                      res.status(400).json({ msg: `Server already claimed.` });
                    }
                  } else {
                    res
                      .status(400)
                      .json({ msg: `You have not paid for this server.` });
                  }
                }
              );
            }
          }
        );
      } else {
        if (!account.servers.includes(id)) {
          account.servers.push(id);
          writeJSON("accounts/" + email + ".json", account);
          //to-do: make a way to write the account tsv file
          fs.mkdirSync("servers/" + id);
          res.status(200).json({ msg: `Success. Server claimed.` });
        } else {
          res.status(400).json({ msg: `Server already claimed.` });
        }
      }
    } else {
      res.status(400).json({ msg: `Invalid server ID.` });
    }
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.get(`/:id`, function (req, res) {
  try {
    let email = req.headers.username;
    let token = req.headers.token;
    let account = readJSON("accounts/" + email + ".json");

    if (utils.hasAccess(token, account, req.params.id)) {
      //add cors header
      res.header("Access-Control-Allow-Origin", "*");
      let id = req.params.id;
      res.status(200).json(f.checkServer(id));
    } else {
      res.status(401).json({ msg: `Invalid credentials.` });
    }
  } catch (err) {
    console.log(err);
    res.status(500).send({ error: err });
  }
});
router.post(`/:id/state/:state`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");
  console.log("attempting to start server " + req.params.id);

  console.log(token + " " + account.token + utils.hasAccess(token, account, req.params.id));
  if (utils.hasAccess(token, account, req.params.id)) {
    let state = req.params.state;
    let id = req.params.id;
    let token = req.headers.token;

    if (
      (state == "start") |
      (state == "stop") |
      (state == "restart") |
      (state == "kill")
    ) {
      customerEvents.track(req, res, account, "server." + state, { serverId: String(id) });
      switch (state) {
        case "start":
          f.resetWatchdogFailures(id);
          f.run(id, undefined, undefined, undefined, undefined, email, false);
          break;
        case "stop":
          if (f.markDeliberateStop) f.markDeliberateStop(id, "customer");
          f.stop(id);
          break;
        case "kill":
          if (f.markDeliberateStop) f.markDeliberateStop(id, "customer");
          f.kill(id);
          break;
        case "restart":
          f.resetWatchdogFailures(id);
          f.stopAsync(id, () => {
            f.run(id, undefined, undefined, undefined, undefined, email, false);
          });
          break;
        default:
      }

      res.status(202).json({ msg: `Success. Server will ${state}.` });
    } else {
      res.status(404).json({
        msg: `Invalid state. Valid states are start, stop, & restart.`,
      });
    }
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.delete(`/:id/:modtype(plugin|datapack|mod)`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");
  if (utils.hasAccess(token, account, req.params.id)) {
      customerEvents.track(req, res, account, "server.removeAddon", { serverId: String(req.params.id), type: String(req.params.modtype), name: String(req.query.pluginName || "") });
    let id = req.params.id;
    let pluginId = req.query.pluginId;
    let pluginPlatform = req.query.pluginPlatform;
    let pluginName = req.query.pluginName;
    let extension = "jar";
    let modtype = req.params.modtype;
    if (modtype == "datapack") {
      modtype = "world/datapack";
      extension = "zip";
    }

    const fs = require("fs");

    // Each of these is a discrete filename component, never a path -
    // isSafePathSegment closes off the traversal that concatenating them
    // straight into a filesystem path would otherwise allow (a pluginId of
    // "../../../etc/passwd" could otherwise reach outside this server's
    // mod folder entirely).
    if (
      !pathTraversal.isSafePathSegment(pluginPlatform) ||
      !pathTraversal.isSafePathSegment(pluginId) ||
      !pathTraversal.isSafePathSegment(pluginName)
    ) {
      return res.status(400).json({ msg: "Invalid plugin identifier." });
    }

    const fileName = `${pluginPlatform}_${pluginId}_${pluginName}.${extension}`;
    const fullPath = pathTraversal.resolveWithin(`servers/${id}/${modtype}`, fileName);
    if (fullPath === null) {
      return res.status(400).json({ msg: "Invalid plugin identifier." });
    }

    //delete platform_id_name.jar
    console.log(id + modtype + fileName);
    try {
      fs.unlinkSync(fullPath);
      res.status(200).json({ msg: `Success. Mod deleted.` });
    } catch (err) {
      res.status(404).json({ msg: `Mod not found.` });
    }
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.get(`/:id/:modtype(plugins|datapacks|mods)`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");
  if (utils.hasAccess(token, account, req.params.id)) {
    let modtype = req.params.modtype;
    let extension = "jar";
    if (modtype == "datapacks") {
      modtype = "world/datapacks";
      extension = "zip";
    }
    let mods = [];
    let unknownMods = [];
    let id = req.params.id;
    let modpack;

    let path = "servers/" + id;
    if (server.software == "quilt") {
      path += "/server";
    }
    if (fs.existsSync(`${path}/modrinth.index.json`)) {
      modpack = readJSON(`${path}/modrinth.index.json`);
    } else if (fs.existsSync(`${path}/curseforge.index.json`)) {
      modpack = readJSON(`${path}/curseforge.index.json`);
    }

    fs.readdirSync(`${path}/${modtype}`).forEach((file) => {
      if (file.startsWith("gh_")) {
        mods.push({
          platform: file.split("_")[0],
          id: file.split("_")[1] + "/" + file.split("_")[2],
          name: file.split("_")[3].replace("." + extension, ""),
          filename: file,
          date: fs.statSync(`${path}/${modtype}/${file}`).mtimeMs,
        });
      } else if (
        file.startsWith("lr_") |
        file.startsWith("cx_") |
        file.startsWith("cf_")
      ) {
        mods.push({
          platform: file.split("_")[0],
          id: file.split("_")[1],
          name: file.split("_")[2].replace("." + extension, ""),
          filename: file,
          date: fs.statSync(`${path}/${modtype}/${file}`).mtimeMs,
        });
      } else if (
        modtype == "plugins" &&
        manualBridge.classify(file) &&
        !fs.statSync(`${path}/${modtype}/${file}`).isDirectory()
      ) {
        // Stock-named Geyser/Floodgate: shown as a real plugin row so it can
        // carry the "manually installed" warning and Fix button.
        const info = manualBridge.classify(file);
        mods.push({
          platform: "manual",
          id: info.product,
          name: info.product === "geyser" ? "Geyser" : "Floodgate",
          filename: file,
          date: fs.statSync(`${path}/${modtype}/${file}`).mtimeMs,
        });
      } else if (!fs.statSync(`${path}/${modtype}/${file}`).isDirectory()) {
        unknownMods.push({
          filename: file,
          date: fs.statSync(`${path}/${modtype}/${file}`).mtimeMs,
        });
      }
    });

    //sort mods by name if there are any
    if (mods.length > 1) {
      mods.sort((a, b) => {
        return a.name.localeCompare(b.name);
      });
    }

    if (modpack != undefined) {
      if (modpack.files.length > 0) {
        for (let i in modpack.files) {
          if (modpack.files[i].path != undefined) {
            if (modpack.files[i].path.includes("\\")) {
              modpack.files[i].path = modpack.files[i].path.replace(/\\/g, "/");
            }
            if (!fs.existsSync(`${path}/` + modpack.files[i].path)) {
              modpack.files.splice(i, 1);
            }
          }
        }
      }
    }

    //add unknownMods array to the end of mods
    for (let i in unknownMods) {
      mods.push(unknownMods[i]);
    }

    res.status(200).json({ mods: mods, modpack: modpack });
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.post(`/:id/version/`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");
  if (utils.hasAccess(token, account, req.params.id)) {
      customerEvents.track(req, res, account, "server.changeVersion", { serverId: String(req.params.id), version: String(req.query.version || "") });
    let id = req.params.id;
    let version = req.query.version;

    let versionChanged = version !== server.version;
    let versionChangedSoftware = server.software;
    server.version = version;
    server.javaVersion = detectJavaVersion(version, server.software);
    writeJSON("servers/" + id + "/server.json", server);

    f.stopAsync(id, () => {
      if (versionChanged && MODDED_SOFTWARE.includes(versionChangedSoftware)) {
        clearLoaderInstallArtifacts(id);
      }
      f.run(id, undefined, undefined, undefined, undefined, email, false);
    });
    res.status(202).json({ msg: `Success. Server updated.` });
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.post(`/:id/software/`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");
  if (utils.hasAccess(token, account, req.params.id)) {
      customerEvents.track(req, res, account, "server.changeSoftware", { serverId: String(req.params.id), software: String(req.query.software || ""), version: String(req.query.version || "") });
    let id = req.params.id;
    let newSoftware = req.query.software;
    let newVersion = req.query.version;

    if (!newSoftware || !newVersion) {
      res.status(400).json({ msg: `Software and version are required.` });
      return;
    }

    let loaderChanged =
      newSoftware !== server.software || newVersion !== server.version;
    let oldSoftware = server.software;
    server.software = newSoftware;
    server.version = newVersion;
    server.javaVersion = detectJavaVersion(newVersion, newSoftware);
    writeJSON("servers/" + id + "/server.json", server);

    f.stopAsync(id, () => {
      if (
        loaderChanged &&
        (MODDED_SOFTWARE.includes(oldSoftware) ||
          MODDED_SOFTWARE.includes(newSoftware))
      ) {
        clearLoaderInstallArtifacts(id);
      }
      f.run(id, undefined, undefined, undefined, undefined, email, false);
    });
    res.status(202).json({ msg: `Success. Server software updated.` });
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.post(`/:id/add/:modtype(plugin|datapack|mod)`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");

  if (utils.hasAccess(token, account, req.params.id)) {
      customerEvents.track(req, res, account, "server.addAddon", { serverId: String(req.params.id), type: String(req.params.modtype), name: String(req.query.name || "") });
    //add cors header
    res.header("Access-Control-Allow-Origin", "*");
    let id = req.params.id;
    let extension = "jar";
    let pluginUrl = req.query.pluginUrl;
    let pluginId = security.sanitizeFilenameComponent(String(req.query.id));
    let pluginName = security.sanitizeFilenameComponent(req.query.name);

    let modtype = req.params.modtype;
    if (modtype == "datapack") {
      modtype = "world/datapack";
      extension = "zip";
    }
    console.log("downloading plugin" + pluginUrl);
    if (
      typeof pluginUrl == "string" &&
      security.isAllowedURL(pluginUrl, ["cdn.modrinth.com", "github.com", "edge.forgecdn.net"]) &&
      (pluginUrl.startsWith("https://cdn.modrinth.com/data/") |
        pluginUrl.startsWith("https://github.com/") |
        pluginUrl.startsWith("https://edge.forgecdn.net/"))
    ) {
      let platform = "lr";
      if (pluginUrl.startsWith("https://github.com/")) platform = "gh";
      if (pluginUrl.startsWith("https://edge.forgecdn.net/")) platform = "cf";

      files.download(
        `servers/${id}/${modtype}s/${platform}_${pluginId}_${pluginName}.${extension}`,
        pluginUrl
      );

      res.status(202).json({ msg: `Success. Plugin added.` });
    } else {
      res.status(400).json({ msg: `Invalid plugin URL.` });
    }
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.post(`/:id/modpack`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");
  if (utils.hasAccess(token, account, req.params.id)) {
      customerEvents.track(req, res, account, "modpack.start", { serverId: String(req.params.id) });
    if (typeof req.query.modpackURL !== "string" || !req.query.modpackURL) {
      return res.status(400).json({ msg: `Invalid modpack URL.` });
    }
    f.stopAsync(req.params.id, () => {
      f.downloadModpack(
        req.params.id,
        req.query.modpackURL,
        req.query.modpackID,
        req.query.versionID
      );
      res.status(202).json({ msg: `Success. Modpack Downloaded.` });
    });
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

// Mods whose authors turned off third-party downloads can't be fetched by the
// panel at all, so a modpack install that hits one parks the server before boot
// (see whenClearToBoot in mc.js) and waits for the user to supply the jars.
// This is the list the upload modal renders; an empty array means nothing is
// being held.
router.get(`/:id/manual-mods`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  if (utils.hasAccess(token, account, req.params.id)) {
    res.status(200).json({ mods: f.getPendingManualMods(req.params.id) });
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

// Live per-mod download progress for a modpack install - the Mods tab polls
// this to draw its "X of Y mods downloaded" bar while a pack is fetching.
// `active` is true only while a downloadModpack() call is actually in flight;
// the counts linger after an install finishes (until the next one resets
// them), so the bar keys on `active`, not on the numbers.
router.get(`/:id/modsDownloadProgress`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  if (utils.hasAccess(token, account, req.params.id)) {
    res.status(200).json({
      ...f.getDownloadProgress(req.params.id),
      active: f.isModpackDownloadActive(req.params.id),
    });
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

// Drops the uploaded jars into the server's mods folder and releases the hold,
// which lets the boot that's already waiting in run() carry on. Accepts zero
// files too — that's the user deciding to start without a mod they couldn't
// get, and refusing would leave them with no way off the hold but stopping.
router.post(`/:id/manual-mods`, upload.array("files"), function (req, res) {
  //virus scanning a batch of jars can outlast the default socket timeout
  req.setTimeout(0);
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  const uploaded = req.files || [];

  const discardTemp = () => {
    for (const file of uploaded) {
      try {
        fs.unlinkSync(file.path);
      } catch (e) {}
    }
  };

  if (!utils.hasAccess(token, account, req.params.id)) {
    discardTemp();
    return res.status(401).json({ msg: `Invalid credentials.` });
  }

  const id = req.params.id;
  const modsFolder = `servers/${id}/mods`;
  try {
    fs.mkdirSync(modsFolder, { recursive: true });
  } catch (e) {
    discardTemp();
    console.log("Could not create mods folder for server " + id + ": " + e.message);
    return res.status(500).json({ msg: "Couldn't open the server's mods folder." });
  }

  // The name comes from the user's own file picker, so it decides nothing but
  // the leaf name — anything that could climb out of mods/ is rejected rather
  // than rewritten, so a mangled name can't quietly land somewhere else.
  const named = [];
  for (const file of uploaded) {
    const name = file.originalname || "";
    if (
      name === "" ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("..") ||
      !name.toLowerCase().endsWith(".jar")
    ) {
      discardTemp();
      return res
        .status(400)
        .json({ msg: `"${name}" isn't a valid mod file name — mods must be .jar files.` });
    }
    named.push({ file, name });
  }

  const saveAll = () => {
    const saved = [];
    for (const { file, name } of named) {
      try {
        fs.copyFileSync(file.path, modsFolder + "/" + name);
        saved.push(name);
      } catch (e) {
        discardTemp();
        console.log("Manual mod upload failed for server " + id + ": " + e.message);
        return res.status(500).json({ msg: `Couldn't save ${name}.` });
      }
    }
    discardTemp();
    // Only the hold is cleared here — the server was already mid-startup
    // waiting on it, so there's no run() call to make.
    const resumed = f.resumeManualMods(id);
    console.log(
      "Server " + id + " received " + saved.length + " manual mod(s); " +
        (resumed ? "startup released." : "no hold was active.")
    );
    res.status(200).json({ saved, resumed });
  };

  if (enableVirusScan && named.length > 0) {
    const paths = named.map((n) => `"${n.file.path}"`).join(" ");
    exec(`clamdscan --multiscan --fdpass ${paths}`, {}, (err, stdout, stderr) => {
      if (stdout && stdout.indexOf("Infected files: 0") != -1) {
        return saveAll();
      }
      discardTemp();
      // Same split as the files-tab upload: exit 1 is a real detection, exit 2
      // is the scanner not being up, and telling a user their mod has a virus
      // because clamd is down is worse than telling them to try again.
      if (err && err.code !== 1) {
        console.error("clamdscan unavailable:", stderr || err);
        return res.status(503).json({ msg: "Upload blocked: virus scan couldn't run." });
      }
      return res.status(422).json({ msg: "Virus Detected." });
    });
  } else {
    saveAll();
  }
});

// Turns a manually installed Geyser/Floodgate jar into the panel-managed copy
// (cx_ name), which mc.js refreshes from assets/jars on every start.
router.post(`/:id/fixManualBridge`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  if (!utils.hasAccess(token, account, req.params.id)) {
    return res.status(401).json({ msg: `Invalid credentials.` });
  }
  const id = req.params.id;
  const filename = req.query.filename;
  if (!pathTraversal.isSafePathSegment(filename)) {
    return res.status(400).json({ msg: "Invalid filename." });
  }
  if (f.getState(id) != "false") {
    return res.status(409).json({ msg: "Stop the server before fixing this plugin." });
  }
  const server = readJSON("servers/" + id + "/server.json");
  const pluginsDir = `servers/${id}${server.software == "quilt" ? "/server" : ""}/plugins`;
  // the page strips ".disabled" from names it displays
  const file = [filename, filename + ".disabled"].find(
    (name) => manualBridge.classify(name) && fs.existsSync(`${pluginsDir}/${name}`)
  );
  if (!file) {
    return res.status(404).json({ msg: "Manually installed Geyser or Floodgate jar not found." });
  }
  try {
    const result = manualBridge.convert(pluginsDir, file, "assets/jars");
    if (result.error) return res.status(409).json({ msg: result.error });
    res.status(200).json({ msg: "Success. Now managed by the panel.", filename: result.filename });
  } catch (err) {
    console.log(err);
    res.status(500).json({ msg: "Could not replace the plugin." });
  }
});

router.post(
  `/:id/toggleDisable/:modtype(plugin|datapack|mod)`,
  function (req, res) {
    let email = req.headers.username;
    let token = req.headers.token;
    let account = readJSON("accounts/" + email + ".json");
    let server = readJSON("servers/" + req.params.id + "/server.json");
    if (utils.hasAccess(token, account, req.params.id)) {
      let id = req.params.id;

      let filename = req.query.filename;
      let modtype = req.params.modtype;
      if (modtype == "datapack") {
        modtype = "world/datapack";
      }
      let text = "disabled";

      // filename names a single file directly inside this modtype folder,
      // never a path - isSafePathSegment closes off the traversal that
      // concatenating it straight into a filesystem path would otherwise
      // allow ("../../../server.json" could otherwise rename/delete a file
      // well outside this server's mod folder).
      if (!pathTraversal.isSafePathSegment(filename)) {
        return res.status(400).json({ msg: "Invalid filename." });
      }
      const modFolder = `servers/${id}/${modtype}s`;
      const target = pathTraversal.resolveWithin(modFolder, filename);
      const disabledTarget = pathTraversal.resolveWithin(modFolder, filename + ".disabled");
      if (target === null || disabledTarget === null) {
        return res.status(400).json({ msg: "Invalid filename." });
      }

      if (!fs.existsSync(disabledTarget)) {
        fs.copyFileSync(target, disabledTarget);
        fs.unlinkSync(target);
      } else {
        text = "enabled";
        fs.copyFileSync(disabledTarget, target);
        fs.unlinkSync(disabledTarget);
      }
      res.status(202).json({ msg: `Success. Plugin ${text}.` });
    } else {
      res.status(401).json({ msg: `Invalid credentials.` });
    }
  }
);

router.post(`/new/:id`, function (req, res) {
  try {
    let email = req.headers.username;
    let token = req.headers.token;
    let id = req.params.id;
    if (mode === "solo") email = "noemail";
    //if (mode === "provider") checkSubscriptions();
    let account = readJSON("accounts/" + email + ".json");
    console.log(
      "creating server for " +
        email +
        "owns id? " +
        JSON.stringify(account.servers).includes(id)
    );
    console.log("../accounts/" + email + ".json");
    console.log("account", account);
    const authDecision = creationDecision.decide('auth', { token, account, mode });
    if (authDecision.outcome === 'continue') {
      customerEvents.track(req, res, account, "server.create", {
        serverId: String(id),
        software: String((req.body && req.body.software) || ""),
        version: String((req.body && req.body.version) || ""),
      });
      const slotDecision = creationDecision.decide('slot', { id, exists: fs.existsSync("servers/" + id + "/server.json") });
      if (slotDecision.outcome === 'continue') {
        console.log(id);
        console.log(account.servers);
        const ownershipDecision = creationDecision.decide('ownership', { account, id });
        if (ownershipDecision.outcome === 'continue') {
          console.log("debug: " + email + req.headers.username);
          if (account.servers == undefined) account.servers = [];
          let fullServers = creationDecision.decide('fullCount', { account, exists: fs.existsSync }).full;
          //add cors header
          res.header("Access-Control-Allow-Origin", "*");

          const datajson = readJSON("assets/data.json");
          let serverFolders = fs.readdirSync("servers");
          let numServers = creationDecision.decide('nodeCount', { folders: serverFolders, exists: fs.existsSync }).count;
          datajson.numServers = numServers;
          writeJSON("assets/data.json", datajson);
          let em = req.headers.username;

          let cid = "";
          console.log("debug: " + email + req.headers.username + em);
          const capacityDecision = creationDecision.decide('capacity', { mode, account, max: config.maxServers, count: datajson.numServers });
          if (capacityDecision.outcome === 'free') {
            console.log("debug");
            if (creationDecision.decide('inputs', { branch: 'free', username: em, body: req.body }).writeServer) {
              let server = {};
              server.name = req.body.name;
              server.software = req.body.software;
              server.version = req.body.version;
              server.specialDatapacks = req.body.addons;
              server.allowedAccounts = "";
              server.accountId = account.accountId;
              server.id = id;
              server.specialPlugins = [];
              // New servers reserve the second additional port for Geyser.
              server.differentGeyserPort = 2;
              if (!fs.existsSync("servers/" + id)) {
                fs.mkdirSync("servers/" + id);
              }
              writeJSON("servers/" + id + "/server.json", server);
              console.log("debuglog2 " + id + server.id);
              writeJSON("accounts/" + email + ".json", account);

              // Create automatic backup task every 6 hours
              try {
                schedules.createTask(
                  parseInt(id),
                  "Auto Backup (Every 6 Hours)",
                  "backup",
                  "0 */6 * * *" // CRON: every 6 hours at minute 0
                );
                console.log("Created automatic backup task for server " + id);
              } catch (err) {
                console.error("Error creating automatic backup task:", err);
              }
            }
                          // refresh keys before the ftp rebuild — the new
                          // server needs a key for its ftp user
                          security.refreshKeys();
                          try {
                            ftp.startFtpServer();
                          } catch (e) {
                            console.log("error restarting ftp container " + e);
                          }
            deferFirstRun(id, req.body);
            res
              .status(202)
              .json({ success: true, msg: `Success. Server created.` });
          } else if (capacityDecision.outcome === 'blocked') {
            console.log(
              "max servers reached, " +
                config.maxServers +
                " " +
                datajson.numServers
            );
            res
              .status(capacityDecision.status)
              .json(capacityDecision.body);
          } else {
            console.log("debug: " + email + req.headers.username + em);
            stripe.customers.list(
              {
                limit: 100,
                email: account.email,
              },
              function (err, customers) {
                const customersDecision = creationDecision.decide('customers', { error: err, customers });
                if (customersDecision.status === 502) {
                  console.log("Error listing Stripe customers for " + account.email);
                  console.log(err);
                  res.status(customersDecision.status).json(customersDecision.body);
                } else {
                  //console.log("debug: " + account.email);

                  if (customersDecision.outcome === 'continue') {
                    cid = customersDecision.customerId;

                    //check the customer's subscriptions and return it
                    stripe.subscriptions.list(
                      {
                        customer: cid,
                        limit: 100,
                      },
                      function (err, subscriptions) {
                        const subscriptionsDecision = creationDecision.decide('subscriptions', {
                          error: err, subscriptions, account, full: fullServers,
                          beforePlan: () => console.log("plan object"), logPlan: plan => console.log(plan)
                        });
                        if (subscriptionsDecision.status === 502) {
                          console.log("Error listing Stripe subscriptions for " + account.email);
                          console.log(err);
                          res.status(subscriptionsDecision.status).json(subscriptionsDecision.body);
                          return;
                        }
                        let { subs, planId, free: freeServers } = subscriptionsDecision;
                        let canCreateServer = subscriptionsDecision.outcome === 'continue';
                        console.log(
                          "canCreateServer: " +
                            subs +
                            " " +
                            freeServers +
                            ">" +
                            fullServers
                        );
                        if (canCreateServer) {
                          try {
                            //read subscriptions.json
                            let subscriptionsJson = readJSON(
                              "logs/subscriptions.json"
                            );
                            //append basic info so it isn't marked as expired
                            subscriptionsJson.push({
                              serverId: id,
                              owner: email,
                              email: account.email,
                              storage: 0,
                              subscriptions: [
                                {
                                  status: "active",
                                  ended_at: null,
                                  current_period_end: Math.floor(Date.now() / 1000) + 86400,
                                  start_date: Math.floor(Date.now() / 1000),
                                }
                              ]
                            });
                            //write subscriptions.json  
                            writeJSON(
                              "logs/subscriptions.json",
                              subscriptionsJson
                            );
                          } catch (e) {
                            console.log("error writing subscriptions.json: " + e);
                          }
                          if (creationDecision.decide('inputs', { branch: 'stripe', username: em, body: req.body }).writeServer) {
                            console.log(
                              "debug: " + email + req.headers.username + em
                            );
                            let server = {};
                            server.name = req.body.name;
                            server.software = req.body.software;
                            server.version = req.body.version;
                            server.addons = req.body.addons;
                            server.accountId = account.accountId;
                            server.id = id;
                            server.productID = planId;
                            server.specialPlugins = [];
                            server.specialDatapacks = [];
                            // New servers reserve the second additional port for Geyser.
                            server.differentGeyserPort = 2;
                            if (!fs.existsSync("servers/" + id)) {
                              fs.mkdirSync("servers/" + id);
                            }
                            writeJSON("servers/" + id + "/server.json", server);
                            writeJSON("accounts/" + email + ".json", account);
                            console.log(req.body);
                          }
                          console.log(
                            "debug: " + email + req.headers.username + em
                          );
                          // refresh keys before the ftp rebuild — the new
                          // server needs a key for its ftp user
                          security.refreshKeys();
                          try {
                            ftp.startFtpServer();
                          } catch (e) {
                            console.log("error restarting ftp container " + e);
                          }
                          deferFirstRun(id, req.body);
                          res.status(202).json({
                            success: true,
                            msg: `Success: Server created. Press Start to boot it.`,
                            subscriptions: subs,
                            isCustomer: true,
                            cmds: req.body.cmd,
                          });
                        } else {
                          res.status(subscriptionsDecision.status).json(subscriptionsDecision.body);
                        }
                      }
                    );
                  } else {
                    console.log("No customers found.");

                    res.status(customersDecision.status).json(customersDecision.body);
                  }
                }
              }
            );
          }
        } else {
          res.status(ownershipDecision.status).json(ownershipDecision.body);
        }
      } else {
        res.status(slotDecision.status).json(slotDecision.body);
      }
    } else {
      res.status(authDecision.status).json(authDecision.body);
    }
  } catch (err) {
    console.log(err);
    res.status(500).send({ error: err });
  }
});


router.delete(`/:id`, function (req, res) {
  try {
    console.log("deleting1 " + req.params.id);
    let email = req.headers.username;
    let token = req.headers.token;
    let account = readJSON("accounts/" + email + ".json");
    let server = readJSON("servers/" + req.params.id + "/server.json");

    if (utils.hasAccess(token, account, req.params.id)) {
      customerEvents.track(req, res, account, "server.delete", { serverId: String(req.params.id) });
      if (!fs.existsSync("assets/deletions-log.txt")) {
        fs.writeFileSync(
          "assets/deletions-log.txt",
          "[" +
            new Date().toLocaleString() +
            "] " +
            email +
            " made a delete request for server " +
            req.params.id +
            "\n"
        );
      } else {
        fs.appendFileSync(
          "assets/deletions-log.txt",
          "[" +
            new Date().toLocaleString() +
            "] " +
            email +
            " made a delete request for server " +
            req.params.id +
            "\n"
        );
      }

      if (
        files.hash(req.body.password, account.salt).split(":")[1] ==
          account.password ||
        mode === "solo" ||
        account.type != "email"
      ) {
        console.log("deleting2 " + req.params.id);
        if (f.getState(req.params.id) == "true") {
          console.log("deleting2.5 server is still on, killing it...");
          f.killAsync(req.params.id, () => {
            console.log("deleting2.6 server killed");
            deleteServer();
          });
        } else {
          deleteServer();
        }

        function deleteServer() {
          console.log("deleting3 " + req.params.id);
          writeJSON(`accounts/${email}.json`, account);
          console.log("deleting4 " + req.params.id);
          files.removeDirectoryRecursiveAsync(
            `servers/${req.params.id}`,
            () => {
              console.log("deleting5 " + req.params.id);
              res.status(200).json({ msg: `Deleted server` });
              console.log("checking if server still exists...");
              setTimeout(() => {
                //sometimes, it'll delete the files inside a folder but not the folder itself.

                console.log("making sure server is deleted...");
                files.removeDirectoryRecursive(`servers/${req.params.id}`);
              }, 5000);
            }
          );
        }
      } else {
        res.status(401).json({ msg: `Invalid credentials.` });
      }
    } else {
      res.status(401).json({ msg: `Invalid credentials.` });
    }
  } catch (err) {
    console.log(err);
    res.status(500).send({ error: err });
  }
});

router.get("/:id/world", function (req, res) {
  console.log(req.headers);
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");
  if (utils.hasAccess(token, account, req.params.id)) {
    //zip /servers/id/world and send it to the client
    let id = req.params.id;
    let path = "servers/" + id;
    if (server.software == "quilt") {
      path += "/server";
    }

    let cwd = path + "/world";
    //some modpacks make a world folder with a capital W, this checks for that
    if (fs.existsSync(path + "/World")) {
      const { execSync } = require("child_process");
      let sizeOfLowercase = parseInt(execSync(`du -s ${path}/world | cut -f1`));
      let sizeOfUppercase = parseInt(execSync(`du -s ${path}/World | cut -f1`));

      if (sizeOfUppercase > sizeOfLowercase) {
        cwd = path + "/World";
      }
    }

    if (server.software == "paper") {
      //temporarily copy nether and the end to the world folder as vanilla format
      if (fs.existsSync(path + "/world_nether")) {
        if (!fs.existsSync(path + "/world/DIM-1")) {
          fs.mkdirSync(path + "/world/DIM-1");
        }
        exec(`cp -r ${path}/world_nether/* ${path}/world/DIM-1`, (err) => {
          if (err) {
            console.log(err);
          }
        });
      }
      if (fs.existsSync(path + "/world_the_end")) {
        if (!fs.existsSync(path + "/world/DIM1")) {
          fs.mkdirSync(path + "/world/DIM1");
        }
        exec(`cp -r ${path}/world_the_end/* ${path}/world/DIM1`, (err) => {
          if (err) {
            console.log(err);
          }
        });
      }
    }

    try {
      exec(`zip -r -q -X ../world.zip .`, { cwd: cwd }, (err) => {
        res.setHeader("Content-Type", "application/zip");

        res.setHeader("Content-Disposition", `attachment; filename=world.zip`);

        res.status(200).download(`${path}/world.zip`, "world.zip", () => {
          //delete the zip file
          fs.unlinkSync(`${path}/world.zip`);
          if (server.software == "paper") {
            //delete the nether and the end folders
            files.removeDirectoryRecursiveSync(path + "/world/DIM-1");
            files.removeDirectoryRecursiveSync(path + "/world/DIM1");
          }
        });
      });
    } catch {
      console.log("error downloading or zipping world");
    }
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.post("/:id/world", upload.single("file"), function (req, res) {
  console.log("upload world 0");
  //this disables timeouts if virus scanning takes too long
  req.setTimeout(0);
  let id = req.params.id;
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");
  if (utils.hasAccess(token, account, req.params.id)) {
      customerEvents.track(req, res, account, "world.upload", { serverId: String(req.params.id) });
    let lock = false;
    let lock2 = false;
    console.log("before stopping");
    f.killAsync(req.params.id, () => {
      console.log("after stopping");
      setTimeout(() => {
        if (!lock2) {
          lock2 = true;
          if (!req.file) {
            files.removeDirectoryRecursiveAsync(`servers/${id}/world`, () => {
              console.log("no file");
              let worldgenMods = [];
              if (req.query.worldgenMods != undefined) {
                if (req.query.worldgenMods.indexOf(",") > -1) {
                  worldgenMods = req.query.worldgenMods.split(",");
                } else if (req.query.worldgenMods != "") {
                  worldgenMods.push(req.query.worldgenMods);
                }
              }
              const serverJson = readJSON(`servers/${id}/server.json`);
              serverJson.addons = worldgenMods;
              writeJSON(`servers/${id}/server.json`, serverJson);
              try {
                fs.mkdirSync(`servers/${id}/world`);
              } catch (err) {
                console.log(err);
              }
              fs.mkdirSync(`servers/${id}/world/datapacks`);
              files.removeDirectoryRecursive(`servers/${id}/world_nether`);
              files.removeDirectoryRecursive(`servers/${id}/world_the_end`);

              if (req.query.seed == undefined) {
                req.query.seed = "";
              }
              //read server.properties, find the line with the seed, replace it with 'seed={req.query.seed}'
              var text = fs
                .readFileSync(`servers/${id}/server.properties`)
                .toString();
              var textByLine = text.split("\n");
              var index = textByLine.findIndex((line) =>
                line.startsWith("level-seed")
              );
              textByLine[index] = `level-seed=${req.query.seed}`;
              var index2 = textByLine.findIndex((line) =>
                line.startsWith("level-type")
              );
              textByLine[
                index2
              ] = `level-type=minecraft:${req.query.worldType}`;
              var newText = textByLine.join("\n");

              fs.writeFile(
                `servers/${id}/server.properties`,
                newText,
                (err) => {
                  if (err) {
                    console.log(err);
                  }

                  f.run(
                    id,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    email,
                    false
                  );
                  res.status(200).json({ msg: `Done` });
                }
              );
            });
          } else {
            console.log("yes file");
            var text = fs
              .readFileSync(`servers/${id}/server.properties`)
              .toString();
            var textByLine = text.split("\n");
            var index = textByLine.findIndex((line) =>
              line.startsWith("level-seed")
            );
            textByLine[index] = `level-seed=`;
            var newText = textByLine.join("\n");
            fs.writeFileSync(`servers/${id}/server.properties`, newText);
            files.removeDirectoryRecursiveAsync(`servers/${id}/world`, () => {
              console.log("debug log");
              try {
                fs.mkdirSync(`servers/${id}/world`);
              } catch (err) {
                console.log(err);
              }
              fs.mkdirSync(`servers/${id}/world/datapacks`);
              files.removeDirectoryRecursive(`servers/${id}/world_nether`);
              files.removeDirectoryRecursive(`servers/${id}/world_the_end`);
              //unzip the file and put it in /servers/id/world

              const exec = require("child_process").exec;

              if (enableVirusScan) {
                console.log(req.file.path);
                exec(
                  `clamdscan --multiscan --fdpass ${req.file.path}`,
                  {},
                  (err, stdout, stderr) => {
                    if (stdout.indexOf("Infected files: 0") != -1) {
                      res.send("Upload Complete. No Viruses Detected.");
                      unzipFile();
                    } else {
                      res.send("Virus Detected.");
                      fs.rmSync(req.file.path);
                    }
                  }
                );
              } else {
                res.send("Upload Complete.");

                unzipFile();
              }
              function unzipFile() {
                //wait 5s
                setTimeout(() => {
                  exec(
                    `unzip -o ${req.file.path} -d servers/` + id + `/world`,
                    (err, stdout, stderr) => {
                      fs.rmSync(req.file.path);
                      if (err) {
                        console.log(err);
                      } else if (!lock) {
                        console.log("unzipped world");
                        //this makes sure that the unzipped folder is valid
                        if (!fs.existsSync(`servers/${id}/world/level.dat`)) {
                          //checks which folder is the biggest. this should eb the proper world folder
                          (async () => {
                            try {
                              let worldFolders = fs.readdirSync(`servers/${id}/world`);
                              console.log("worldFolders: " + worldFolders);
                              let biggestFolder = "";
                              let biggestSize = 0;

                              // Calculate sizes in parallel
                              const sizes = await Promise.all(
                                worldFolders.map(folder =>
                                  files.folderSizeRecursiveAsync(`servers/${id}/world/${folder}`)
                                )
                              );

                              sizes.forEach((size, idx) => {
                                if (size > biggestSize) {
                                  biggestSize = size;
                                  biggestFolder = worldFolders[idx];
                                }
                              });

                              exec(
                                `mv servers/${id}/world/${biggestFolder}/* servers/${id}/world/`,
                                (err) => {
                                  if (err) {
                                    console.log(err);
                                    doneUnzipping();
                                  }
                                }
                              );
                            } catch (err) {
                              console.error("Error finding biggest folder:", err);
                              doneUnzipping();
                            }
                          })();
                        } else {
                          doneUnzipping();
                        }
                      }
                    }
                  );
                }, 5000);
              }

              function doneUnzipping() {
                //if paper, move the nether and end
                if (server.software == "paper") {
                  fs.mkdirSync(`servers/${id}/world_nether`);
                  fs.mkdirSync(`servers/${id}/world_the_end`);
                  exec(
                    `mv servers/${id}/world/DIM-1/ servers/${id}/world_nether/DIM-1/`,
                    (err) => {
                      if (err) {
                        console.log(err);
                      }
                    }
                  );
                  exec(
                    `mv servers/${id}/world/DIM1/ servers/${id}/world_the_end/DIM1/`,
                    (err) => {
                      if (err) {
                        console.log(err);
                      }
                    }
                  );
                }
                //start server back up
                f.run(
                  id,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  email,
                  false
                );
                1;
                lock = true;
              }
            });
          }
        }
      }, 1000);
    });
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});







router.get("/:id/storageInfo", async function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  const server = readJSON(`servers/${req.params.id}/server.json`);
  if (
    utils.hasAccess(token, account, req.params.id) &&
    fs.existsSync(`servers/${req.params.id}/`)
  ) {
    try {
      // Run all size calculations in parallel instead of sequentially
      const [used, plugins, mods, worlds] = await Promise.all([
        files.folderSizeRecursiveAsync(`servers/${req.params.id}/`),
        files.folderSizeRecursiveAsync(`servers/${req.params.id}/plugins`),
        files.folderSizeRecursiveAsync(`servers/${req.params.id}/mods`),
        files.folderSizeRecursiveAsync(`servers/${req.params.id}/world`),
      ]);

      let limit = -1;
      let serverStorageLimit = 16;
      if (config.plus == server.productID) {
        serverStorageLimit = 24;
      } else if (config.premium == server.productID) {
        serverStorageLimit = 32;
      } else if (config.max == server.productID) {
        serverStorageLimit = 48;
      }
      limit = serverStorageLimit * 1024 * 1024 * 1024;

      res.status(200).json({
        used: used,
        limit: limit,
        plugins: plugins,
        mods: mods,
        worlds: worlds,
      });
    } catch (err) {
      console.error("Error calculating storage:", err);
      res.status(500).json({ error: "Failed to calculate storage info" });
    }
  } else {
    res.status(401).json({ msg: "Invalid credentials." });
  }
});

router.get("/:id/liveStats", function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  if (
    utils.hasAccess(token, account, req.params.id) &&
    fs.existsSync(`servers/${req.params.id}/`)
  ) {
    const object = stats.getLiveStats(req.params.id);
    if (object) {
      res.status(200).json(object);
    } else {
      res.status(200).json({});
    }
  } else {
    res.status(401).json({ msg: "Invalid credentials." });
  }
});

router.get("/:id/getFtpToken", function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  if (
    utils.hasAccess(token, account, req.params.id) &&
    fs.existsSync(`servers/${req.params.id}/`)
  ) {
      customerEvents.track(req, res, account, "sftp.credentials", { serverId: String(req.params.id) });
    if (account.accountId.includes("acc_"))
      account.accountId = account.accountId.replace("acc_", "");
    let ftpToken = ftp.getTempToken(
      account.accountId.slice(-6) + "." + req.params.id
    );
    if (ftpToken == undefined) {
      return res.status(503).json({
        msg: "FTP credentials are not ready yet. Please try again in a moment.",
      });
    }
    res.status(200).json({ token: ftpToken });
  } else {
    res.status(401).json({ msg: "Invalid credentials." });
  }
});

router.post("/:id/claimSubdomain", async function (req, res) {
  let subdomain = req.query.subdomain;
  let baseUrl = req.query.baseUrl;
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON(`servers/${req.params.id}/server.json`);
  if (
    utils.hasAccess(token, account, req.params.id) &&
    fs.existsSync(`servers/${req.params.id}`)
  ) {
      customerEvents.track(req, res, account, "address.claim", { serverId: String(req.params.id), subdomain: String(req.query.subdomain || "") });
    if (server.subdomain !== undefined) {
      return res.status(400).json({ msg: "Server already has a subdomain." });
    }
    // Both values get embedded in a Cloudflare DNS record (name + target),
    // so they're restricted to a valid DNS label rather than trusted as-is -
    // this is also what keeps the curl calls below injection-safe regardless
    // of how the request body/headers get built.
    if (!security.isSafeDnsLabel(subdomain) || !security.isSafeDnsLabel(baseUrl)) {
      return res.status(400).json({ msg: "Invalid subdomain." });
    }
    //address without subdomain
    let address;
    if (config.address.split(".").length == 2) {
      address = config.address;
    } else if (config.address.split(".").length > 2) {
      address = config.address.split(".")[config.address.split(".").length - 2] + "." + config.address.split(".")[config.address.split(".").length - 1];
    }

    const cfHeaders = {
      "X-Auth-Email": config.cloudflareEmail,
      "X-Auth-Key": config.cloudflareKey,
    };
    const recordUrl = `https://api.cloudflare.com/client/v4/zones/${config.cloudflareZone}/dns_records`;
    const makeRecord = (proto) => ({
      name: `_minecraft._${proto}.${subdomain}`,
      type: "SRV",
      data: {
        port: portOffset + parseInt(req.params.id),
        priority: portOffset + parseInt(req.params.id),
        target: `${baseUrl}.${address}`,
        weight: 5,
      },
    });

    let firstRecordId, secondRecordId;
    try {
      const res1 = await security.curlPostJSON(recordUrl, cfHeaders, makeRecord("tcp"));
      if (!res1 || res1.success !== true || !res1.result?.id) {
        return res.status(res1?.errors?.[0]?.code === 81058 ? 400 : 500).json({ msg: res1?.errors?.[0]?.code === 81058 ? "Subdomain already taken." : "Error claiming subdomain." });
      }
      firstRecordId = res1.result.id;
      const res2 = await security.curlPostJSON(recordUrl, cfHeaders, makeRecord("udp"));
      if (!res2 || res2.success !== true || !res2.result?.id) throw new Error("Second DNS record could not be created.");
      secondRecordId = res2.result.id;
      server.subdomain = subdomain;
      fs.writeFileSync(`servers/${req.params.id}/server.json`, JSON.stringify(server, null, 2));
      return res.status(200).json({ msg: "Done" });
    } catch (err) {
      let cleanupFailed = false;
      for (const recordId of [secondRecordId, firstRecordId]) {
        if (!recordId) continue;
        if (!/^[a-f0-9]+$/i.test(recordId)) { cleanupFailed = true; continue; }
        try {
          const undo = await security.curlDeleteJSON(`${recordUrl}/${recordId}`, cfHeaders);
          if (!undo || undo.success !== true) cleanupFailed = true;
        } catch (_) { cleanupFailed = true; }
      }
      return res.status(500).json({ msg: cleanupFailed
        ? "Subdomain claim failed and cleanup failed. Contact support before retrying."
        : "Error claiming subdomain. Please try again." });
    }
  } else {
    res.status(401).json({ msg: "Invalid credentials." });
  }
});

router.post("/:id/deleteSubdomain", async function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let subdomain = req.query.subdomain;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON(`servers/${req.params.id}/server.json`);
  if (
    utils.hasAccess(token, account, req.params.id) &&
    fs.existsSync(`servers/${req.params.id}`) &&
    subdomain == server.subdomain
  ) {
      customerEvents.track(req, res, account, "address.release", { serverId: String(req.params.id), subdomain: String(req.query.subdomain || "") });
    if (server.subdomain === undefined) {
      return res.status(400).json({ msg: "Server doesn't have a subdomain." });
    }
    if (!security.isSafeDnsLabel(subdomain)) {
      return res.status(400).json({ msg: "Invalid subdomain." });
    }

    const params = new URLSearchParams({ name: `_minecraft._tcp.${subdomain}.${config.address}` });
    const url = `https://api.cloudflare.com/client/v4/zones/${config.cloudflareZone}/dns_records?${params.toString()}`;

    try {
      const res2 = await security.curlDeleteJSON(url, {
        "X-Auth-Email": config.cloudflareEmail,
        "X-Auth-Key": config.cloudflareKey,
      });
      if (!res2 || res2.success !== true) {
        res.status(500).json({ msg: "Error deleting subdomain. (2)" });
      } else {
        server.subdomain = undefined;
        writeJSON(`servers/${req.params.id}/server.json`, server);
        res.status(200).json({ msg: "Done" });
      }
    } catch (err) {
      console.log(err);
      res.status(500).json({ msg: "Error deleting subdomain. (1)" });
    }
  } else {
    res.status(401).json({ msg: "Invalid credentials." });
  }
});

router.post("/:id/allowAccount", function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON(`servers/${req.params.id}/server.json`);
  if (utils.hasAccess(token, account, req.params.id)) {
      customerEvents.track(req, res, account, "permissions.allowAccount", { serverId: String(req.params.id), grantedTo: String(req.query.accountId || "") });
    let array = [];
    if (server.allowedAccounts != undefined) {
      array = server.allowedAccounts.split(",");
    }

    if (!array.includes(req.query.accountId) && array.length < 5) {
      array.push(req.query.accountId);
      server.allowedAccounts = array.join(",");
      writeJSON(`servers/${req.params.id}/server.json`, server);
      let accountsFolder = fs.readdirSync("accounts");
      console.log(req.query.accountId);
      accountsFolder.forEach((item) => {
        let account = readJSON(`accounts/${item}`);
        if (account.accountId == req.query.accountId) {
          account.servers.push(req.params.id);
          writeJSON(`accounts/${item}`, account);
          res.status(200).json({ msg: "Done" });
        }
      });
    }
  } else {
    res.status(401).json({ msg: "Invalid credentials." });
  }
});

router.get("/:id/backups", function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON(`servers/${req.params.id}/server.json`);
  if (utils.hasAccess(token, account, req.params.id)) {
    if (!fs.existsSync(`backups/${req.params.id}/`)) fs.mkdirSync(`backups/${req.params.id}/`);
      try {

        backups.getBackupSlots(req.params.id).then((data)=>{

          res.status(200).json(data);
        })
      } catch (e) {
        console.log(e);
        res.status(500).json({ msg: "Error getting backups." });
      }
    } else {
      res.status(401).json({ msg: "Invalid credentials." });
    }

});

router.post("/:id/backup", async function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  if (utils.hasAccess(token, account, req.params.id)) {
      customerEvents.track(req, res, account, "backup.create", { serverId: String(req.params.id) });
    try {
      const serverId = req.params.id;
      await backups.backupSingleServer(serverId);
      res.status(202).json({ msg: "Backup started." });
    } catch (e) {
      console.log(e);
      if (/already in progress/i.test(e.message)) {
        res.status(409).json({ msg: e.message });
      } else {
        res.status(500).json({ msg: "Error starting backup." });
      }
    }
  } else {
    res.status(401).json({ msg: "Invalid credentials." });
  }
});

router.get("/:id/backup/progress", function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  if (utils.hasAccess(token, account, req.params.id)) {
    try {
      const progress = backups.getBackupProgress(req.params.id);
      res.status(200).json(progress || { status: "idle" });
    } catch (e) {
      console.log(e);
      res.status(500).json({ msg: "Error getting backup progress." });
    }
  } else {
    res.status(401).json({ msg: "Invalid credentials." });
  }
});

router.get("/:id/backup/:timestamp", function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON(`servers/${req.params.id}/server.json`);

  if (fs.existsSync(`backups/${req.params.id}/${req.params.timestamp}.zip`)) {
    console.log(req.query.key);
    console.log(security.getFileAccessKey(req.params.id));
    if (req.query.key == security.getFileAccessKey(req.params.id)) {
      try {
        res.setHeader("Content-Type", "application/zip");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename=${req.params.timestamp}.zip`
        );
        res
          .status(200)
          .download(
            `backups/${req.params.id}/${req.params.timestamp}.zip`,
            `${req.params.timestamp}.zip`
          );
      } catch (e) {
        console.log(e);
        res.status(500).json({ msg: "Error getting backups." });
      }
    } else {
      res.status(401).json({ msg: "Invalid credentials." });
    }
  } else {
    res.status(500).json({ msg: "Error getting backups." });
  }
});

// Restore backup endpoint
router.post("/:id/backup/:timestamp/restore", async function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");

  // Check authentication
  if (!utils.hasAccess(token, account, req.params.id)) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }

  customerEvents.track(req, res, account, "backup.restore", { serverId: String(req.params.id), backup: String(req.params.timestamp) });

  const backupPath = `backups/${req.params.id}/${req.params.timestamp}.zip`;
  const serverPath = `servers/${req.params.id}`;
  const worldPath = `${serverPath}/world`;

  try {
    // Check if backup exists
    if (!fs.existsSync(backupPath)) {
      return res.status(404).json({ success: false, message: "Backup not found" });
    }

    // Create temp directory for extraction
    const tempExtractPath = `${serverPath}/temp_restore_${Date.now()}`;
    if (!fs.existsSync(tempExtractPath)) {
      fs.mkdirSync(tempExtractPath, { recursive: true });
    }

    // Extract backup using unzip command
    const { spawn } = require("child_process");

    const unzip = spawn("unzip", ["-q", backupPath, "-d", tempExtractPath]);

    await new Promise((resolve, reject) => {
      unzip.on("close", (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`Unzip failed with code ${code}`));
        }
      });
      unzip.on("error", reject);
    });

    // Find the world folder in the extracted backup
    // The zip contains servers/{id}/world, so we need to search for the world folder
    let extractedWorldPath = null;

    function findWorldFolder(dir) {
      const items = fs.readdirSync(dir);
      for (const item of items) {
        const itemPath = path.join(dir, item);
        const stat = fs.statSync(itemPath);

        if (item === "world" && stat.isDirectory()) {
          return itemPath;
        }

        if (stat.isDirectory()) {
          const found = findWorldFolder(itemPath);
          if (found) return found;
        }
      }
      return null;
    }

    extractedWorldPath = findWorldFolder(tempExtractPath);

    if (!extractedWorldPath) {
      // Clean up temp directory
      fs.rmSync(tempExtractPath, { recursive: true });
      return res.status(400).json({ success: false, message: "Invalid backup file structure - world folder not found" });
    }

    // Backup current world by renaming it
    if (fs.existsSync(worldPath)) {
      let oldWorldPath = `${serverPath}/world_old`;
      let counter = 2;

      while (fs.existsSync(oldWorldPath)) {
        oldWorldPath = `${serverPath}/world_old_${counter}`;
        counter++;
      }

      fs.renameSync(worldPath, oldWorldPath);
      console.log(`Backed up current world to ${oldWorldPath}`);
    }

    // Move extracted world to the server path
    fs.renameSync(extractedWorldPath, worldPath);
    console.log(`Restored world from backup at ${req.params.timestamp}`);

    // Clean up temp directory
    fs.rmSync(tempExtractPath, { recursive: true });

    // Restart the server
    try {
      const serverScript = require("../../scripts/mc.js");

      // Stop the server and restart it
      serverScript.stopAsync(req.params.id, () => {
        serverScript.run(req.params.id, undefined, undefined, undefined, undefined, email, false);
      });

      res.status(200).json({
        success: true,
        message: "Backup restored successfully. Server is restarting."
      });
    } catch (restartError) {
      console.error("Error restarting server during restore:", restartError);
      res.status(200).json({
        success: true,
        message: "Backup restored successfully. Please restart the server manually."
      });
    }
  } catch (error) {
    console.error("Error restoring backup:", error);
    res.status(500).json({ success: false, message: "Error restoring backup: " + error.message });
  }
});

router.get("/:id/players", function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  if (utils.hasAccess(token, account, req.params.id)) {
    let playersOnline = f.getPlayerList(req.params.id);
    if (playersOnline) {
      let usercache = readJSON("servers/" + req.params.id + "/usercache.json");
      let allPlayers = [];
      if (usercache) {
        for (let i = 0; i < usercache.length; i++) {
          let player = usercache[i];
          if (player.name && player.uuid) {
            allPlayers.push({
              name: player.name,
              uuid: player.uuid,

            });
          }
        }
      }
      res.status(200).json({ playersOnline, allPlayers });
    }
  } else {
    res.status(401).json({ msg: "Invalid credentials." });
  }
});



module.exports = router;
