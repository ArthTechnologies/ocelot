// @modelcontextprotocol/sdk's Node HTTP transport (from 1.30.0 on) calls the
// Web Crypto API's global `crypto.randomUUID()` directly with no node:crypto
// import. That global only exists by default on Node 19+, so on Node 18 (what
// this panel runs) every /mcp request threw "ReferenceError: crypto is not
// defined", which the SDK's own catch-all reported as a bogus -32700 parse
// error. Polyfilling here, before the SDK is required, covers it everywhere.
if (typeof globalThis.crypto === "undefined") {
  globalThis.crypto = require("node:crypto").webcrypto;
}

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
//
// The exception is a verb scripts/agentActions.js marks lowRisk (currently
// server.start as start_server and server.clone as clone_server). Those become tools that call
// agentActions.runAction() - the same preflight, refusal and ACTION audit line
// POST /agent/actions/:verb/run goes through - with no vega approval in front.

// The tool list itself lives in scripts/agentCatalog.js so that routes/agent.js
// can serve the same descriptions at GET /agent/catalog without either file
// owning a second copy of it.
const catalog = require("../scripts/agentCatalog.js");
const TOOLS = catalog.TOOLS;
const TOOLS_BY_NAME = catalog.TOOLS_BY_NAME;
const agentActions = require("../scripts/agentActions.js");

// Low-risk action verbs as MCP tools. Every current verb takes only string
// params, so the schema is derived from the verb's own params list.
const ACTION_TOOLS = agentActions.lowRiskActions().map(({ verb, action }) => ({
  verb,
  name: action.mcpName,
  // A second identical call to start_server is a refusal; a second clone_server
  // makes another clone, so it must not advertise itself as idempotent.
  idempotent: action.idempotent !== false,
  title: action.title,
  description: `${action.description}\n\nThis is a write: it changes the panel. It is preflighted first and refuses (as a tool error) rather than acting on a target in the wrong state.`,
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(
      Object.entries({ ...(action.params || {}), ...(action.optionalParams || {}) }).map(([key, description]) => [
        key,
        { type: "string", description },
      ])
    ),
    // Only the verb's required params; optionalParams are declared above but
    // may be omitted.
    required: Object.keys(action.params || {}),
  },
}));
const ACTION_TOOLS_BY_NAME = new Map(ACTION_TOOLS.map((tool) => [tool.name, tool]));
for (const tool of ACTION_TOOLS) {
  if (!tool.name || TOOLS_BY_NAME.has(tool.name)) {
    throw new Error(`[mcp] low-risk action ${tool.verb} needs a unique mcpName in scripts/agentActions.js`);
  }
}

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
        "capacity, world backup inventory/contents/progress and FTP status. Built for answering support questions - why a server won't start, whether a " +
        "customer is paying, what is actually on disk. Nothing here can change the panel except start_server, " +
        "which starts a stopped server and refuses if it is already running, and clone_server, which copies a " +
        "customer server's data into an isolated staff slot (read-only on the source; the clone stays stopped - " +
        "poll get_clone_progress, list them with list_server_clones). Account lookups accept " +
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
    })).concat(
      ACTION_TOOLS.map((tool) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: tool.idempotent, openWorldHint: false },
      }))
    ),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const actionTool = ACTION_TOOLS_BY_NAME.get(request.params.name);
    if (actionTool) {
      const raw = request.params.arguments;
      const provided = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
      // Only the verb's declared params, stringified the way the REST body
      // would arrive, so a stray argument can't reach execute().
      const args = {};
      for (const key of Object.keys(actionTool.inputSchema.properties)) {
        const value = provided[key];
        if (value === undefined || value === null) continue;
        if (typeof value === "object") return textResult(`Argument "${key}" must be a single value`, true);
        args[key] = String(value);
      }
      const caller = sourceReq.agentCaller;
      const who = `${caller && caller.accountFile ? caller.accountFile : "local"} via mcp`;
      const { status, body } = await agentActions.runAction(actionTool.verb, args, who);
      return textResult(JSON.stringify(body, null, 2), status >= 400);
    }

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

// Claude Duet only accepts API credentials on an allowlisted set of header
// names, which doesn't include `username`/`token`. So /mcp (and only /mcp -
// agent.js and every other route still read username/token) also accepts
// x-client-id as the account and x-api-key as its token, copying them onto
// the names agentAuth and the forwarded /agent calls already read. The
// original headers keep working; when both are sent the x-* ones win.
function mapDuetHeaders(req, res, next) {
  const headers = req.headers || (req.headers = {});
  if (headers["x-client-id"]) headers.username = headers["x-client-id"];
  if (headers["x-api-key"]) headers.token = headers["x-api-key"];
  next();
}

router.use(mapDuetHeaders);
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
// Routes that are deliberately not tools.
//
// /catalog answers "what tools exist", which an MCP client already gets from
// tools/list - a tool that returns the tool list is a loop nobody needs.
//
// /actions lists what this node can be asked to CHANGE, and almost none of that
// is reachable from MCP on purpose: an MCP client is a model deciding for itself
// what to call, and a write belongs behind a person. vega's MCP server can
// only record a proposal; a human approving it is what calls /actions/:verb/run.
// Low-risk verbs are the exception, and are exposed as ACTION_TOOLS above.
const NOT_TOOLS = new Set(["/catalog", "/actions"]);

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
    if (NOT_TOOLS.has(routePath)) continue;
    if (!toolPaths.has(routePath)) {
      console.warn(`[mcp] agent route GET /agent${routePath} has no MCP tool - add one in routes/mcp.js`);
    }
  }
})();

module.exports = router;
module.exports.tools = TOOLS;
