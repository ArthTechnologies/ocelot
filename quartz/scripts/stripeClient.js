// Builds a Stripe client from config.txt's stripeKey without crashing on an
// empty key. Provider mode (payments) needs a key, so it fails at startup
// with a clear message; other modes never touch Stripe, so they get a client
// that throws the same message only if something calls it.
const MISSING = "stripeKey is missing in config.txt (required when mode=provider). Set it, or restore config.txt from assets/config-backups/known-good.conf.";

function createStripe(key, options, deps = {}) {
  const mode = "mode" in deps ? deps.mode : require("./utils.js").getConfig().mode;
  const load = deps.load || ((name) => require(name));
  const moduleName = (options && options.module) || "stripe";
  const clientOptions = options && options.clientOptions;
  if (typeof key === "string" && key.trim()) return clientOptions ? load(moduleName)(key, clientOptions) : load(moduleName)(key);
  if (mode === "provider") throw new Error(MISSING);
  const fail = () => { throw new Error(MISSING); };
  const stub = new Proxy(function () {}, {
    get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : stub),
    apply: fail,
  });
  return stub;
}

module.exports = { createStripe, MISSING };
