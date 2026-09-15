const express = require("express");
const router = express.Router();
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { ListToolsRequestSchema, CallToolRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const agentRouter = require("./agent.js");
const agentAuth = agentRouter.agentAuth;
const pkg = require("../package.json");

// An MCP (Model Context Protocol) server speaking Streamable HTTP, mounted on
// the panel's own Express app at /mcp. It exposes the read-only /agent routes
// as MCP tools, so an MCP client (Claude Code, the Resolve support app, the
// "god" desktop tool) can point at one URL and discover what it can ask for,
// instead of every consumer hand-rolling a client for 24 REST endpoints.
//
// It deliberately owns no data of its own: every tool is a thin call into the
// matching /agent route, in-process, so the answers here and the answers on
// /agent/... can never drift apart. Adding a route to routes/agent.js and a
// tool entry below is all it takes to expose something new - and the sync
// check at the bottom of this file complains on boot if you do only one.
//
// Auth is the same agentAuth this panel already applies to /agent: loopback
// trusted outright, solo installs open, and a network caller in provider mode
// needing admin username/token headers. There is no new trust boundary here,
// and the tools stay read-only for the same reason /agent's do - admin
// credentials prove who is asking, not that writes are safe to grant remotely.

// A route's path params are written {like_this} and substituted out of the
// tool's arguments; every argument that isn't a path param becomes a query
// param, which is exactly the shape the /agent routes already take.
const SERVER_ID = {
  type: "string",
  description: "The numeric server id, as it appears in servers/{id} and in the panel URL.",
};
const ACCOUNT_SELECTOR = {
  email: {
    type: "string",
    description: "The account's billing email.",
  },
  accountId: {
    type: "string",
    description:
      "The account's internal UUID, or its file stem in {provider}:{identifier} form (e.g. \"discord:6iq_\").",
  },
  account: {
    type: "string",
    description:
      "The account file stem, {provider}:{identifier} (e.g. \"discord:6iq_\"). For email/google accounts an externally-held id is often a lossy prefix of the real one - pass the full stem or use email instead.",
  },
};
const ACCOUNT_LOOKUP_NOTE =
  "Identify the account by any one of email, accountId or account.";

const TOOLS = [
  // -------------------------------------------------------------------------
  // Billing
  // -------------------------------------------------------------------------
  {
    name: "get_stripe_subscriptions",
    title: "Billing > Get Stripe Subscriptions",
    description:
      "A customer's Stripe subscription history and status (active, cancelled, past_due, trialing), with billing period, cancellation reason and per-item price/interval. Use this to answer whether a customer is actually paying, when they cancelled, or why a server expired. " +
      ACCOUNT_LOOKUP_NOTE +
      " A Stripe customerId can be passed directly to skip the account lookup.",
    route: "/stripe/subscriptions",
    inputSchema: {
      type: "object",
      properties: {
        ...ACCOUNT_SELECTOR,
        customerId: { type: "string", description: "A Stripe customer id (cus_...), used directly." },
      },
    },
  },

  // -------------------------------------------------------------------------
  // Account
  // -------------------------------------------------------------------------
  {
    name: "get_account",
    title: "Account > Get Account Object",
    description:
      "One account's core fields: internal id, billing email, login type, the server ids it owns, free-slot count, last sign-in and admin flag. Never returns the password, salt or session token. " +
      ACCOUNT_LOOKUP_NOTE,
    route: "/account",
    inputSchema: { type: "object", properties: { ...ACCOUNT_SELECTOR } },
  },
  {
    name: "get_linked_accounts",
    title: "Account > Get Linked Accounts",
    description:
      "Every account file sharing this account's billing email - the duplicate email/Discord/Google signup case. Subscriptions and server ownership resolve across the whole email group, so check this before concluding a customer doesn't own or pay for something. " +
      ACCOUNT_LOOKUP_NOTE,
    route: "/account/linked",
    inputSchema: { type: "object", properties: { ...ACCOUNT_SELECTOR } },
  },
  {
    name: "get_account_reset_state",
    title: "Account > Get Reset State",
    description:
      "Password-reset state for an account: how many reset attempts have been used, whether they're exhausted, whether a session token is currently set, and the Stripe customer's creation date (the value the self-service reset flow checks a customer's answer against). " +
      ACCOUNT_LOOKUP_NOTE,
    route: "/account/resetState",
    inputSchema: { type: "object", properties: { ...ACCOUNT_SELECTOR } },
  },
  {
    name: "get_owned_servers",
    title: "Account > Get Owned Servers",
    description:
      "The servers an account's file references, each joined against that server's own server.json - name, software, version, live run state - and flagged with ownerMismatch where the server records a different owner. Entries marked missing have no live folder (a freed or never-created slot). " +
      ACCOUNT_LOOKUP_NOTE,
    route: "/account/servers",
    inputSchema: { type: "object", properties: { ...ACCOUNT_SELECTOR } },
  },
  {
    name: "get_account_by_server",
    title: "Account > Get Account By Server",
    description:
      "The account owning a given server id, resolved from the server's own recorded owner and falling back to a scan of every account's server list. Use this when a ticket names only a server.",
    route: "/account/byServer",
    inputSchema: {
      type: "object",
      properties: { serverId: SERVER_ID },
      required: ["serverId"],
    },
  },

  // -------------------------------------------------------------------------
  // Server
  // -------------------------------------------------------------------------
  {
    name: "get_server_state",
    title: "Server > Get State",
    description:
      "A server's current run state (e.g. running, starting, false for stopped), read from the panel's live in-memory state rather than from disk.",
    route: "/server/{id}/state",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    name: "get_server_last_exit",
    title: "Server > Get Last Exit Info",
    description:
      "How a server's process last exited - exit code and signal, including whether it looks like an out-of-memory kill. The first thing to check for \"it keeps stopping on its own\".",
    route: "/server/{id}/lastExit",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    name: "get_server_terminal_tail",
    title: "Server > Get Terminal Tail",
    description:
      "The last N characters of a server's raw console output, exactly as the process wrote it. Use get_server_console instead when you want it cleaned up the way the panel's terminal shows it.",
    route: "/server/{id}/terminalTail",
    inputSchema: {
      type: "object",
      properties: {
        id: SERVER_ID,
        chars: { type: "integer", description: "How many trailing characters to return (default 4000)." },
      },
      required: ["id"],
    },
  },
  {
    name: "get_server_console",
    title: "Server > Get Console Stream",
    description:
      "The same console output as get_server_terminal_tail, run through the same simplification the panel's own terminal view uses. Reading this does not consume the panel's terminal cursor.",
    route: "/server/{id}/console",
    inputSchema: {
      type: "object",
      properties: {
        id: SERVER_ID,
        chars: { type: "integer", description: "How many trailing characters to read (default 4000)." },
      },
      required: ["id"],
    },
  },
  {
    name: "get_server_config",
    title: "Server > Get Server Config",
    description:
      "A server's configuration: software, version, RAM/CPU overrides, subdomain, special plugins and datapacks - plus leftoverSignals, on-disk traces of a PREVIOUS server software (Bukkit/Paper config files, a non-empty plugins folder, extra world datapacks, stray loader jars) and any Paper version history. A server switched between stacks very often keeps booting against the old stack's files, which is a common silent cause of startup failure.",
    route: "/server/{id}/config",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    name: "get_server_loader_build",
    title: "Server > Get Loader Build Info",
    description:
      "For a Forge or NeoForge server: which loader build the launch command would pick, every build present on disk, and whether each has the unix_args.txt file the launch line points at. A missing arg file is why a modded server \"starts and immediately stops\".",
    route: "/server/{id}/loaderBuild",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    name: "get_server_file_existence",
    title: "Server > Get File Existence",
    description:
      "Whether one path under a server's folder exists, and its size and modified time. Path is relative to the server root and cannot escape it.",
    route: "/server/{id}/fileExists",
    inputSchema: {
      type: "object",
      properties: {
        id: SERVER_ID,
        path: { type: "string", description: "Path relative to the server folder, e.g. \"logs/latest.log\"." },
      },
      required: ["id", "path"],
    },
  },
  {
    name: "list_server_directory",
    title: "Server > List Directory",
    description:
      "The immediate contents of one directory under a server's folder - name, file/dir, size, modified time - non-recursive, capped at 500 entries. Use it to see what is actually on disk: mods, datapacks, crash reports, leftover config. Defaults to the server root.",
    route: "/server/{id}/listDir",
    inputSchema: {
      type: "object",
      properties: {
        id: SERVER_ID,
        path: {
          type: "string",
          description: "Directory relative to the server folder, e.g. \"mods\". Omit for the server root.",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "read_server_text_file",
    title: "Server > Read Text File",
    description:
      "A bounded read of one plain-text config or log file under a server's folder. Only text-shaped extensions are allowed (.log .txt .properties .yml .yaml .json .mcmeta .toml .cfg .conf .ini .sh .bat). When the file is larger than maxBytes the LAST maxBytes are returned, so a log tail is what you get by default.",
    route: "/server/{id}/fileText",
    inputSchema: {
      type: "object",
      properties: {
        id: SERVER_ID,
        path: {
          type: "string",
          description: "File relative to the server folder, e.g. \"server.properties\".",
        },
        maxBytes: {
          type: "integer",
          description: "Bytes to return, from the end of the file (default 20000, capped at 200000).",
        },
      },
      required: ["id", "path"],
    },
  },
  {
    name: "scan_server_log",
    title: "Server > Scan Latest Log",
    description:
      "Purpose-built for \"why won't this server start\": the tail of logs/latest.log, plus every error / fatal / stacktrace frame / \"can't proceed\" / \"failed to\" line found in its last megabyte, plus the name and time of the newest crash report.",
    route: "/server/{id}/logScan",
    inputSchema: {
      type: "object",
      properties: {
        id: SERVER_ID,
        lines: { type: "integer", description: "How many trailing log lines to return (default 80, capped at 400)." },
      },
      required: ["id"],
    },
  },

  // -------------------------------------------------------------------------
  // Modpack
  // -------------------------------------------------------------------------
  {
    name: "get_modpack_download_status",
    title: "Modpack > Get Download Status",
    description:
      "Whether a modpack download for this server is currently active, and whether it has settled. A server stuck on \"starting\" is often still downloading.",
    route: "/server/{id}/modpack/status",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    name: "get_modpack_download_progress",
    title: "Modpack > Get Download Progress",
    description: "Per-mod and archive download progress counters for a server's in-flight modpack install.",
    route: "/server/{id}/modpack/progress",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    name: "get_modpack_mod_filter_stats",
    title: "Modpack > Get Mod Filter Stats",
    description:
      "From the last install: how many mods the pack declared, how many were installed, which were removed as client-only, and which were disabled as conflicting. A pack that boots with far fewer mods than expected is not a healthy pack.",
    route: "/server/{id}/modpack/modFilterStats",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    name: "get_pending_manual_mods",
    title: "Modpack > Get Pending Manual Mods",
    description:
      "Mods whose authors blocked third-party downloading, which the panel therefore cannot fetch and which are holding this server's boot until the customer uploads them. Empty when nothing is held.",
    route: "/server/{id}/modpack/manualMods",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    name: "get_installer_jar_availability",
    title: "Modpack > Get Installer Jar Availability",
    description:
      "Whether this panel has the loader installer jar for a given loader and Minecraft version in its own asset pool. Distinguishes \"the panel is missing a jar\" from \"the customer's pack is broken\".",
    route: "/modpack/installerJar",
    inputSchema: {
      type: "object",
      properties: {
        loader: { type: "string", description: "Loader name, e.g. \"forge\", \"neoforge\", \"fabric\"." },
        version: { type: "string", description: "Minecraft version, e.g. \"1.21.1\"." },
      },
      required: ["loader", "version"],
    },
  },

  // -------------------------------------------------------------------------
  // Infrastructure
  // -------------------------------------------------------------------------
  {
    name: "get_node_capacity",
    title: "Node > Get Capacity",
    description: "This node's maximum server count versus how many server folders currently exist on it.",
    route: "/node/capacity",
    inputSchema: { type: "object", properties: {} },
  },

  // -------------------------------------------------------------------------
  // FTP
  // -------------------------------------------------------------------------
  {
    name: "get_ftp_mount_status",
    title: "FTP > Get Mount Status",
    description:
      "Whether a server's folder exists on disk versus whether it is in the FTP container's live mount list. likelyStaleMount means the folder exists but wasn't there at the last FTP rebuild, so the container is holding an empty bind mount and needs a restart - the usual cause of \"my FTP is empty\".",
    route: "/server/{id}/ftp/mountStatus",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },
  {
    name: "get_ftp_key_status",
    title: "FTP > Get Access Key Status",
    description:
      "Whether a server currently has a live FTP access key. Reports existence only - the key value is never returned.",
    route: "/server/{id}/ftp/keyStatus",
    inputSchema: { type: "object", properties: { id: SERVER_ID }, required: ["id"] },
  },

  // -------------------------------------------------------------------------
  // Code
  // -------------------------------------------------------------------------
  {
    name: "get_code_layout",
    title: "Code > Get File Layout",
    description:
      "A map of the panel's own source: every .js file under routes/ and scripts/ (recursively, so routes/server/*.js and scripts/security/*.js are included), plus the top-level entry scripts (run.js, setup.js) - each with its size and modified time. Use this to find where something lives before asking get_code_file_source for it. This is the panel's own code, never customer data.",
    route: "/code/layout",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_code_file_source",
    title: "Code > Get Source File",
    description:
      "The raw source of one .js file from the same set get_code_layout enumerates - run.js, setup.js, or anything under routes/ or scripts/. Never servers/ or accounts/. maxBytes defaults to 100000 and caps at 300000 (comfortably fits even the largest file in the project); use offset to page through anything larger.",
    route: "/code/file",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path from the project root, e.g. \"routes/agent.js\" or \"scripts/mc.js\".",
        },
        offset: { type: "integer", description: "Byte offset to start reading from (default 0)." },
        maxBytes: { type: "integer", description: "Bytes to return from offset (default 100000, capped at 300000)." },
      },
      required: ["path"],
    },
  },
];

const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

// Splits a tool's arguments into the path substitutions its route asks for and
// the query params everything else becomes. Values are stringified because the
// /agent handlers read req.query, where everything is a string - a tool client
// sending chars as a JSON number would otherwise reach parseInt() as a number
// and isSafePathSegment() as a non-string.
function buildAgentRequest(tool, args) {
  const provided = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const required = tool.inputSchema.required || [];
  const missing = required.filter(
    (key) => provided[key] === undefined || provided[key] === null || provided[key] === ""
  );
  if (missing.length > 0) {
    return { error: `Missing required argument${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}` };
  }

  const known = Object.keys(tool.inputSchema.properties || {});
  const query = {};
  let routePath = tool.route;

  for (const key of known) {
    const value = provided[key];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "object") {
      return { error: `Argument "${key}" must be a single value, not an object or array` };
    }
    const asString = String(value);
    const placeholder = `{${key}}`;
    if (routePath.includes(placeholder)) {
      routePath = routePath.split(placeholder).join(encodeURIComponent(asString));
    } else {
      query[key] = asString;
    }
  }

  const unfilled = routePath.match(/\{[^}]+\}/);
  if (unfilled) return { error: `Missing required argument: ${unfilled[0].slice(1, -1)}` };

  return { routePath, query };
}

