const express = require("express");
const router = express.Router();
const fs = require("fs");
const rateLimit = require("express-rate-limit");
const utils = require("../scripts/utils.js");
const readJSON = utils.readJSON;
const passkeys = require("../scripts/passkeys.js");
const agentSessions = require("../scripts/agentSessions.js");

// ---------------------------------------------------------------------------
// Passkey (WebAuthn) enrollment and login for routes/agent.js. Mounted at
// /agent-auth, separately from /agent itself: a caller needs somewhere to
// log in *before* it has a session, so these endpoints can't sit behind the
// same "loopback or valid session" gate the agent routes use.
//
// Two trust levels:
//   - Enrolling/managing a passkey (/passkeys/*) requires already being
//     logged into the panel as an admin - the same `username`/`token`
//     headers routes/admin.js's verifyAdmin checks - so only someone who
//     can already reach the admin dashboard can attach a passkey to their
//     account. This is the bootstrap step, done once per device.
//   - Logging in with a passkey (/login/*) is intentionally reachable
//     without any prior session (that's the whole point), but the ceremony
//     itself is what proves identity - there's nothing to "protect" the
//     endpoint with beyond rate limiting.
// ---------------------------------------------------------------------------

// Mirrors routes/admin.js's verifyAdmin, but returns the resolved account
// instead of just calling next() - agentAuth.js needs to know *which*
// account to attach/list/remove passkeys for, not just whether the caller
// is allowed through.
function resolveCallerAccount(req) {
  const config = utils.getConfig();

  if (config.mode === "solo") {
    // Solo installs have exactly one operator and no adminAccess flag is
    // ever set (routes/admin.js's verifyAdmin bypasses the check entirely
    // for the same reason) - but passkey enrollment still needs a concrete
    // account file to attach the credential to.
    if (!fs.existsSync("accounts")) return null;
    const files = fs.readdirSync("accounts").filter((f) => f.endsWith(".json"));
    if (files.length !== 1) return null; // ambiguous - not really solo, refuse rather than guess
    const file = files[0];
    try {
      return { accountFile: file.replace(/\.json$/, ""), account: readJSON(`accounts/${file}`) };
    } catch (err) {
      return null;
    }
  }

  const usernameHeader = req.headers.username;
  const token = req.headers.token;
  if (usernameHeader && token) {
    try {
      const account = readJSON(`accounts/${usernameHeader}.json`);
      if (token === account.token && account.adminAccess === true) {
        return { accountFile: usernameHeader, account };
      }
    } catch (err) {
      // fall through below
    }
  }

  // Fallback: a one-time bootstrap code from POST /passkeys/register/bootstrap,
  // in place of the raw admin username/token headers. This is what lets the
  // browser-bridge registration tab (opened because Resolve's desktop webview
  // can't complete a WebAuthn ceremony - see the plugin's PASSKEY_RETURN_SCHEME
  // comment) authenticate as the account that minted the code, without that
  // account's actual token ever appearing in the bridge tab's URL/history.
  const bootstrapCode = req.headers["bootstrap-code"];
  if (bootstrapCode) {
    const accountFile = passkeys.takeBootstrapCode(bootstrapCode);
    if (accountFile) {
      try {
        return { accountFile, account: readJSON(`accounts/${accountFile}.json`) };
      } catch (err) {
        return null;
      }
    }
  }

  return null;
}

// Whether `account` is allowed to hold a passkey/agent session at all -
// solo mode has no adminAccess flag (see resolveCallerAccount above), so
// its lone account is implicitly privileged the same way verifyAdmin
// treats it.
function isPrivilegedAccount(account) {
  const config = utils.getConfig();
  if (config.mode === "solo") return true;
  return !!(account && account.adminAccess === true);
}

// Login is reachable from the internet by design, so it gets its own,
// tighter limit than the panel-wide 300 req/s - this is a login endpoint,
// not a data endpoint, and doesn't need anywhere near that throughput.
const loginLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 20,
  message: { error: "Too many login attempts, try again shortly" },
});

// ---------------------------------------------------------------------------
// Enrollment (admin-session-gated)
// ---------------------------------------------------------------------------

