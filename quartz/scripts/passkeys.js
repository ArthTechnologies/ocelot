const crypto = require("crypto");

// @simplewebauthn/server v14 checks `globalThis.SubtleCrypto.supports(...)`
// (the class, not `crypto.subtle` the instance) as soon as it's required -
// see script/services/settingsService.js's BaseSettingsService constructor,
// which runs at module-load time. Node only started exposing SubtleCrypto
// as a global in newer versions; on an older runtime it's undefined, and
// `globalThis.SubtleCrypto.supports` throws immediately, taking down every
// route that requires this file (agentAuth.js) with it - not just passkey
// registration, login too. Polyfilling the class from the WebCrypto
// instance Node always exposes (crypto.webcrypto.subtle) is enough to stop
// the crash: the library's own `typeof x.supports !== 'function'` check
// then just falls back to false, which is what should happen on a runtime
// that doesn't implement that (very new, still-proposed) static method.
if (typeof globalThis.SubtleCrypto === "undefined") {
  globalThis.SubtleCrypto = Object.getPrototypeOf(crypto.webcrypto.subtle).constructor;
}

const utils = require("./utils.js");
const readJSON = utils.readJSON;
const writeJSON = utils.writeJSON;
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require("@simplewebauthn/server");

// ---------------------------------------------------------------------------
// Passkey (WebAuthn) support for routes/agentAuth.js. This is what lets
// routes/agent.js be reached over the network instead of only from
// localhost: a passkey ceremony here issues a short-lived session
// (scripts/agentSessions.js) that stands in for the loopback trust the
// agent routes used to rely on exclusively.
//
// Credentials are stored on disk (assets/agentPasskeys.json) since they're
// long-lived; in-flight registration/login challenges are kept in memory
// only - a challenge is one-time-use and short-lived by design, so there's
// nothing worth persisting across a restart.
// ---------------------------------------------------------------------------

const STORE_PATH = "assets/agentPasskeys.json";

function getWebAuthnConfig() {
  const config = utils.getConfig();
  // Falls back to the panel's own server address (config.txt's `address`,
  // e.g. "arthmc.xyz") so this works without extra setup on most installs -
  // but the relying party ID has to be a domain the frontend asking for the
  // passkey is actually served from (or a registrable parent of it), so a
  // deployment where the support app lives on a different domain needs to
  // set agentRpId explicitly.
  const rpID = (config.agentRpId || config.address || "localhost").trim();
  const rpName = (config.agentRpName || "Arth Hosting").trim();
  // Comma-separated list of full origins (scheme + host [+ port]) allowed to
  // complete a ceremony against this rpID, e.g.
  // "https://resolve.arthmc.xyz,https://panel.arthmc.xyz". Falls back to
  // "https://<rpID>" - anything beyond that must be configured explicitly,
  // since accepting arbitrary origins would defeat the point of checking one.
  const configuredOrigins = (config.agentOrigins || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  const origins = configuredOrigins.length > 0 ? configuredOrigins : [`https://${rpID}`];
  return { rpID, rpName, origins };
}

function loadStore() {
  const store = readJSON(STORE_PATH);
  if (!store || !Array.isArray(store.credentials)) return { credentials: [] };
  return store;
}

function saveStore(store) {
  writeJSON(STORE_PATH, store);
}

// Every credential belonging to one admin account (accountFile is the
// account's file key without ".json", e.g. "email:foo@bar.com").
function credentialsForAccount(accountFile) {
  return loadStore().credentials.filter((c) => c.accountFile === accountFile);
}

// Look up a credential by its WebAuthn credential id alone - used at login
// time before we know which account it claims to belong to, so the caller
// can then check the claimed username actually matches accountFile below.
function findCredentialById(credentialId) {
  return loadStore().credentials.find((c) => c.id === credentialId) || null;
}

function addCredential(record) {
  const store = loadStore();
  store.credentials.push(record);
  saveStore(store);
}

// Only ever removes a credential that belongs to the caller - there is no
// "remove by id alone" helper, so a caller can never revoke someone else's
// passkey by guessing an id.
function removeCredential(accountFile, credentialId) {
  const store = loadStore();
  const before = store.credentials.length;
  store.credentials = store.credentials.filter(
    (c) => !(c.accountFile === accountFile && c.id === credentialId)
  );
  saveStore(store);
  return store.credentials.length < before;
}

// The authenticator's signature counter, re-saved after every successful
// login. A counter that fails to increase across two logins is the standard
// signal of a cloned authenticator - verifyAuthenticationResponse() checks
// this against the value passed in, so keeping it current is what makes
// that check meaningful rather than a no-op.
function updateCounter(credentialId, newCounter) {
  const store = loadStore();
  const cred = store.credentials.find((c) => c.id === credentialId);
  if (cred) {
    cred.counter = newCounter;
    cred.lastUsedAt = Date.now();
    saveStore(store);
  }
}

// In-flight registration/login challenges, keyed by accountFile (i.e.
// username). Only one ceremony per account is meaningful at a time, so a
// fresh options call simply replaces whatever challenge was pending rather
// than accumulating them. TTL keeps an abandoned ceremony from being
// replayable indefinitely; takePendingChallenge() is one-time-use
// regardless of whether verification then succeeds, so a challenge can
// never be reused across two verify attempts either.
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const pendingChallenges = new Map(); // accountFile -> { challenge, expiresAt }

function setPendingChallenge(accountFile, challenge) {
  pendingChallenges.set(accountFile, { challenge, expiresAt: Date.now() + CHALLENGE_TTL_MS });
}

function takePendingChallenge(accountFile) {
  const entry = pendingChallenges.get(accountFile);
  pendingChallenges.delete(accountFile);
  if (!entry || entry.expiresAt < Date.now()) return null;
  return entry.challenge;
}

// One-time codes minted by POST /agent-auth/passkeys/register/bootstrap so
// the browser-bridge registration flow (a real browser tab, opened because
// Resolve's desktop webview can't complete a WebAuthn ceremony itself - see
// the plugin's PASSKEY_RETURN_SCHEME comment) can call
// /passkeys/register/options and /verify as the admin account it was minted
// for, without that account's raw token ever traveling in a URL the bridge
// tab's history would retain. Same shape and tradeoffs as pendingChallenges
// above: in-memory, one-time-use, short TTL - losing these on a restart just
// means re-starting the (already in-progress) registration.
const BOOTSTRAP_CODE_TTL_MS = 3 * 60 * 1000;
const bootstrapCodes = new Map(); // code -> { accountFile, expiresAt }

function issueBootstrapCode(accountFile) {
  const code = crypto.randomBytes(24).toString("hex");
  const expiresAt = Date.now() + BOOTSTRAP_CODE_TTL_MS;
  bootstrapCodes.set(code, { accountFile, expiresAt });
  return { code, expiresAt };
}

function takeBootstrapCode(code) {
  const entry = bootstrapCodes.get(code);
  bootstrapCodes.delete(code);
  if (!entry || entry.expiresAt < Date.now()) return null;
  return entry.accountFile;
}

module.exports = {
  getWebAuthnConfig,
  credentialsForAccount,
  findCredentialById,
  addCredential,
  removeCredential,
  updateCounter,
  setPendingChallenge,
  takePendingChallenge,
  issueBootstrapCode,
  takeBootstrapCode,
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
};
