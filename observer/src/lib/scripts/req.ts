import accountEmail from "$lib/stores/accountEmail";
import { browser } from "$app/environment";
import { goto } from "$app/navigation";
import { env } from '$env/dynamic/public';
import { SITE_URL } from "$lib/config";
import Alert from "$lib/components/ui/Alert.svelte";
import { alert } from "./utils";

export let apiurl = "http://localhost:4000/";
export let allnodes = [];
export let arthHosting = false;
export let usingOcelot = false;
export let lrurl = "https://api.modrinth.com/v2/";
export let stripeKey = "";
export let usingCurseForge = false;
export let customerPortalLink = "";
export let mode = "solo";
export let multinode = false;


//set apiurl & usingOcelot to the enviroment variable if it exists
if (browser) {
  //event listener for redrict event
  window.addEventListener("redrict", function () {
    if (localStorage.getItem("userNode") != null && localStorage.getItem("userNode") != "null") { 
      apiurl = localStorage.getItem("userNode");
    }
  });
  if (env.PUBLIC_API_URL) {
    apiurl = env.PUBLIC_API_URL;
  }
  if (env.PUBLIC_ALL_NODES) {
    allnodes = env.PUBLIC_ALL_NODES.split(",");
  }
  if (localStorage.getItem("userNode") != null && localStorage.getItem("userNode") != "null") { 
    apiurl = localStorage.getItem("userNode");
  }
  if (env.PUBLIC_USING_OCELOT) {
    usingOcelot = false;
  }
  if (env.PUBLIC_MULTINODE) {
    multinode = env.PUBLIC_MULTINODE;
  }
  if (env.PUBLIC_LR_URL) {
    lrurl = env.PUBLIC_LR_URL;
  }
  if (env.PUBLIC_STRIPE_KEY) {
    stripeKey = env.PUBLIC_STRIPE_KEY;
  }
  if (env.PUBLIC_USING_CURSEFORGE) {
    usingCurseForge = JSON.parse(env.PUBLIC_USING_CURSEFORGE);
  }


  if (env.PUBLIC_CUSTOMER_PORTAL_LINK) {
    customerPortalLink = env.PUBLIC_CUSTOMER_PORTAL_LINK;
  }

  if (env.PUBLIC_MODE) {
    mode = env.PUBLIC_MODE;
  }

  //Migration from old email-only account system to new multi-type account system
  if (localStorage.getItem("accountEmail") != null && localStorage.getItem("accountEmail").split(":")[1] == undefined && localStorage.getItem("accountEmail") != "noemail") {
    localStorage.setItem("accountEmail", "email:" + localStorage.getItem("accountEmail"));
  }
}

let lock = false;

let GET = {};
let POST = {};
let DELETE = {};

export function refreshApiUrl() {
  if (browser) {
    apiurl = localStorage.getItem("userNode");
  }
}
export function updateReqTemplates() {
//set email from local storage to variable
if (browser) {
  accountEmail.set(localStorage.getItem("accountEmail"));
  if (localStorage.getItem("x") == undefined) {
    localStorage.setItem("x", "false");
    localStorage.setItem("loggedIn", "false");
  }
  if (localStorage.getItem("theme") == undefined) {
    localStorage.setItem("theme", "dark");
  }
  GET = {
    method: "GET",
    headers: {
      token: localStorage.getItem("token"),
      username: localStorage.getItem("accountEmail"),
    },
  };
  POST = {
    method: "POST",
    headers: {
      token: localStorage.getItem("token"),
      username: localStorage.getItem("accountEmail"),
    },
  };
  DELETE = {
    method: "DELETE",
    headers: {
      token: localStorage.getItem("token"),
      username: localStorage.getItem("accountEmail"),
    },
  };
}
}
updateReqTemplates();

export function setInfo(
  id,
  icon,
  desc,
  proxiesEnabled,
  fSecret,
  javaVersion,
  newName,

) {
  if(browser) {
  console.log(icon);
  if (icon == "") {
    icon = "/images/placeholder.png";
  }
  let baseurl = apiurl;
  if (usingOcelot)
    baseurl =
      getServerNode(id);
  const url = baseurl + "server/" + id + "/settings";
  const req = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      token: localStorage.getItem("token"),
      username: localStorage.getItem("accountEmail"),
    },
    body: JSON.stringify({
      desc: desc,
      icon: icon,
      proxiesEnabled: proxiesEnabled,
      fSecret: fSecret,
      javaVersion: javaVersion,
      newName: newName,

    }),
  };

  //if image isnt taller than it is wide, run code. keep in mind icon is just a url
  let img = new Image();
  img.src = icon;
  if (icon != "") {
    img.onload = function () {
      if (img.height <= img.width) {
        return fetch(url, req)
          .then((res) => res.text())
          .then((input: string) => {
            console.log("Response Recieved: " + input);

            if (input.indexOf("400") > -1) {

              return "error";
            } else {
              setDescText(desc);
              return "success";
            }
          })
          .catch((err) => console.error(err));
      } else {
       
        alert("Error setting server icon. Try again with a square image.", "error");
      }
    };
  } else {
    return fetch(url, req)
      .then((res) => res.text())
      .then((input: string) => {
        console.log("Response Recieved: " + input);

        if (input.indexOf("400") > -1) {
          return "error";
        } else {
          setDescText(desc);
          return "success";
        }
      })
      .catch((err) => console.error(err));
  }
  function setDescText(desc) {
    document.getElementById("rawDesc").innerHTML = desc;
    if (document.getElementById("xDesc") != null) {
      document.getElementById("xDesc").innerHTML = "Description: " + desc
      .replace(/§l/g, "<b>")
      .replace(/§o/g, "<i>")
      .replace(/§r/g, "</b></i>")
      .replace(/§./g, "");
    }
  }
}
}