// Runs one /agent route in-process against a fabricated request/response pair,
// rather than looping back over HTTP to this same panel. Same handlers, same
// answers, no second trip through the network stack - and no port to guess.
//
// The caller's own socket and headers are forwarded verbatim so the router's
// agentAuth reaches the same verdict it would have for a direct /agent call,
// and so the non-local audit line still records who asked for what. This is
// not a bypass: the MCP request already passed the identical check on the way
// in, and forwarding the credentials is what keeps the two paths honest.
function callAgentRoute(sourceReq, routePath, query) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    // A handler that never answers (a hung Stripe call, say) would otherwise
    // leave the tool call pending forever with nothing to show for it.
    const timer = setTimeout(
      () => finish({ status: 504, body: { error: "Timed out waiting for the panel to answer" } }),
      30000
    );

    const res = {
      statusCode: 200,
      headersSent: false,
      status(code) {
        this.statusCode = code;
        return this;
      },
      set() {
        return this;
      },
      setHeader() {
        return this;
      },
      getHeader() {
        return undefined;
      },
      removeHeader() {
        return this;
      },
      json(body) {
        finish({ status: this.statusCode, body });
        return this;
      },
      send(body) {
        finish({ status: this.statusCode, body });
        return this;
      },
      end(body) {
        finish({ status: this.statusCode, body: body ?? null });
        return this;
      },
      on() {
        return this;
      },
      once() {
        return this;
      },
      removeListener() {
        return this;
      },
      emit() {
        return false;
      },
    };

    // The query string is rebuilt onto the url so the audit line the agent
    // router writes for a non-local caller reads exactly like the equivalent
    // REST call - "GET /agent/account" with the lookup dropped would be a
    // record of nothing much.
    const queryString = new URLSearchParams(query).toString();
    const urlWithQuery = queryString ? `${routePath}?${queryString}` : routePath;

    const req = {
      method: "GET",
      url: urlWithQuery,
      originalUrl: `/agent${urlWithQuery}`,
      baseUrl: "/agent",
      path: routePath,
      query,
      params: {},
      body: {},
      headers: sourceReq.headers || {},
      socket: sourceReq.socket,
      ip: sourceReq.ip,
      app: sourceReq.app,
      res,
      get(name) {
        return this.headers[String(name).toLowerCase()];
      },
    };
    res.req = req;

    try {
      agentRouter(req, res, (err) => {
        if (err) {
          console.error(`[mcp] error handling ${req.originalUrl}:`, err);
          return finish({ status: 500, body: { error: "Internal error handling this request" } });
        }
        finish({ status: 404, body: { error: `No such panel route: GET ${req.originalUrl}` } });
      });
    } catch (err) {
      console.error(`[mcp] threw handling ${req.originalUrl}:`, err);
      finish({ status: 500, body: { error: "Internal error handling this request" } });
    }
  });
}

