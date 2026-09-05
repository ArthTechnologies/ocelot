const crypto = require("crypto");

// ---------------------------------------------------------------------------
// Short-lived sessions issued by routes/agentAuth.js after a successful
// passkey login. These are what let a non-local caller (e.g. the Resolve
// customer support app) reach routes/agent.js's endpoints, which otherwise
// only trust the loopback interface.
//
// In-memory by design, same tradeoff as the FTP access keys in
// scripts/security/rce.js - losing every session on a restart is fine,
// since re-authenticating just means the frontend prompts the passkey
// again. A short TTL matters more here than surviving a restart: these
// sessions gate read access to customer accounts, Stripe data and server
// console output, so they're deliberately not "log in once and stay in
// forever."
// ---------------------------------------------------------------------------

const SESSION_TTL_MS = 20 * 60 * 1000; // 20 minutes

const sessions = new Map(); // token -> { accountFile, accountId, expiresAt }

function issueSession({ accountFile, accountId }) {
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = Date.now() + SESSION_TTL_MS;
  sessions.set(token, { accountFile, accountId, expiresAt });
  return { token, expiresAt };
}

function getSession(token) {
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    sessions.delete(token);
    return null;
  }
  return session;
}

function revokeSession(token) {
  sessions.delete(token);
}

module.exports = { issueSession, getSession, revokeSession, SESSION_TTL_MS };