export function getMods(id: number, modtype: string) {
  if(browser) {
  let baseurl = apiurl;
  if (usingOcelot)
    baseurl =
      getServerNode(id);
  const url = baseurl + "server/" + id + "/" + modtype;
  return fetch(url, GET)
    .then((res) => res.text())
    .then((input: string) => {
      console.log("Response Recieved: " + input);

      return JSON.parse(input);
    })
    .catch((err) => console.error(err));
  }
}

export function getModsDownloadProgress(id: number) {
  if (browser) {
    let baseurl = apiurl;
    if (usingOcelot)
      baseurl =
        getServerNode(id);
    const url = baseurl + "server/" + id + "/modsDownloadProgress";
    return fetch(url, GET)
      .then((res) => res.json())
      .catch((err) => console.error(err));
  }
}

export function sendVersion(
  link: string,
  id: string,
  pluginId: string,
  pluginName: string,
  modtype: string
) {
  if(browser) {
  let baseurl = apiurl;
  if (usingOcelot)
    baseurl =
      getServerNode(id);
  const url =
    baseurl +
    "server/" +
    id +
    "/add/" +
    modtype +
    "?pluginUrl=" +
    encodeURIComponent(link) +
    "&id=" +
    encodeURIComponent(pluginId) +
    "&name=" +
    encodeURIComponent(pluginName);
  console.log(url);
  return fetch(url, POST)
    .then((res) => res.text())
    .then((input: string) => {
      console.log("Response Recieved: " + input);

      if (input.indexOf("400") > -1) {
        return "error";
      } else {

        return "success";
      }
    })
    .catch((err) => console.error(err));
}
}
export function getVersions(id: string) {
  if(browser) {
  const url = lrurl + "project/" + id + "/version";
  return fetch(url, GET)
    .then((res) => res.text())
    .then((input: string) => {
      console.log("Response Recieved: " + input);

      return JSON.parse(input);
    })
    .catch((err) => console.error(err));
}
}

export function searchPlugins(
  software: string,
  version: string,
  query: string,
  offset: number,
  sortBy: string,
  categories: Array<string>
) {
  sortBy = sortBy.toLowerCase();
  if(browser) {
  if (version == "Latest") {
    version = "1.19.3";
  }
  let versionString = '["versions:' +
  version +
  '"],';
  if (version == "any" || software.toLowerCase() == "velocity") versionString = "";
  let categoriesString = "";
  if (categories.length > 0) {
    categoriesString = '["categories:'+categories.join('"],["categories:')+'"],';
    categoriesString = categoriesString.replace(/ /g, "_");
  }

  const url =
    lrurl +
    "search" +
    "?query=" +
    encodeURIComponent(query) +
    '&facets=[["categories:' +
    software + 
    '"],'+ versionString +
    categoriesString+'["server_side:optional","server_side:required"]]' +
    "&limit=15" +
    "&offset=" + offset +
    "&index=" + sortBy;
    console.log(url)
  if (!lock) {
    return fetch(url, GET)
      .then((res) => res.text())
      .then((input: string) => {
        console.log("Response Recieved: " + input);

        if ((input.indexOf("ck_block") > -1) | (input == undefined)) {
          lock = true;
        }
        return JSON.parse(input);
      })
      .catch((err) => console.error(err));
  }
}
}