function textResult(text, isError) {
  return { content: [{ type: "text", text }], isError: !!isError };
}

// A fresh MCP server per request: these tools hold no state between calls, and
// a per-request server means one caller's session can never be reused by
// another - which matters when callers authenticate as different admins.
function buildServer(sourceReq) {
  const server = new Server(
    { name: "quartz", version: pkg.version || "0.0.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "Read-only access to this Arth Panel (Quartz) node: customer accounts and their Stripe subscriptions, " +
        "Minecraft server state, console output, config, on-disk files and logs, modpack install progress, node " +
        "capacity and FTP status. Built for answering support questions - why a server won't start, whether a " +
        "customer is paying, what is actually on disk. Nothing here can change the panel. Account lookups accept " +
        "an email, an internal account id, or an account file stem; note that subscriptions and server ownership " +
        "resolve across every account sharing a billing email, so check get_linked_accounts before concluding a " +
        "customer doesn't own or pay for something.",
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = TOOLS_BY_NAME.get(request.params.name);
    if (!tool) return textResult(`No such tool: ${request.params.name}`, true);

    const built = buildAgentRequest(tool, request.params.arguments);
    if (built.error) return textResult(built.error, true);

    const { status, body } = await callAgentRoute(sourceReq, built.routePath, built.query);
    const text = typeof body === "string" ? body : JSON.stringify(body, null, 2);
    // A 4xx here is usually the model's problem to fix (wrong id, missing
    // selector, unreadable file type), so hand it back as a tool error with
    // the route's own explanation rather than as a successful empty answer.
    return textResult(text, status >= 400);
  });

  return server;
}

