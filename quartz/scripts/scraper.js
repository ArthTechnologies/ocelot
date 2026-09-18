const jQuery = require("jquery");
const {JSDOM} = require("jsdom");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const $ = jQuery(new JSDOM().window);
const {exec} = require("child_process");
const files = require("./files.js");

const { selectNeoForgeVersions } = require("./neoforgeVersions.js");

let skipOldVersions = false;

let index = {};
let scraperLog = [];

const JAR_DIR = "assets/jars";
// Downloads are staged here and renamed into place, so a server starting mid-download
// copies either the old jar or the new one, never a half-written file. It lives under
// assets/jars/ (same filesystem, so the rename is atomic) but in a subfolder, since the
// jar listings only look at the top level.
const JAR_TMP_DIR = path.join(JAR_DIR, "downloads");
const JAR_META_PATH = "assets/jars-meta.json";

// What we last downloaded into each jar filename: { url, sha256, size, etag, lastModified, updatedAt }.
// Kept in its own file (not assets/scraper.json, which is rebuilt from scratch every run, and not
// beside the jars, where directory listings would pick it up) so a restart doesn't forget it.
let jarMeta = {};
try {
    jarMeta = JSON.parse(fs.readFileSync(JAR_META_PATH, "utf8"));
} catch (e) {
    jarMeta = {};
}

