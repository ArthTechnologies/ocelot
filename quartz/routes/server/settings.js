const express = require("express");
const router = express.Router({ mergeParams: true }); 
const files = require("../../scripts/files.js");
const f = require("../../scripts/mc.js");
const startFailure = require("../../scripts/startFailure.js");
const path = require("path");
const utils = require("../../scripts/utils.js");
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
const enableVirusScan = JSON.parse(config.enableVirusScan);
const backups = require("../../scripts/backups.js");
const security = require("../../scripts/security/rce.js");

router.post(`/`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");
  if (utils.hasAccess(token, account, req.params.id)) {
    let id = req.params.id;

    let desc = req.body.desc;

    if (req.body.newName != undefined && req.body.newName != "") {
      server.name = req.body.newName;
    }

    if (req.body.javaVersion != undefined) {
      server.javaVersion = req.body.javaVersion;
      writeJSON("servers/" + id + "/server.json", server);
    }
    //setting description
    if (f.checkServer(id).software == "velocity" && fs.existsSync(`servers/${id}/velocity.toml`)) {
      var text = fs.readFileSync(`servers/${id}/velocity.toml`).toString();
      var textByLine = text.split("\n");
      let index = textByLine.findIndex((line) => {
        return line.includes("motd");
      });
      textByLine[index] = `motd = "${desc}"`;
      text = textByLine.join("\n");

      fs.writeFileSync(`servers/${id}/velocity.toml`, text);
    } else {
      if (f.checkServer(id).software == "paper") {
        f.proxiesToggle(
          req.params.id,
          req.body.proxiesEnabled,
          req.body.fSecret
        );
      }
      var text = fs.readFileSync(`servers/${id}/server.properties`).toString();
      var textByLine = text.split("\n");
      let index = textByLine.findIndex((line) => {
        return line.includes("motd");
      });
      textByLine[index] = `motd=${desc}`;
      text = textByLine.join("\n");
      fs.writeFileSync(`servers/${id}/server.properties`, text);
    }

    res.status(200).json({ msg: `Success: Set server info` });
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.post(`/icon`, upload.single("file"), function (req, res) { 
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  if (utils.hasAccess(token, account, req.params.id)) {
    let id = req.params.id;
    if (req.file) {
      var sizeOf = require("image-size");
      var dimensions = sizeOf(req.file.path);

      //move the file to the server folder
      if (dimensions.width == 64 || dimensions.height == 64) {
      fs.renameSync(req.file.path, `servers/${id}/server-icon.png`);
            res.status(200).json({ msg: `Success: Set server icon` });
      } else {
        fs.unlinkSync(req.file.path);
        res.status(400).json({
          msg: `Error: Icon must be 64x64 pixels. Current size: ${dimensions.width}x${dimensions.height}`,
        });
      }

    } else {
      res.status(400).json({ msg: `No file uploaded.` });
    }
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.get(`/icon`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  if (utils.hasAccess(token, account, req.params.id)) {
    let id = req.params.id;
    if (fs.existsSync(`servers/${id}/server-icon.png`)) {
      res.sendFile(path.join(__dirname, `../../servers/${id}/server-icon.png`));
    } else {
      res.sendFile(path.join(__dirname, `../../assets/template/default-server-icon.png`));
    }
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.get(`/`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");
  if (utils.hasAccess(token, account, req.params.id)) {
 
    let desc = "";
    let secret;
    let proxiesEnabled;
    let id = req.params.id;

    if (f.checkServer(id).software == "velocity") {
      var text = fs.existsSync(`servers/${id}/velocity.toml`)
        ? fs.readFileSync(`servers/${id}/velocity.toml`).toString() : "";
      var textByLine = text.split("\n");
      let index = textByLine.findIndex((line) => line.includes("motd"));
      if (index !== -1) {
        desc = (textByLine[index].split("=")[1] || "").trim();
        if (desc.startsWith('"') && desc.endsWith('"')) desc = desc.slice(1, -1);
      }
    } else {
      // A server that was created but never started has no server.properties
      // yet (the first Start writes it from the template).
      var text = fs.existsSync(`servers/${id}/server.properties`)
        ? fs.readFileSync(`servers/${id}/server.properties`).toString()
        : "";
      var textByLine = text.split("\n");
      let index = textByLine.findIndex((line) => {
        return line.includes("motd");
      });
      desc = index === -1 ? "" : textByLine[index].split("=")[1];
      try {
        if (f.checkServer(id).software == "paper") {
          secret = fs.readFileSync(
            `servers/${id}/config/paper-global.yml`,
            "utf8"
          );

          let secretLines = secret.split("\n");

          let index2 = secretLines.findIndex((line) => {
            return line.includes("secret:");
          });
          secret = secretLines[index2].split(":")[1].trim();
          //cut quotes off of secret
          secret = secret.substring(1, secret.length - 1);
        }


      let onlineMode = textByLine[
        textByLine.findIndex((line) => {
          return line.includes("online-mode");
        })
      ]
        .split("=")[1]
        .trim();

      if (onlineMode == "true") {
        proxiesEnabled = false;
      } else {
        proxiesEnabled = true;
      }
            } catch (err) {
        console.log(err);
      }
    }

   

    let automaticStartup = false;
    let allowedAccounts;
try {
      if (server.allowedAccounts == undefined) {
      server.allowedAccounts = "";
    }
    //if allowedAccounts begins with a , remove it
    if (server.allowedAccounts.startsWith(",")) {
      server.allowedAccounts = server.allowedAccounts.substring(1);
    }
    let allowedAccounts1 = server.allowedAccounts.split(",").filter((id) => id !== "");
    //scan accounts.tsv for each accountId and get the username
    allowedAccounts = [];
    let accountstsv = fs.readFileSync("accounts.tsv").toString().split("\n");
    for (let i = 0; i < accountstsv.length; i++) {
      if (accountstsv[i] === "") continue;
      let account = accountstsv[i].split("\t");
      if (allowedAccounts1.includes(account[0]) && account[1] != undefined) {
        allowedAccounts.push(account[0] + ":" + account[1].split(":")[1]);
      }
    }
} catch (err) {
  console.log(err);
  allowedAccounts = [];
}
    
    res.status(200).json({
      msg: `Success: Got server info`,

      desc: desc,
      secret: secret,
      proxiesEnabled: proxiesEnabled,
      automaticStartup: automaticStartup,
      allowedAccounts: allowedAccounts,
      javaVersion: server.javaVersion,
      startupFlags: server.startupFlags || "",
      pendingSubdomain: server.pendingSubdomain || null,
      autoUpdate: server.autoUpdate === true,
      software: server.software,
    });
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.post(`/setStartupFlags`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");

  if (utils.hasAccess(token, account, req.params.id)) {
    try {
      const { flags } = req.body;
      const startupFlags = flags || "";
      // Startup flags get embedded in a shell-invoked docker/java command
      // line when the server boots (scripts/mc.js), so anything outside a
      // plain JVM-flag charset is rejected here rather than trusted through
      // to that shell.
      if (!security.isSafeStartupFlags(startupFlags)) {
        return res.status(400).json({
          msg: "Invalid startup flags: only letters, numbers, and the punctuation used in JVM flags (- . : = , / @ _) are allowed.",
        });
      }
      // The charset check above keeps the shell safe; this one keeps Java
      // from refusing to start (ticket #617 saved "-XmX4G" and the server
      // never booted again) and caps -Xmx at the memory the plan provides.
      if (startupFlags.trim()) {
        const check = startFailure.validateStartupFlags(startupFlags, {
          maxRamGB: f.allocatedRamGB(server),
        });
        if (!check.ok) {
          return res.status(400).json({ msg: "Invalid startup flags: " + check.msg });
        }
      }
      server.startupFlags = startupFlags;
      writeJSON("servers/" + req.params.id + "/server.json", server);
      res.status(200).json({ msg: "Done" });
    } catch (err) {
      console.error("Error setting startup flags:", err);
      res.status(500).json({ msg: "Error: " + err.message });
    }
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

// Toggle automatic Paper version updates (see scripts/autoupdate.js). Handled by
// its own endpoint rather than the general POST / above, which rewrites the MOTD
// and proxy config and so can't take a partial body.
router.post(`/setAutoUpdate`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON("accounts/" + email + ".json");
  let server = readJSON("servers/" + req.params.id + "/server.json");

  if (!utils.hasAccess(token, account, req.params.id)) {
    return res.status(401).json({ msg: `Invalid credentials.` });
  }
  if ((server.software || "").toLowerCase() !== "paper") {
    return res
      .status(400)
      .json({ msg: "Automatic updates are only available for Paper servers." });
  }
  try {
    server.autoUpdate = req.body.autoUpdate === true;
    writeJSON("servers/" + req.params.id + "/server.json", server);
    res.status(200).json({ msg: "Done", autoUpdate: server.autoUpdate });
  } catch (err) {
    console.error("Error setting autoUpdate:", err);
    res.status(500).json({ msg: "Error: " + err.message });
  }
});

module.exports = router;