export function searchMods(
  platform: string,
  software: string,
  version: string,
  query: string,
  modtype: string,
  offset: number,
  sortBy: string,
  categories: Array<string>
) {
  sortBy = sortBy.toLowerCase();
  if(browser) {
      if (version.includes("*")) {
        version = version.split("*")[0];
      }
      if (version.includes(" ")) {
        version = version.split(" ")[0];
      }

  }
  let url;

  if (platform == "mr")  {
    let categoriesString = "";
    if (categories.length > 0) {
      categoriesString = '["categories:'+categories.join('"],["categories:')+'"],';
      categoriesString = categoriesString.replace(/ /g, "_");
    }
    url =
    lrurl +
    "search" +
    "?query=" +
    encodeURIComponent(query) +
    '&facets=[["categories:' +
    software +
    '"],'+categoriesString+'["project_type:' +
    modtype +
    '"],["versions:' +
    version +
    '"],["server_side:optional","server_side:required"]]' +
    "&limit=15" +
    "&offset=" + offset +
    "&index=" + sortBy;
  } else if (platform == "cf") {
    let sf = 0;
    switch (sortBy) {
      case "relevance":
        sf = 1;
        break;
      case "downloads":
        sf = 6;
        break;
      case "updated":
        sf = 3;
        break;
    }

    let classId = 6;
    if (modtype == "modpack") {
     classId = 4471;
    }
    url =
    apiurl +
    "curseforge/search" +
    "?query=" +
    encodeURIComponent(query) +
    '&version=' +
    version +
    '&loader=' +
    software +
    '&classId=' +
    classId +
    '&index=' + offset +
    "&sortField=" + sf +
    "&categories=" + categories.join(",");
  }

  if (!lock) {
    return fetch(url, GET)
      .then((res) => res.text())
      .then((input: string) => {
        console.log("Response Recieved: " + input);

        if ((input.indexOf("ck_block") > -1) | (input == undefined)) {
          lock = true;
        }
        return JSON.parse(input);
      })
      .catch((err) => console.error(err));
  }
}


export function getSettings() {
  if(browser) {
  console.log("Request Sent");
  return fetch(apiurl + "info/", GET)
    .then((res) => res.text())
    .then((input: string) => {
      console.log("Response Recieved: " + input);
      if (browser) {
        localStorage.setItem("mode", JSON.parse(input).mode);
        mode = JSON.parse(input).mode;
        localStorage.setItem("address", JSON.parse(input).address);
        localStorage.setItem("latestVersion", JSON.parse(input).latestVersion);
        localStorage.setItem("enableVirusScan", JSON.parse(input).enableVirusScan);
        localStorage.setItem("enableCloudflareVerify", JSON.parse(input).enableCloudflareVerify);
        localStorage.setItem("cloudflareVerifySiteKey", JSON.parse(input).cloudflareVerifySiteKey);
        localStorage.setItem("enableDeepL", JSON.parse(input).enableDeepL);
        localStorage.setItem("mode", JSON.parse(input).mode);

        if (JSON.parse(input).mode === "solo") {
          localStorage.setItem("accountEmail", "noemail");
          accountEmail.set("noemail");
        }
      }

      return JSON.parse(input);
    })
    .catch((err) => console.error(err));
}
}

// Results of the automated modpack boot check. Admin-only on the backend, so a
// non-admin simply gets null and no badges are rendered.
export function getModpackChecks() {
  if (!browser) return Promise.resolve(null);

  return fetch(apiurl + "admin/modpack-checks", {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      token: localStorage.getItem("token") || "",
      username: localStorage.getItem("accountEmail") || "",
    },
  })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
}

// Public counterpart of getModpackChecks(): same pass/fail data trimmed down
// to platform/projectId/gameVersion/status/checkedAt, unauthenticated, for
// the "verified" checkmark shown to every visitor rather than just admins.
export function getPublicModpackChecks() {
  if (!browser) return Promise.resolve(null);

  return fetch(apiurl + "modpack-checks", {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
    },
  })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
}

// Starts a modpack check on demand — the same job the weekly cron runs, or
// (passing `limit`) a quick custom run capped to that many packs total across
// all Forge versions combined, e.g. runModpackCheck(5) for a smoke test.
// Fire-and-forget on the backend — call getModpackChecks() / poll it to watch
// progress. Resolves to the parsed error body on failure (e.g. already
// running) so the caller can show why nothing started, or null on a network error.
export function runModpackCheck(limit?: number) {
  if (!browser) return Promise.resolve(null);

  return fetch(apiurl + "admin/modpack-checks/run", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      token: localStorage.getItem("token") || "",
      username: localStorage.getItem("accountEmail") || "",
    },
    body: JSON.stringify(limit ? { limit } : {}),
  })
    .then(async (res) => ({ ok: res.ok, ...(await res.json().catch(() => ({}))) }))
    .catch(() => null);
}

// Live status of the jar-download scraper (assets/jars) for the admin
// "Debug Scraper" modal. `progress` doubles as "what's happening now" while
// running and "what happened last run" once it finishes.
export function getScraperStatus() {
  if (!browser) return Promise.resolve(null);

  return fetch(apiurl + "admin/scraper-status", {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      token: localStorage.getItem("token") || "",
      username: localStorage.getItem("accountEmail") || "",
    },
  })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
}

// Starts a scraper run on demand — the same functions the scheduled
// downloadPartialJars/downloadFullJars tasks call. mode "partial" (default)
// only refreshes recent Minecraft versions; "full" re-scrapes everything.
// Fire-and-forget on the backend — call getScraperStatus() / poll it to
// watch progress. Resolves to the parsed error body on failure (e.g.
// already running) so the caller can show why nothing started, or null on a
// network error.
export function runScraper(mode: "full" | "partial" = "partial") {
  if (!browser) return Promise.resolve(null);

  return fetch(apiurl + "admin/scraper/run", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      token: localStorage.getItem("token") || "",
      username: localStorage.getItem("accountEmail") || "",
    },
    body: JSON.stringify({ mode }),
  })
    .then(async (res) => ({ ok: res.ok, ...(await res.json().catch(() => ({}))) }))
    .catch(() => null);
}