function saveJarMeta() {
    const tmp = `${JAR_META_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(jarMeta, null, 2));
    fs.renameSync(tmp, JAR_META_PATH);
}

function hashFile(filePath) {
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

// Removes a jar and everything we track about it.
function removeJar(filename) {
    delete index[filename];
    if (jarMeta[filename]) {
        delete jarMeta[filename];
        saveJarMeta();
    }
    const jarPath = path.join(JAR_DIR, filename);
    if (fs.existsSync(jarPath)) fs.unlinkSync(jarPath);
}

// Downloads a jar into assets/jars and keeps it on the newest build.
//
// Most sources put the build in the URL (Paper's includes the file hash, Fabric's the loader and
// installer versions, Forge/NeoForge/Velocity/Modrinth the version), so a different URL than last
// time means a newer jar and an identical one means we already hold it - no request needed.
//
// `mutable` is for sources whose URL never changes while the file behind it does (Quilt's
// "latest installer", Floodgate's "latest"): those are re-requested every run, with ETag /
// Last-Modified so an unchanged file costs a 304, and the bytes are hashed so an unchanged file
// that doesn't send validators isn't rewritten.
//
// `sha256`, when the source publishes one, is checked before anything replaces the current jar.
// Every failure path leaves the existing jar untouched.
async function downloadAndLogJar(filename, url, { mutable = false, sha256 = null } = {}) {
    const record = (fields) => scraperLog.push({
        filename: filename,
        url: url,
        timestamp: new Date().toISOString(),
        ...fields
    });

    try {
        const jarPath = path.join(JAR_DIR, filename);
        const known = jarMeta[filename];
        const onDisk = fs.existsSync(jarPath) && fs.statSync(jarPath).size > 0;
        const sameSource = onDisk && known && known.url === url;

        if (sameSource && !mutable) {
            index[filename] = url;
            record({ success: true, note: "Up to date" });
            return true;
        }

        const headers = {};
        if (sameSource && known.etag) headers["If-None-Match"] = known.etag;
        if (sameSource && known.lastModified) headers["If-Modified-Since"] = known.lastModified;

        const response = await fetch(url, { headers });
        if (response.status === 304) {
            index[filename] = url;
            record({ success: true, note: "Up to date (not modified)" });
            return true;
        }
        if (!response.ok) {
            record({ success: false, error: `HTTP ${response.status}` });
            return false;
        }

        const buffer = Buffer.from(await response.arrayBuffer());
        const digest = crypto.createHash("sha256").update(buffer).digest("hex");

        if (sha256 && digest !== String(sha256).toLowerCase()) {
            record({ success: false, error: `Checksum mismatch (expected ${sha256}, got ${digest}) - kept existing jar` });
            return false;
        }

        const meta = {
            url: url,
            sha256: digest,
            size: buffer.length,
            etag: response.headers.get("etag"),
            lastModified: response.headers.get("last-modified"),
            updatedAt: new Date().toISOString()
        };

        // Jars from before this tracking existed have no recorded hash; take it from the file.
        const currentDigest = known ? known.sha256 : (onDisk ? hashFile(jarPath) : null);
        if (onDisk && currentDigest === digest) {
            // Same bytes as the jar we already have - only the bookkeeping changes.
            jarMeta[filename] = { ...meta, updatedAt: known ? known.updatedAt : meta.updatedAt };
            saveJarMeta();
            index[filename] = url;
            record({ success: true, note: "Up to date (identical content)" });
            return true;
        }

        fs.mkdirSync(JAR_TMP_DIR, { recursive: true });
        const tmpPath = path.join(JAR_TMP_DIR, `${filename}.part`);
        fs.writeFileSync(tmpPath, buffer);
        fs.renameSync(tmpPath, jarPath);

        jarMeta[filename] = meta;
        saveJarMeta();
        index[filename] = url;
        record({
            success: true,
            fileSize: buffer.length,
            note: onDisk ? "Replaced with newer build" : "Downloaded"
        });
        return true;
    } catch (err) {
        scraperLog.push({
            filename: filename,
            url: url,
            success: false,
            timestamp: new Date().toISOString(),
            error: err.message
        });
        return false;
    }
}

// Helper function to log jar URLs (for tracking without downloading)
function logJar(filename, url, success = true) {
    scraperLog.push({
        filename: filename,
        url: url,
        success: success,
        timestamp: new Date().toISOString()
    });
}

//paper
async function downloadPaperJars() {
    // v3 API: versions are grouped by family, e.g. { "26.1": ["26.1.2", "26.1.1"], "1.21": [...] }
    const response = await fetch("https://fill.papermc.io/v3/projects/paper");
    const paperProject = await response.json();
    const allVersions = Object.values(paperProject.versions).flat();

    for (const version of allVersions) {
        try {
            // Skip pre-release and release candidate versions
            if (version.includes("-pre") || version.includes("-rc")) {
                continue;
            }

            if (!skipOldVersions || isRecentMinecraftVersion(version)) {
                // Use /builds/latest instead of fetching all builds and taking the last one
                const buildRes = await fetch(`https://fill.papermc.io/v3/projects/paper/versions/${version}/builds/latest`);
                if (!buildRes.ok) continue;
                const build = await buildRes.json();

                // v3 channel enum: ALPHA, BETA, STABLE, RECOMMENDED
                let channel;
                if (build.channel === "STABLE" || build.channel === "RECOMMENDED") {
                    channel = "release";
                } else if (build.channel === "BETA") {
                    channel = "beta";
                } else {
                    channel = "alpha";
                }

                // v3 download key is "server:default" (not "server") — grab the first entry regardless of key name
                const serverDownload = build.downloads && Object.values(build.downloads)[0];
                if (!serverDownload) continue;

                // The filename carries no build number, so downloadAndLogJar tells builds apart by
                // the URL (which embeds the file hash) and verifies the download against the
                // sha256 the API publishes.
                const filename = `paper-${version}-${channel}.jar`;
                const ok = await downloadAndLogJar(filename, serverDownload.url, {
                    sha256: serverDownload.checksums && serverDownload.checksums.sha256
                });

                // Once a version is promoted, drop the jars of its lower channels.
                // Only after the promoted jar is in place, so a failed download never leaves the version with none.
                if (ok) {
                    const lowerChannels = channel === "release" ? ["beta", "alpha"] : channel === "beta" ? ["alpha"] : [];
                    for (const stale of lowerChannels) {
                        removeJar(`paper-${version}-${stale}.jar`);
                    }
                }
            }
        } catch (e) {
            //console.log(e);
        }
    }
}