router.use(agentAuth);

router.post("/", async (req, res) => {
  const server = buildServer(req);
  const transport = new StreamableHTTPServerTransport({
    // Stateless: no session id is issued, so a client needs nothing but this
    // URL and its credentials, and nothing is held between requests.
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("[mcp] failed to handle request:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// No server-initiated stream and no session to delete - every exchange is one
// POST. 405 is what the spec asks a server without a stream to answer here.
router.all("/", (req, res) => {
  res.set("Allow", "POST").status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed. This MCP endpoint is stateless - use POST." },
    id: null,
  });
});

// The tools above and the routes in agent.js have to stay in step, and nothing
// in either file forces that. So say so on boot rather than letting a route go
// quietly unreachable, or a tool 404 the first time someone calls it.
(function checkToolsMatchRoutes() {
  const routePaths = new Set(
    (agentRouter.stack || [])
      .filter((layer) => layer.route && layer.route.methods && layer.route.methods.get)
      .map((layer) => layer.route.path)
  );
  const toolPaths = new Set(TOOLS.map((tool) => tool.route.replace(/\{([^}]+)\}/g, ":$1")));

  for (const toolPath of toolPaths) {
    if (!routePaths.has(toolPath)) {
      console.warn(`[mcp] tool route GET /agent${toolPath} does not exist in routes/agent.js`);
    }
  }
  for (const routePath of routePaths) {
    if (!toolPaths.has(routePath)) {
      console.warn(`[mcp] agent route GET /agent${routePath} has no MCP tool - add one in routes/mcp.js`);
    }
  }
})();

module.exports = router;
module.exports.tools = TOOLS;