// Re-checks a single pack from a completed report row instead of the whole
// batch — pass the row's platform/projectId/gameVersion/loader/name/slug.
export function runOneModpackCheck(pack: {
  platform: string;
  projectId: string | number;
  gameVersion: string;
  loader?: string;
  name?: string;
  slug?: string;
}) {
  if (!browser) return Promise.resolve(null);

  return fetch(apiurl + "admin/modpack-checks/run-one", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      token: localStorage.getItem("token") || "",
      username: localStorage.getItem("accountEmail") || "",
    },
    body: JSON.stringify(pack),
  })
    .then(async (res) => ({ ok: res.ok, ...(await res.json().catch(() => ({}))) }))
    .catch(() => null);
}

// Live view of whichever modpack check is currently in flight (either the
// single-pack recheck or a full batch run) — streams newline-delimited JSON
// roughly once a second with each active slot's console tail and per-mod
// download progress. `onEvent` is called with each parsed line; the promise
// resolves once the backend closes the stream (check finished, or nothing
// was running) or `signal` is aborted.
export function streamModpackCheck(onEvent: (data: any) => void, signal?: AbortSignal) {
  if (!browser) return Promise.resolve();

  return fetch(apiurl + "admin/modpack-checks/stream", {
    method: "GET",
    headers: {
      token: localStorage.getItem("token") || "",
      username: localStorage.getItem("accountEmail") || "",
    },
    signal,
  }).then(async (res) => {
    // A non-OK response (denied auth, a proxy that dropped the streamed
    // request, ...) or a missing body (streaming Response#body unsupported)
    // means no NDJSON line will ever arrive — tell the caller explicitly
    // rather than leaving it waiting on an event that's never coming.
    if (!res.ok || !res.body) {
      onEvent({ streamError: true, status: res.status });
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        try {
          onEvent(JSON.parse(line));
        } catch {
          // ignore malformed lines
        }
      }
    }
  }).catch(() => {
    // An intentional abort (component unmounted / caller closed the view)
    // isn't a failure worth surfacing - anything else here is a connection
    // that dropped mid-stream, which the caller can't otherwise tell apart
    // from "still waiting for the first event".
    if (signal?.aborted) return;
    onEvent({ streamError: true });
  });
}

// Raw manifest for whichever pack a reserved check slot (id) is currently
// installing - backs the "View manifest" button in the live check view.
// { available: false } if the install hasn't produced one yet (or never
// will, for a server pack with no manifest of its own); otherwise either
// { available: true, source, manifest } for valid JSON or
// { available: true, source, raw, truncated } when it wasn't parseable JSON
// or was too large to send in full.
export function getModpackCheckManifest(id: number) {
  if (!browser) return Promise.resolve(null);

  return fetch(apiurl + "admin/modpack-checks/manifest/" + id, {
    method: "GET",
    headers: {
      token: localStorage.getItem("token") || "",
      username: localStorage.getItem("accountEmail") || "",
    },
  })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
}

// Curated list of Forge-only CurseForge modpacks, keyed by numeric CF mod id.
// The version picker uses this to treat a version with no loader tag as Forge
// when the pack itself is known Forge-only (RLCraft's newest release does
// this). Public endpoint, cached for the session since the list is static.
let forgeOnlyModpackIds: number[] | null = null;
export function getForgeOnlyModpackIds() {
  if (!browser) return Promise.resolve([]);
  if (forgeOnlyModpackIds) return Promise.resolve(forgeOnlyModpackIds);

  return fetch(apiurl + "curseforge/forgeonly", {
    method: "GET",
    headers: { "Content-Type": "application/json" },
  })
    .then((res) => (res.ok ? res.json() : []))
    .then((data) => {
      forgeOnlyModpackIds = Array.isArray(data) ? data.map((pack) => pack.id) : [];
      return forgeOnlyModpackIds;
    })
    .catch(() => []);
}

// A single CurseForge mod's public info (name, author, logo, summary, ...) by
// project id — used to turn "CF mod 244849" (all a modpack manifest ever
// carries) into a real name the admin dashboard can show.
export function getCurseForgeModInfo(projectId: string | number) {
  if (!browser) return Promise.resolve(null);

  return fetch(apiurl + "curseforge/" + projectId, {
    method: "GET",
    headers: { "Content-Type": "application/json" },
  })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
}

export function getServers(em: string) {
  if(browser) {
  let url =
      apiurl + "info/servers?accountId=" + localStorage.getItem("accountId");
  
  console.log("Request Sent: Get Servers");

  return fetch(url, GET)
    .then((res) => res.text())
    .then((input: string) => {
      if (browser) {
        localStorage.setItem("amountOfServers", JSON.parse(input).length);
        localStorage.setItem("servers", input);

        //if (usingOcelot) getServerNodes();
      }

      console.log("Response Recieved: " + input);
      if (input.indexOf("Invalid credentials.") > -1) {
        return "error";
      } else {
        //return input as json
        return JSON.parse(input);
      }
    })
    .catch((err) => console.error(err));
}
}