//velocity
async function downloadVelocityJars() {
    //use papermc api
    const response = await fetch("https://api.papermc.io/v2/projects/velocity");
    const velocityVersions = await response.json();
    for (let i in velocityVersions.versions) {
        let version = velocityVersions.versions[i];
        const response = await fetch(`https://api.papermc.io/v2/projects/velocity/versions/${version}/builds`);
        const builds = await response.json();
        const build = builds.builds[builds.builds.length - 1].build;
        let channel = "release";
        if (version.includes("SNAPSHOT")) {
            channel = "beta";
        }

        const link = `https://api.papermc.io/v2/projects/velocity/versions/${version}/builds/${build}/downloads/velocity-${version}-${build}.jar`;
        version = version.split("-")[0];
        const filename = `velocity-${version}-${channel}.jar`;

        if (!skipOldVersions || getMajorVersion(version, 1) >= 21) {
            await downloadAndLogJar(filename, link);
    }

        //
    

    }
}

async function downloadForgeJars() {
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000); // 15 second timeout

        const response = await fetch("https://files.minecraftforge.net/maven/net/minecraftforge/forge/index.html", {
            signal: controller.signal
        });
        clearTimeout(timeout);

    // Wait for the response text to resolve
    const minecraftVersionsHtml = $(await response.text());

    // section.sidebar-nav li.li-version-list > ul > li
    let minecraftVersions = minecraftVersionsHtml.find("section.sidebar-nav li.li-version-list > ul > li > a").toArray();
    let latest = minecraftVersionsHtml.find("section.sidebar-nav li.li-version-list > ul > li.elem-active").toArray()[0];
    minecraftVersions.push(latest);
    //console.log(minecraftVersions)
    for (let i in minecraftVersions) {
        let url = "https://files.minecraftforge.net/maven/net/minecraftforge/forge/index_"+minecraftVersions[i].textContent.trim()+".html";
        //console.log(url)
        const response2 = await fetch(url);
        let forgeVersionsHtml = $(await response2.text());

        let forgeVersionChannels = forgeVersionsHtml.find(".downloads > .download > .title").toArray();
        let forgeVersionLinks = forgeVersionsHtml.find(".downloads > .download > .links > .link-boosted > a").toArray();
        for (let j in forgeVersionLinks) {
            let channel = Array.from(forgeVersionChannels[j].childNodes)
            .filter(node => node.nodeType === 3)[1]
            .nodeValue.trim().split(" ")[1].toLowerCase();
            let link = forgeVersionLinks[j].href.split("&url=")[1];
            let components = link.split("/").pop().split("-");
            let filename = "forge-" + components[1] + "-" + channel + ".jar";
            if (!components[1].includes("1.7.10_pre4")) {
                // `i` here would be the outer loop's index into minecraftVersions
                // (up to ~80), not this version's own components - almost always
                // out of range for the 4-element components array, silently
                // caught by getMajorVersion's try/catch as 0, which failed the
                // >= 21 check for virtually every real build in partial-download
                // mode (skipOldVersions=true - i.e. every scheduled/boot run).
                if (!skipOldVersions || getMajorVersion(components[1], 1) >= 21) {
                    await downloadAndLogJar(filename, link);
            }
            }
        }


    }
    } catch (err) {
        console.error("Error downloading Forge jars (skipping):", err.message);
        scraperLog.push({
            filename: "forge-general",
            url: "https://files.minecraftforge.net/maven/net/minecraftforge/forge/index.html",
            success: false,
            timestamp: new Date().toISOString(),
            error: `${err.name}: ${err.message} (skipped, will retry next run)`
        });
    }

}