// POST /agent-auth/passkeys/register/options
router.post("/passkeys/register/options", async (req, res) => {
  const caller = resolveCallerAccount(req);
  if (!caller) return res.status(403).json({ error: "Admin access denied" });

  try {
    const { rpID, rpName } = passkeys.getWebAuthnConfig();
    const existing = passkeys.credentialsForAccount(caller.accountFile);

    const options = await passkeys.generateRegistrationOptions({
      rpName,
      rpID,
      userName: caller.account.email || caller.accountFile,
      userID: Buffer.from(String(caller.account.accountId || caller.accountFile)),
      userDisplayName: caller.account.email || caller.accountFile,
      attestationType: "none",
      // Stops the same authenticator being registered twice for one account.
      excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    });

    passkeys.setPendingChallenge(caller.accountFile, options.challenge);
    res.json(options);
  } catch (err) {
    console.error("Error in /agent-auth/passkeys/register/options:", err);
    res.status(500).json({ error: "Failed to generate registration options" });
  }
});

// POST /agent-auth/passkeys/register/bootstrap
// Admin-session-gated like the endpoints above (same username/token
// headers). Mints a one-time, short-lived code that stands in for those
// headers on the *next* register/options + register/verify calls, so the
// browser-bridge tab (see registerPasskeyForNode's fallback in the plugin)
// never has to carry the raw admin token itself.
router.post("/passkeys/register/bootstrap", (req, res) => {
  const caller = resolveCallerAccount(req);
  if (!caller) return res.status(403).json({ error: "Admin access denied" });

  const { code, expiresAt } = passkeys.issueBootstrapCode(caller.accountFile);
  res.json({ code, expiresAt });
});

// POST /agent-auth/passkeys/register/verify
// Body: { response, label } - `response` is whatever
// @simplewebauthn/browser's startRegistration() returned.
router.post("/passkeys/register/verify", async (req, res) => {
  const caller = resolveCallerAccount(req);
  if (!caller) return res.status(403).json({ error: "Admin access denied" });

  const expectedChallenge = passkeys.takePendingChallenge(caller.accountFile);
  if (!expectedChallenge) {
    return res.status(400).json({ error: "No pending registration, or it expired - request new options first" });
  }

  try {
    const { rpID, origins } = passkeys.getWebAuthnConfig();
    const verification = await passkeys.verifyRegistrationResponse({
      response: req.body.response,
      expectedChallenge,
      expectedOrigin: origins,
      expectedRPID: rpID,
    });

    if (!verification.verified || !verification.registrationInfo) {
      return res.status(400).json({ error: "Registration could not be verified" });
    }

    const { credential } = verification.registrationInfo;
    passkeys.addCredential({
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString("base64"),
      counter: credential.counter,
      transports: credential.transports || [],
      accountFile: caller.accountFile,
      accountId: caller.account.accountId || null,
      label: String(req.body.label || "Unnamed passkey").slice(0, 60),
      createdAt: Date.now(),
      lastUsedAt: null,
    });

    res.json({ success: true });
  } catch (err) {
    console.error("Error in /agent-auth/passkeys/register/verify:", err);
    res.status(400).json({ error: "Registration verification failed" });
  }
});

// GET /agent-auth/passkeys - list the caller's own passkeys. Never returns
// public keys or anything else useful for impersonation, just enough to
// manage them (rename/revoke) in a UI.
router.get("/passkeys", (req, res) => {
  const caller = resolveCallerAccount(req);
  if (!caller) return res.status(403).json({ error: "Admin access denied" });

  const creds = passkeys.credentialsForAccount(caller.accountFile).map((c) => ({
    id: c.id,
    label: c.label,
    transports: c.transports,
    createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt,
  }));
  res.json({ passkeys: creds });
});