export function signupEmail(em: string, pwd: string, cloudflareVerifyToken:string = "") {
  if(browser) {
  console.log("Request Sent");
  localStorage.setItem("accountEmail", "email:" + em.toLowerCase());
  localStorage.setItem("email", em.toLowerCase());
  return fetch(
    apiurl +
      "accounts/email/signup?" +
      new URLSearchParams({
        username: em,
        cloudflareVerifyToken: encodeURIComponent(cloudflareVerifyToken)
      }),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          password: pwd,
          confirmPassword: pwd,
        }),
      })
    

  
    .then((res) => res.text())
    .then((input: string) => {
      console.log(input);

      const data = JSON.parse(input);
      // Only persist login state once the signup actually succeeded, otherwise
      // a rejected signup leaves the app looking logged in with a -1 token.
      if (data.token == -1) {
        localStorage.removeItem("accountEmail");
        localStorage.removeItem("email");
        return data.reason;
      }

      localStorage.setItem("loggedIn", "true");
      localStorage.setItem("token", data.token);
      localStorage.setItem("accountId", data.accountId);
      localStorage.setItem("avatar", "");
      updateReqTemplates();
      // Report signup conversion back to the marketing site analytics
      fetch(`${SITE_URL}/api/analytics/signup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          referrer: localStorage.getItem("referrer") || "unknown",
          campaign: localStorage.getItem("campaign_name") || "unknown",
        }),
      }).catch(() => {});
      return true;
    })
    .catch((err) => console.error(err));
}
}

export function loginEmail(em: string, pwd: string, cloudflareVerifyToken:string = "") {
  if(browser) {
    apiurl = localStorage.getItem("userNode");
  return fetch(
    apiurl +
      "accounts/email/signin?" +
      new URLSearchParams({
        username: em,
       
        cloudflareVerifyToken: cloudflareVerifyToken
      }),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        password: pwd,
      }),
    }
  )
    .then((res) => res.text())
    .then((input: string) => {
      if (
        JSON.parse(input).token == -1 ||
        JSON.parse(input).status == "ERROR"
      ) {
        console.log(JSON.parse(input));
        return JSON.parse(input).reason;
      } else {
        if (browser) {
          console.log(JSON.parse(input));
          localStorage.setItem("token", JSON.parse(input).token);
          localStorage.setItem("accountEmail", "email:" + em.toLowerCase());
          localStorage.setItem("loggedIn", "true");
          localStorage.setItem("accountId", JSON.parse(input).accountId);
          localStorage.setItem("avatar", "");
          localStorage.setItem("email", em.toLowerCase());  
          updateReqTemplates();
        }
        return true;
      }
    })
    .catch((err) => console.error(err));
}
}

export function changeServerState(reqstate: string, id: number, em: string) {
  if(browser) {
  let baseurl = apiurl;
  if (usingOcelot)
    baseurl =
      getServerNode(id);
  const url = baseurl + "server/" + id + "/state/" + reqstate + "?username=" + em;
  const response = fetch(url, POST)
    .then((res) => res.text())
    .then((text) => console.log("Response Recieved: " + text))
    .catch((err) => console.error(err));

  return "done";
}
}

export function createServer(
  id: number,
  n: string,
  s: string,
  v: string,
  a: any[],
  c: any[],
  mURL: string,
  mID: string,
  vID: string,

) {
  if(browser) {
    let baseurl = apiurl;
  if (usingOcelot)
    baseurl =
      getServerNode(id);
      console.log("getting server node for " + id + "...", baseurl);
    const url  =
      baseurl +
      "server/new/"+id+"?" +
      "email=" +
      localStorage.getItem("accountEmail") +
      "&accountId=" +
      localStorage.getItem("accountId");
  
  //get file from id worldFile
  const req = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      token: localStorage.getItem("token"),
      username: localStorage.getItem("accountEmail"),
    },
    body: JSON.stringify({
      name: n,
      software: s,
      version: v,
      addons: a,
      cmds: c,
      modpackURL: mURL,
      modpackID: mID,
      modpackVersionID: vID,
    }),
  };

  console.log("Request Sent: " + JSON.stringify(req.body));
  //if response is 409, send an alert, otherwise do nothing
  return fetch(url, req).then((res) =>
    res
      .json()
      .then((res) => {
        console.log("Response Recieved: " + JSON.stringify(res));

        //if status code starts with 4
        if (res.success == false) {
          if (browser) {
            return res.msg;
          }
        } else {
          //set text.subscription to localstorage
          if (browser) {
            localStorage.setItem("subs", res.subscriptions);
            //if localstorage servers is null, set it to 0
            if (localStorage.getItem("amountOfServers") == null) {
              localStorage.setItem("amountOfServers", "0");
            }
            //increase localstorage servers by 1
            localStorage.setItem(
              "servers",
              (parseInt(localStorage.getItem("amountOfServers")) + 1).toString()
            );

            localStorage.setItem("serverID", id);
            localStorage.setItem("serverName", n);
            localStorage.setItem("serverSoftware", s);
            localStorage.setItem("serverVersion", v);
          }
          return true;
        }
      })
      .catch((err) => console.error(err))
  );
}
}

export function getPlayers(address: string) {
  if(browser) {
  const req = {
    method: "GET",
  };
  console.log("Request Sent");
  return fetch("https://api.mcsrvstat.us/2/" + address, req)
    .then((res) => res.text())

    .then((text: string) => {
      console.log("Response Recieved: " + text);

      //return whats after ""online":" and before ","max"

      console.log(
        text.substring(text.indexOf("online") + 8, text.indexOf("max") - 2)
      );
      return parseInt(
        text.substring(text.indexOf("online") + 8, text.indexOf("max") - 2)
      );

      // return input as a number
    });
}
}

export function getServer(id: number) {
  if (browser) {
  let baseurl = apiurl;
  if (usingOcelot)
    baseurl =
      getServerNode(id);
  const url = baseurl + "server/" + id;
  return fetch(url, GET)
    .then(async (res) => {
      const input = await res.text();
      // Check the status, not the body: a body containing "400" anywhere (a
      // port, a lastStartFailure timestamp) used to be read as an error.
      if (res.status === 400) {
        return "error";
      }
      return JSON.parse(input);
    });
  }
}

export function deleteServer(id: number, password: string) {
  if(browser) {
    console.log("deleting3...");
  let baseurl = apiurl;
  if (usingOcelot)
    baseurl =
      getServerNode(id);
  const url =
    baseurl +
    "server/" +
    id +
    "?username=" +
    localStorage.getItem("accountEmail")
  ;
    console.log("deleting3.5..." + url);
  return fetch(url,
    {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        token: localStorage.getItem("token"),
        username: localStorage.getItem("accountEmail"),
        
      },
      body: JSON.stringify({
        password: password,
      }),
    })
    .then((res) => res.text())
    .then((input: string) => {
      
      console.error(input);
      if (input.indexOf("Invalid credentials") > -1) {
        alert("Wrong password")
        return false;
      }else {
        console.log("redring1...")
        localStorage.setItem(
          "servers",
          (parseInt(localStorage.getItem("amountOfServers")) - 1).toString()
        );
        console.log("redring2...")
        goto("/");
                      //this tells the navbar to update the icon that is highligted
                      window.dispatchEvent(new Event("redrict"));
        //return input as json
        return true;
      }
    });
}
}

export function writeTerminal(id: number, cmd: string) {
  if(browser) {
  let baseurl = apiurl;
  if (usingOcelot)
    baseurl =
      getServerNode(id);
  const url = baseurl + "server/" + id + "/terminal?cmd=" + cmd;
  return fetch(url, POST)
    .then((res) => res.text())
    .then((input: string) => {
      if (input.indexOf("400") > -1) {
        return "error";
      } else {
        //return input as json
        console.log(JSON.stringify(input));
        return "success";
      }
    });
}
}

export function readTerminal(id: number) {
  if(browser) {
  let baseurl = apiurl;
  if (usingOcelot)
    baseurl =
      getServerNode(id);
  const url = baseurl + "server/" + id + "/terminal";
  return fetch(url, GET)
    .then((res) => res.text())
    .then((input: string) => {
      //return input as json
      return input;
    });
}
}

export function updateServer(id: number, version: string) {
  if(browser) {
  let baseurl = apiurl;
  if (usingOcelot)
    baseurl =
      getServerNode(id);
  const url = baseurl + "server/" + id + "/version?version=" + version;
  return fetch(url, POST)
    .then((res) => res.text())
    .then((input: string) => {
      if (input.indexOf("400") > -1) {
        return "error";
      } else {
        //return input as json
        return input;
      }
    });
}
}

function getServerNodes() {
  if(browser) {
  let serverIdArray = [];
  const servers = JSON.parse(localStorage.getItem("servers"));
  for (let i = 0; i < servers.length; i++) {
    serverIdArray.push(servers[i].id);
  }
  const url = apiurl + "serverNodes";
  return fetch(url, GET)
    .then((res) => res.text())
    .then((input: string) => {
      console.log("Response Recieved: " + input);
      localStorage.setItem("serverNodes", input);
      //return input as json
      return input;
    });
}
}

export function getServerNode(id: number) {
  if(browser) {
  let serverNodes = JSON.parse(localStorage.getItem("serverNodes"));
  for (let i in serverNodes) {
    let ids = serverNodes[i].split("__")[0].split("-");
    let url = serverNodes[i].split("__")[1];
    console.log (id + ">=" + parseInt(ids[0]) + "&&" + id + "<=" + parseInt(ids[1]))
    if (id >= parseInt(ids[0]) && id <= parseInt(ids[1])) {
      return url;
    }
  }
}
}

//check if stripe is enabled
getSettings();

// Mods whose CurseForge authors disabled third-party downloads. The panel
// can't fetch these, so a modpack install containing any holds the server
// before boot until the user supplies the jars themselves.
export function getManualMods(serverId: string) {
  if (browser) {
    let baseurl = apiurl;
    if (usingOcelot) baseurl = getServerNode(parseInt(serverId));
    const url = baseurl + "server/" + serverId + "/manual-mods";
    return fetch(url, GET)
      .then((res) => res.json())
      .then((data) => data.mods || [])
      .catch((err) => {
        console.error("Error fetching manual mods:", err);
        return [];
      });
  }
}

// Sends the jars the user collected and releases the startup hold. An empty
// list is allowed — that's the user choosing to start without a mod they
// couldn't get — so the button stays usable either way.
export function uploadManualMods(serverId: string, mods: File[]) {
  if (browser) {
    let baseurl = apiurl;
    if (usingOcelot) baseurl = getServerNode(parseInt(serverId));
    const url = baseurl + "server/" + serverId + "/manual-mods";

    const body = new FormData();
    for (const mod of mods) body.append("files", mod, mod.name);

    return fetch(url, {
      method: "POST",
      // No Content-Type here on purpose — the browser has to set the
      // multipart boundary itself or multer sees no files.
      headers: {
        token: localStorage.getItem("token"),
        username: localStorage.getItem("accountEmail"),
      },
      body,
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          alert(data.msg || "Couldn't upload those mods.", "error");
          return null;
        }
        return data;
      })
      .catch((err) => {
        console.error("Error uploading manual mods:", err);
        alert("Failed to upload mods", "error");
        return null;
      });
  }
}

// Scheduler API Functions
export function getSchedulerTasks(serverId: string) {
  if (browser) {
    let baseurl = apiurl;
    if (usingOcelot) baseurl = getServerNode(parseInt(serverId));
    const url = baseurl + "server/" + serverId + "/scheduler";
    return fetch(url, GET)
      .then((res) => res.json())
      .then((data) => {
        if (data.error) {
          console.error("Error fetching tasks:", data.error);
          return [];
        }
        return data.tasks || [];
      })
      .catch((err) => {
        console.error("Error fetching scheduler tasks:", err);
        return [];
      });
  }
}

export function createSchedulerTask(serverId: string, name: string, type: string, schedule: string, command?: string) {
  if (browser) {
    let baseurl = apiurl;
    if (usingOcelot) baseurl = getServerNode(parseInt(serverId));
    const url = baseurl + "server/" + serverId + "/scheduler/create";

    const req = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        token: localStorage.getItem("token"),
        username: localStorage.getItem("accountEmail"),
      },
      body: JSON.stringify({
        name,
        type,
        schedule,
        command: command || null,
      }),
    };

    return fetch(url, req)
      .then((res) => res.json())
      .then((data) => {
        if (data.error) {
          alert("Error creating task: " + data.error, "error");
          return null;
        }
        return data.task;
      })
      .catch((err) => {
        console.error("Error creating task:", err);
        alert("Failed to create task", "error");
        return null;
      });
  }
}

export function updateSchedulerTask(serverId: string, taskId: string, updates: any) {
  if (browser) {
    let baseurl = apiurl;
    if (usingOcelot) baseurl = getServerNode(parseInt(serverId));
    const url = baseurl + "server/" + serverId + "/scheduler/update/" + taskId;

    const req = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        token: localStorage.getItem("token"),
        username: localStorage.getItem("accountEmail"),
      },
      body: JSON.stringify(updates),
    };

    return fetch(url, req)
      .then((res) => res.json())
      .then((data) => {
        if (data.error) {
          alert("Error updating task: " + data.error, "error");
          return null;
        }
        return data.task;
      })
      .catch((err) => {
        console.error("Error updating task:", err);
        alert("Failed to update task", "error");
        return null;
      });
  }
}

export function deleteSchedulerTask(serverId: string, taskId: string) {
  if (browser) {
    let baseurl = apiurl;
    if (usingOcelot) baseurl = getServerNode(parseInt(serverId));
    const url = baseurl + "server/" + serverId + "/scheduler/delete/" + taskId;

    const req = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        token: localStorage.getItem("token"),
        username: localStorage.getItem("accountEmail"),
      },
    };

    return fetch(url, req)
      .then((res) => res.json())
      .then((data) => {
        if (data.error) {
          alert("Error deleting task: " + data.error, "error");
          return false;
        }
        return true;
      })
      .catch((err) => {
        console.error("Error deleting task:", err);
        alert("Failed to delete task", "error");
        return false;
      });
  }
}

export function toggleSchedulerTask(serverId: string, taskId: string) {
  if (browser) {
    let baseurl = apiurl;
    if (usingOcelot) baseurl = getServerNode(parseInt(serverId));
    const url = baseurl + "server/" + serverId + "/scheduler/toggle/" + taskId;

    const req = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        token: localStorage.getItem("token"),
        username: localStorage.getItem("accountEmail"),
      },
    };

    return fetch(url, req)
      .then((res) => res.json())
      .then((data) => {
        if (data.error) {
          alert("Error toggling task: " + data.error, "error");
          return null;
        }
        return data.task;
      })
      .catch((err) => {
        console.error("Error toggling task:", err);
        alert("Failed to toggle task", "error");
        return null;
      });
  }
}

export function changeSoftware(id: number, software: string, version: string) {
  if(browser) {
  let baseurl = apiurl;
  if (usingOcelot)
    baseurl = getServerNode(id);
  const url = baseurl + "server/" + id + "/software?software=" + software + "&version=" + version;
  return fetch(url, POST)
    .then((res) => res.text())
    .then((input: string) => {
      if (input.indexOf("400") > -1 || input.indexOf("401") > -1) {
        return "error";
      } else {
        return input;
      }
    });
}
}

export function getAdminDashboard() {
  if(browser) {
    let url = apiurl + "admin/dashboard";
    return fetch(url, {
      headers: {
        "Content-Type": "application/json",
        token: localStorage.getItem("token"),
        username: localStorage.getItem("accountEmail"),
      }
    })
    .then((res) => {
      if (res.status === 403) {
        return { error: "You do not have admin access. Contact the server administrator." };
      }
      if (!res.ok) {
        return { error: `Server error: ${res.status} ${res.statusText}` };
      }
      return res.json();
    })
    .then((data) => {
      if (data?.error) {
        console.error("Admin dashboard error:", data.error);
        return data;
      }
      return data;
    })
    .catch((err) => {
      console.error("Error fetching admin dashboard:", err);
      return { error: `Network error: ${err instanceof Error ? err.message : String(err)}` };
    });
  }
}

// ---------------------------------------------------------------------------
// Player access control (whitelist / blacklist)
// ---------------------------------------------------------------------------

function accessUrl(serverId: string, path = "") {
  let baseurl = apiurl;
  if (usingOcelot) baseurl = getServerNode(parseInt(serverId));
  return baseurl + "server/" + serverId + "/access" + path;
}

function accessHeaders() {
  return {
    "Content-Type": "application/json",
    token: localStorage.getItem("token"),
    username: localStorage.getItem("accountEmail"),
  };
}

// Shared tail for every mutation below: they all answer { msg } and all want
// the same "show the server's own explanation, don't invent one" behaviour.
async function accessRequest(url: string, method: string, body?: any) {
  try {
    const res = await fetch(url, {
      method,
      headers: accessHeaders(),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(data.msg || "That didn't work. Try again in a moment.", "error");
      return null;
    }
    return data;
  } catch (err) {
    console.error("Access request failed:", err);
    alert("Couldn't reach the server.", "error");
    return null;
  }
}

// The full access picture: which mode the server is in, who's whitelisted,
// who's banned, and whether Bedrock support is installed. All of it is read
// back off the server's own files, so it stays right even when the change was
// made from the console rather than the panel.
export function getAccess(serverId: string) {
  if (!browser) return Promise.resolve(null);
  return fetch(accessUrl(serverId), GET)
    .then((res) => (res.ok ? res.json() : null))
    .catch((err) => {
      console.error("Error fetching access settings:", err);
      return null;
    });
}

export function setAccessMode(serverId: string, mode: "whitelist" | "blacklist") {
  if (!browser) return Promise.resolve(null);
  return accessRequest(accessUrl(serverId, "/mode"), "POST", { mode });
}

// `platform` is passed explicitly rather than guessed, because a Bedrock
// gamertag and a Java username can be the same string.
// `uuid` is optional: passing one the panel already knows (a usercache entry,
// or a rejection the log recorded the profile for) skips the name lookup
// entirely, so it also works when Mojang is unreachable.
export function addToWhitelist(
  serverId: string,
  name: string,
  platform: "java" | "bedrock" | "auto" = "auto",
  uuid = ""
) {
  if (!browser) return Promise.resolve(null);
  return accessRequest(accessUrl(serverId, "/whitelist"), "POST", {
    name,
    platform,
    uuid,
  });
}

export function removeFromWhitelist(serverId: string, name: string, uuid: string) {
  if (!browser) return Promise.resolve(null);
  return accessRequest(accessUrl(serverId, "/whitelist"), "DELETE", { name, uuid });
}

export function kickPlayer(serverId: string, name: string, reason: string) {
  if (!browser) return Promise.resolve(null);
  return accessRequest(accessUrl(serverId, "/kick"), "POST", { name, reason });
}

export function banPlayer(serverId: string, name: string, uuid: string, reason: string) {
  if (!browser) return Promise.resolve(null);
  return accessRequest(accessUrl(serverId, "/ban"), "POST", { name, uuid, reason });
}

export function unbanPlayer(serverId: string, name: string, uuid: string) {
  if (!browser) return Promise.resolve(null);
  return accessRequest(accessUrl(serverId, "/unban"), "POST", { name, uuid });
}