// neoforge
async function downloadNeoforgeJars() {
    try {
        const response = await fetch("https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge");
        let neoforgeVersions = await response.json();
        neoforgeVersions = neoforgeVersions.versions;

        if (!Array.isArray(neoforgeVersions)) throw new Error("Invalid NeoForge version list");
        const latestVersions = selectNeoForgeVersions(neoforgeVersions);
        if (!latestVersions.length) throw new Error("No recognized NeoForge versions");

        // These old labels lost the hotfix number; never guess what their JAR contains.
        // Preserve them outside the asset pool instead of relabeling or deleting them.
        for (const filename of fs.readdirSync("assets/jars")) {
            const match = /^neoforge-1\.(\d+)\.\d+(?:-(?:release|beta|alpha))?\.jar$/.exec(filename);
            if (!match || Number(match[1]) < 26) continue;
            const archive = "assets/mislabeled-neoforge";
            fs.mkdirSync(archive, { recursive: true });
            fs.renameSync(path.join("assets/jars", filename), path.join(archive, `${Date.now()}-${filename}`));
            delete index[filename];
        }

        for (const { version, minecraftVersion, channel } of latestVersions) {
            const url = `https://maven.neoforged.net/releases/net/neoforged/neoforge/${version}/neoforge-${version}-installer.jar`;
            const filename = `neoforge-${minecraftVersion}-${channel}.jar`;
            console.log(`NeoForge: Version=${version}, MinecraftVersion=${minecraftVersion}, Filename=${filename}`);
            if (!skipOldVersions || isRecentMinecraftVersion(minecraftVersion, 20)) {
                await downloadAndLogJar(filename, url);
            }
        }
    } catch (err) {
        scraperLog.push({
            filename: "neoforge-general",
            url: "https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge",
            success: false,
            timestamp: new Date().toISOString(),
            error: err.message
        });
    }
}

function getMajorVersion(version, i) {
    try {
        return parseInt(version.split(".")[i]);
    } catch (e) {
        return 0;
    }
}

// Minecraft switched from "1.X.Y" to year-based "26.0", "27.0", etc.
// Anything with a leading segment >= 2 is the new scheme and always counts as recent.
// Legacy "1.X.Y" versions must have minor >= minLegacyMinor.
function isRecentMinecraftVersion(version, minLegacyMinor = 21) {
    const major = getMajorVersion(version, 0);
    if (major >= 2) return true;
    if (major === 1) return getMajorVersion(version, 1) >= minLegacyMinor;
    return false;
}


async function downloadQuiltJars() {
    const url = "https://quiltmc.org/api/v1/download-latest-installer/java-universal";

    let filename = "quilt-installer.jar";

        // Same URL whichever installer is current
        await downloadAndLogJar(filename, url, { mutable: true });

}

async function downloadFabricJars() {
    const response = await fetch("https://meta.fabricmc.net/v2/versions/game");
    const fabricVersions = await response.json();

    //get latest loader version
    const response2 = await fetch("https://meta.fabricmc.net/v2/versions/loader");
    const fabricLoaderVersions = await response2.json();
    const latestLoaderVersion = fabricLoaderVersions[0].version;

    //get latest installer version
    const response3 = await fetch("https://meta.fabricmc.net/v2/versions/installer");
    const fabricInstallerVersions = await response3.json();
    const latestInstallerVersion = fabricInstallerVersions[0].version;

    for (let i in fabricVersions) {
        if (fabricVersions[i].stable) {
            const url = `https://meta.fabricmc.net/v2/versions/loader/${fabricVersions[i].version}/${latestLoaderVersion}/${latestInstallerVersion}/server/jar`;
            const filename = `fabric-${fabricVersions[i].version}-release.jar`;

            if (!skipOldVersions || getMajorVersion(fabricVersions[i].version, 0) >= 21) {
                await downloadAndLogJar(filename, url);


        }

    }
}
}