// DELETE /agent-auth/passkeys/:credentialId - only ever removes one of the
// caller's own passkeys (see scripts/passkeys.js's removeCredential).
router.delete("/passkeys/:credentialId", (req, res) => {
  const caller = resolveCallerAccount(req);
  if (!caller) return res.status(403).json({ error: "Admin access denied" });

  const removed = passkeys.removeCredential(caller.accountFile, req.params.credentialId);
  if (!removed) return res.status(404).json({ error: "Passkey not found" });
  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// Login (public - this is the ceremony itself proving identity)
// ---------------------------------------------------------------------------

// POST /agent-auth/login/options
// Body: { username } - the account file key (e.g. "email:foo@bar.com"),
// same identifier the "username" admin header uses elsewhere.
router.post("/login/options", loginLimiter, async (req, res) => {
  const username = req.body.username;
  if (!username) return res.status(400).json({ error: "Provide username" });

  try {
    // Deliberately uniform response shape whether or not `username` is a
    // real, privileged account with passkeys registered - allowCredentials
    // just ends up empty/undefined in that case, so an invalid username
    // fails at /login/verify like any other bad assertion instead of this
    // endpoint doubling as an account-existence oracle.
    let creds = [];
    try {
      const account = readJSON(`accounts/${username}.json`);
      if (isPrivilegedAccount(account)) {
        creds = passkeys.credentialsForAccount(username);
      }
    } catch (err) {
      // no such account - creds stays empty, response shape is unchanged
    }

    const { rpID } = passkeys.getWebAuthnConfig();
    const options = await passkeys.generateAuthenticationOptions({
      rpID,
      allowCredentials: creds.length ? creds.map((c) => ({ id: c.id, transports: c.transports })) : undefined,
      userVerification: "preferred",
    });

    passkeys.setPendingChallenge(username, options.challenge);
    res.json(options);
  } catch (err) {
    console.error("Error in /agent-auth/login/options:", err);
    res.status(500).json({ error: "Failed to generate login options" });
  }
});

// POST /agent-auth/login/verify
// Body: { username, response } - `response` is whatever
// @simplewebauthn/browser's startAuthentication() returned. On success,
// returns a short-lived token the frontend then sends as
// `Authorization: Bearer <token>` on every /agent/* call.
router.post("/login/verify", loginLimiter, async (req, res) => {
  const { username, response } = req.body;
  if (!username || !response) return res.status(400).json({ error: "Provide username and response" });

  const expectedChallenge = passkeys.takePendingChallenge(username);
  if (!expectedChallenge) {
    return res.status(400).json({ error: "No pending login, or it expired - request new options first" });
  }

  let account;
  try {
    account = readJSON(`accounts/${username}.json`);
  } catch (err) {
    account = null;
  }
  if (!account || !isPrivilegedAccount(account)) {
    return res.status(401).json({ error: "Passkey authentication failed" });
  }

  // Looked up by credential id alone first, then checked against the
  // claimed username - otherwise a valid passkey registered to account A
  // could be replayed to log in as account B just by lying about
  // `username` in the request body.
  const credentialRecord = passkeys.findCredentialById(response.id);
  if (!credentialRecord || credentialRecord.accountFile !== username) {
    return res.status(401).json({ error: "Passkey authentication failed" });
  }

  try {
    const { rpID, origins } = passkeys.getWebAuthnConfig();
    const verification = await passkeys.verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: origins,
      expectedRPID: rpID,
      credential: {
        id: credentialRecord.id,
        publicKey: Buffer.from(credentialRecord.publicKey, "base64"),
        counter: credentialRecord.counter,
        transports: credentialRecord.transports,
      },
    });

    if (!verification.verified) {
      return res.status(401).json({ error: "Passkey authentication failed" });
    }

    passkeys.updateCounter(credentialRecord.id, verification.authenticationInfo.newCounter);

    const session = agentSessions.issueSession({
      accountFile: username,
      accountId: account.accountId || null,
    });

    console.log(`[agentAuth] passkey login: ${username} (session expires ${new Date(session.expiresAt).toISOString()})`);
    res.json({ token: session.token, expiresAt: session.expiresAt });
  } catch (err) {
    console.error("Error in /agent-auth/login/verify:", err);
    res.status(401).json({ error: "Passkey authentication failed" });
  }
});

// POST /agent-auth/logout
router.post("/logout", (req, res) => {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (token) agentSessions.revokeSession(token);
  res.json({ success: true });
});

module.exports = router;