async function downloadGeyserJars() {
        const metaRes = await fetch("https://download.geysermc.org/v2/projects/geyser/versions/latest/builds/latest");
        if (!metaRes.ok) {
            scraperLog.push({ filename: "geyser-spigot.jar", url: "", success: false, timestamp: new Date().toISOString(), error: `Metadata fetch failed: HTTP ${metaRes.status}` });
            return;
        }
        const meta = await metaRes.json();
        const buildNumber = meta.build;
        const timestamp = meta.time ?? new Date().toISOString();
        const tag = Buffer.from(`${buildNumber}:${timestamp}`).toString("base64");
        const stamped = `geyser-spigot-${tag}.jar`;

        // The stamp is the build, so an existing stamped jar is already current. Old ones are only
        // removed once the new one is in place - mc.js picks up whichever stamped jar exists, and
        // a failed download must not leave servers without Geyser.
        const geyserOk = await downloadAndLogJar(stamped, "https://download.geysermc.org/v2/projects/geyser/versions/latest/builds/latest/downloads/spigot");
        if (geyserOk) {
            for (const f of fs.readdirSync(JAR_DIR)) {
                if (f !== stamped && f.startsWith("geyser-spigot-") && f.endsWith(".jar")) {
                    removeJar(f);
                }
            }
        }

        await downloadAndLogJar("floodgate-spigot.jar", "https://download.geysermc.org/v2/projects/floodgate/versions/latest/builds/latest/downloads/spigot", { mutable: true });
}

async function downloadWorldgenMods() {
    let worldgenMods = ["terralith", "incendium", "nullscape", "structory"];
    for (let z in worldgenMods) {

        


    const response = await fetch(`https://api.modrinth.com/v2/project/${worldgenMods[z]}/version?loaders=[%22datapack%22]`);
    const versions = await response.json();

    let minecraftVersions = [];

    for (let i in versions) {
        if (worldgenMods[z] != undefined) {

        let url = versions[i].files[0].url;
        let channel = versions[i].version_type;
        for (let j in versions[i].game_versions) {
            let minecraftVersion = versions[i].game_versions[j];
            let minecraftVersionAlreadyPresent = false;
            for (let k in minecraftVersions) {
                if (minecraftVersions[k].split("*")[0] == minecraftVersion && minecraftVersions[k].split("*")[2] == channel) {
                    minecraftVersionAlreadyPresent = true;
                    break;
                }
            }
            if (!minecraftVersionAlreadyPresent) {
                minecraftVersions.push(minecraftVersion+"*"+url+"*"+channel);
            }
        }  
    } 
    }

    for (let i in minecraftVersions) {
        if (worldgenMods[z] != undefined) {
        let minecraftVersion = minecraftVersions[i].split("*")[0];
        let url = minecraftVersions[i].split("*")[1];
        let channel = minecraftVersions[i].split("*")[2];
        let filename = `${worldgenMods[z]}-${minecraftVersion}-${channel}.zip`;
        if (!skipOldVersions || isRecentMinecraftVersion(minecraftVersion)) {
            await downloadAndLogJar(filename, url);
    }
    }
}
    
}
}
function downloadSnapshotJars() {
    files.GET(
      "https://launchermeta.mojang.com/mc/game/version_manifest.json",
      (vdata) => {
        try {
          const json = JSON.parse(vdata);
          if (json.latest.snapshot == json.versions[0].id) {
            files.GET(json.versions[0].url, (data) => {
              try {
                const version = JSON.parse(data);
                if (version.downloads.server != undefined) {

  index["snapshot-" + json.versions[0].id + ".jar"] = version.downloads.server.url;
  logJar("snapshot-" + json.versions[0].id + ".jar", version.downloads.server.url);

                }
              } catch (e) {
                //console.log(e);
              }
            });
          }
        } catch (e) {
          //console.log(e);
        }
      }
    );
  }

  function downloadVanillaJars() {
    files.GET(
        "https://launchermeta.mojang.com/mc/game/version_manifest.json",
        (vdata) => {
            try {
                const json = JSON.parse(vdata);
                for (let i in json.versions) {
                    let version = json.versions[i];
                    if (version.type == "release") {
                        files.GET(version.url, (data) => {
                            try {
                                const version = JSON.parse(data);
                                if (version.downloads.server != undefined) {
                                    if (!skipOldVersions || isRecentMinecraftVersion(version.id)) {
                                    index["vanilla-" + version.id + ".jar"] = version.downloads.server.url;
                                    logJar("vanilla-" + version.id + ".jar", version.downloads.server.url);
                                    }
                                }
                            } catch (e) {
                                //console.log(e);
                            }
                        });
                    }
                }
            } catch (e) {
                //console.log(e);
            }

        }   
    );
}   


// Progress tracking for the admin "Debug Scraper" modal. This isn't a
// concurrent/slotted job like the modpack checker - it's one sequential
// chain of loaders - so all we need is "which step is running right now"
// and the scraperLog itself, which already accumulates live as each jar
// downloads. It's deliberately module-level and read by reference-copy in
// getProgress(), same reasoning as modpackChecker.getProgress().
let running = false;
let currentPhase = "idle";
let currentMode = null; // "full" | "partial"
let startedAt = null;
let finishedAt = null;

// Each step gets its own try/catch, so one loader throwing (e.g. Paper's API
// being down) doesn't abort every step after it - previously the whole
// chain was wrapped in a single try/catch, so a single unhandled error early
// in the list silently skipped everything from that point on.
const SCRAPE_STEPS = [
    { name: "paper", label: "Paper", fn: downloadPaperJars },
    { name: "velocity", label: "Velocity", fn: downloadVelocityJars },
    { name: "forge", label: "Forge", fn: downloadForgeJars },
    { name: "neoforge", label: "NeoForge", fn: downloadNeoforgeJars },
    { name: "quilt", label: "Quilt", fn: downloadQuiltJars },
    { name: "fabric", label: "Fabric", fn: downloadFabricJars },
    { name: "geyser", label: "Geyser/Floodgate", fn: downloadGeyserJars },
    { name: "worldgen", label: "Worldgen datapacks", fn: downloadWorldgenMods },
];

async function runScrape(mode) {
    if (running) {
        console.log(`[scraper] Scrape already running (phase: ${currentPhase}) - ignoring ${mode} request`);
        return;
    }

    running = true;
    currentMode = mode;
    skipOldVersions = mode === "partial";
    scraperLog = [];
    startedAt = new Date().toISOString();
    finishedAt = null;

    try {
        for (const step of SCRAPE_STEPS) {
            currentPhase = step.name;
            try {
                await step.fn();
            } catch (err) {
                scraperLog.push({
                    filename: `${step.name}-general`,
                    url: "",
                    success: false,
                    timestamp: new Date().toISOString(),
                    error: `${step.label} step failed: ${err.message}`,
                });
            }
        }

        // Vanilla/snapshot are fire-and-forget callback style (files.GET),
        // not awaitable directly - the trailing wait below is what the
        // original 5-second setTimeout before done() was already doing.
        currentPhase = "vanilla";
        downloadSnapshotJars();
        downloadVanillaJars();
        currentPhase = "finishing";
        await new Promise((resolve) => setTimeout(resolve, 5000));
        done();
    } finally {
        currentPhase = "idle";
        finishedAt = new Date().toISOString();
        running = false;
    }
}

async function fullDownload() {
    await runScrape("full");
}

function done() {
    const indexJson = JSON.stringify(index);
    fs.writeFileSync("assets/scraper.json", indexJson);

    // Write scraper log to logs folder
    const scraperLogJson = JSON.stringify(scraperLog, null, 2);
    fs.writeFileSync("logs/scraper.json", scraperLogJson);
    //console.log("Done running jars scraper");
}

async function partialDownload() {
    await runScrape("partial");
}

function isRunning() {
    return running;
}

// Live state while running, and the last completed run's summary once it
// finishes (scraperLog/startedAt/finishedAt aren't reset until the *next*
// run starts) - one object covers both the "watch it work" and "what
// happened last time" cases the debug modal needs.
function getProgress() {
    return {
        running,
        phase: currentPhase,
        mode: currentMode,
        startedAt,
        finishedAt,
        steps: SCRAPE_STEPS.map((s) => ({ name: s.name, label: s.label })),
        log: scraperLog.slice(),
    };
}

partialDownload();


module.exports = {fullDownload, partialDownload, isRunning, getProgress, downloadAndLogJar};
