const { decide } = require('./serverCreationDecision.js');
const fs = require('fs');
const path = require('path');
function isAllowed(server, id) { return !!id && typeof server.allowedAccounts === 'string' && server.allowedAccounts.split(',').includes(id); }
function readJson(file, optional = false) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
}
function exists(file) {
  try { fs.statSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; }
}
function listStripe(resource, params) {
  return new Promise((resolve, reject) => resource.list(params, (err, result) => err ? reject(err) : resolve(result)));
}
// This observes the same inputs as the current customer routes, not the writes
// they perform. It is a snapshot and cannot reserve a slot or guarantee a later request.
async function survey({ id, accountName, config, stripe, inputs }) {
  if (typeof id !== 'string' || !/^\d{1,9}$/.test(id) || typeof accountName !== 'string' || !/^[^/\\\x00]+$/.test(accountName)) {
    const e = new Error('A numeric id and exact account file stem are required.'); e.status = 400; throw e;
  }
  if (config.mode === 'solo' && accountName !== 'noemail') { const e = new Error('Solo mode uses the noemail account.'); e.status = 400; throw e; }
  const account = readJson(path.join('accounts', accountName + '.json'), true);
  if (!account) { const e = new Error('Account not found.'); e.status = 404; throw e; }
  const infoEntries = Array.isArray(account.servers) ? account.servers : [];
  const targetPath = `servers/${id}/server.json`;
  const targetExists = exists(targetPath);
  const server = readJson(targetPath, true);
  if (targetExists && (!server || typeof server !== 'object' || Array.isArray(server))) throw new Error('Server evidence is invalid.');
  let linked = [];
  let infoUncertain = !Array.isArray(account.servers);
  // A bad linked account prevents a reliable info/list verdict, but should
  // not conceal independently observable existence or creation evidence.
  try {
    for (const file of fs.readdirSync('accounts').filter(x => x.endsWith('.json'))) {
      const data = readJson(path.join('accounts', file));
      if (file === `${accountName}.json` || (config.mode === 'provider' && account.email && data.accountId && data.email && String(data.email).toLowerCase() === String(account.email).toLowerCase())) linked.push({ file, data });
    }
    if (!linked.some(x => x.file === `${accountName}.json`)) throw new Error('Account changed');
  } catch (_) { infoUncertain = true; linked = [{ file: `${accountName}.json`, data: account }]; }
  const linkedNames = linked.map(x => x.file.replace(/\.json$/, ''));
  let trash = false;
  try { trash = linkedNames.some(name => exists(`trashbin/${id}-${name}`)); } catch (_) { infoUncertain = true; }
  const entry = infoEntries.find(x => String(x) === id || String(x) === `${id}:freed`);
  const cloneListed = !!(server && server.staffClone === true && server.adminServer === true && account.adminAccess === true && isAllowed(server, account.accountId));
  const soloAutoListed = config.mode === 'solo' && !server && exists(`servers/${id}`);
  const listed = entry !== undefined || cloneListed || soloAutoListed;
  let billing = { valid: true, parsed: false, cause: 'unknown', resetDate: -1 };
  if (config.mode === 'provider' && listed) {
    billing.valid = false;
    try {
    const subs = readJson('logs/subscriptions.json');
    if (!Array.isArray(subs)) throw new Error('Subscription log is not an array.');
    let latest = 0;
    for (const sub of subs) if (linked.some(x => x.file === sub.owner) && sub.subscriptions !== undefined) {
      billing.parsed = true;
      if (!Array.isArray(sub.subscriptions)) throw new Error('Subscription entries are invalid.');
      for (const item of sub.subscriptions) {
        if (item.start_date > latest) latest = item.start_date;
        if (item.status === 'active' || item.status === 'trialing') billing.valid = true;
        else { billing.resetDate = parseInt(item.current_period_end) + 604800; billing.cause = item.status === 'past_due' || item.status === 'unpaid' ? 'payment_failed' : item.status === 'canceled' ? 'canceled' : item.status || 'unknown'; }
      }
    }
    if (latest > 0 && latest * 1000 > Date.now() - 86400000) billing.valid = true;
    // freeSlots.js: maximum free count, group-owned live servers sorted by id.
    const freeCount = Math.max(0, ...linked.map(x => parseInt(x.data.freeServers) || 0));
    const ids = linked.map(x => x.data.accountId).filter(Boolean), live = new Set();
    for (const member of linked) for (const value of Array.isArray(member.data.servers) ? member.data.servers : []) {
      const liveId = String(value).split(':')[0];
      if (!/^\d{1,9}$/.test(liveId)) throw new Error('Linked account has an invalid server entry.');
      const s = readJson(`servers/${liveId}/server.json`, true);
      if (s && !s.adminServer && (ids.includes(s.accountId) || (typeof s.allowedAccounts === 'string' && s.allowedAccounts.split(',').some(x => ids.includes(x))))) live.add(liveId);
    }
    if ([...live].sort((a,b) => Number(a)-Number(b)).slice(0, freeCount).includes(id)) billing.valid = true;
    } catch (_) { infoUncertain = true; }
  }
  let infoCode = null;
  if (!listed) infoCode = 'not_listed';
  else if (String(entry).includes(':freed')) {
    const owned = server && (server.accountId === account.accountId || isAllowed(server, account.accountId));
    infoCode = owned ? (trash ? 103 : (!billing.valid && billing.parsed && config.mode === 'provider' ? 105 : null)) : (trash ? 100 : 104);
  } else if (!server) infoCode = trash ? 100 : 101;
  else if (server.staffClone && !(account.adminAccess === true && isAllowed(server, account.accountId))) infoCode = 'not_listed';
  else if (server.accountId && server.accountId !== account.accountId && !isAllowed(server, account.accountId)) infoCode = 102;
  else if (!server.staffClone && !billing.valid && billing.parsed) infoCode = 106;
  if (config.mode === 'solo' && fs.readdirSync('servers').length === 0 && String(config.idOffset) === id) infoUncertain = true;
  if (infoUncertain) infoCode = 'unknown';
  // Direct /server/:id uses the token check and substring allowedAccounts,
  // unlike the exact-token allowedAccounts check in /info/servers.
  let directAccess = null;
  if (server) directAccess = server.staffClone === true && account.adminAccess !== true ? false : config.mode === 'solo' ? true :
    (typeof account.token === 'string' && (server.accountId == account.accountId || (server.allowedAccounts !== undefined && String(server.allowedAccounts).includes(account.accountId))));
  const result = { id, account: accountName, created: !!server, info: { code: infoCode, listed, billing: infoUncertain ? null : { ...billing } }, directAccess, creation: null,
    caveats: ['Snapshot only: account, slot, capacity and Stripe data can change before a customer request.', 'Direct access describes authorization assuming a successful login; the route may still fail while loading server data.'] };
  // Supplemental read-only evidence does not participate in route decisions.
  try { result.ownershipEvidence = decide('ownershipEvidence', { id }); }
  catch (_) { result.ownershipEvidence = { complete:false, error:'Ownership evidence unavailable.' }; }
  // Model an authenticated request to the selected login; its secret is not returned.
  function creationResult(decision) {
    return { outcome: decision.status === 502 ? 'unknown' : 'blocked',
      status: decision.status, message: decision.body.msg };
  }
  const authDecision = decide('auth', { token: account.token, account, mode: config.mode });
  if (authDecision.outcome !== 'continue') { result.creation = creationResult(authDecision); return result; }
  // The route checks the subdomain label before the slot/ownership branches; mirror that order.
  if (!inputs || inputs.name === undefined) {
    const knownSlot = decide('slot', { id, exists: !!server });
    if (knownSlot.outcome !== 'continue') { result.creation = creationResult(knownSlot); return result; }
    const knownOwner = decide('ownership', { account, id });
    if (knownOwner.outcome !== 'continue') { result.creation = creationResult(knownOwner); return result; }
    result.creation = { outcome: 'unknown', message: 'A proposed subdomain is required to assess creation.', missingInputs: ['name'] };
    return result;
  }
  const subdomainDecision = decide('subdomain', { name: inputs.name });
  if (subdomainDecision.outcome !== 'continue') { result.creation = creationResult(subdomainDecision); return result; }
  const slotDecision = decide('slot', { id, exists: !!server });
  if (slotDecision.outcome !== 'continue') { result.creation = creationResult(slotDecision); return result; }
  const ownerDecision = decide('ownership', { account, id });
  if (ownerDecision.outcome !== 'continue') { result.creation = creationResult(ownerDecision); return result; }
  let folders, count, full;
  try {
    for (const value of account.servers) if (!/^\d{1,9}(?::freed)?$/.test(String(value))) throw new Error('Invalid server entry');
    full = decide('fullCount', { account, exists }).full;
    folders = fs.readdirSync('servers');
    count = decide('nodeCount', { folders, exists }).count;
  } catch (_) { result.creation = { outcome: 'unknown', message: 'Capacity or account slot evidence unavailable.' }; return result; }
  const capacityDecision = decide('capacity', { mode: config.mode, account, max: config.maxServers, count });
  const branch = capacityDecision.outcome;
  const beforeStripe = JSON.stringify({ account, target: server, folders: folders.slice().sort(), count, full });
  if (branch === 'blocked') { result.creation = creationResult(capacityDecision); return result; }
  let subs = null, stripeDecision = null;
  if (branch === 'stripe') {
    try {
      let customers, customerError;
      try { customers = await listStripe(stripe.customers, { limit: 100, email: account.email }); } catch (error) { customerError = error; }
      const customersDecision = decide('customers', { error: customerError, customers });
      if (customersDecision.outcome !== 'continue') stripeDecision = customersDecision;
      else {
        let subscriptions, subscriptionError;
        try { subscriptions = await listStripe(stripe.subscriptions, { customer: customersDecision.customerId, limit: 100 }); } catch (error) { subscriptionError = error; }
        const subscriptionDecision = decide('subscriptions', { error: subscriptionError, subscriptions, account, full });
        subs = subscriptionDecision.subs;
        if (subscriptionDecision.outcome !== 'continue') stripeDecision = subscriptionDecision;
      }
    } catch (_) {
      result.creation = { outcome: 'unknown', message: 'Subscription evidence could not be evaluated.' }; return result;
    }
  }
  const afterAccount = readJson(path.join('accounts', accountName + '.json'));
  const afterFolders = fs.readdirSync('servers');
  for (const value of afterAccount.servers || []) if (!/^\d{1,9}(?::freed)?$/.test(String(value))) throw new Error('Account changed during survey.');
  const afterCount = decide('nodeCount', { folders: afterFolders, exists }).count;
  const afterFull = decide('fullCount', { account: afterAccount, exists }).full;
  if (beforeStripe !== JSON.stringify({ account: afterAccount, target: readJson(targetPath, true), folders: afterFolders.slice().sort(), count: afterCount, full: afterFull })) {
    result.created = null; result.info = { code: 'unknown', listed: null, billing: null }; result.directAccess = null;
    result.creation = { outcome: 'unknown', message: 'Evidence changed during the survey; retry.' }; return result;
  }
  if (stripeDecision) { result.creation = creationResult(stripeDecision); return result; }
  const missing = ['software','version','name'].filter(key => inputs[key] === undefined);
  const inputDecision = decide('inputs', { branch, username: accountName, body: inputs });
  if (missing.length) result.creation = { outcome: 'unknown', message: 'Creation parameters not supplied.', missingInputs: missing, branch, subscriptions: subs };
  else if (!inputDecision.writeServer) result.creation = { outcome: 'not_created', message: 'The creation route skips writing server.json for these inputs, but may still report success.', branch };
  else result.creation = { outcome: 'eligible', branch, subscriptions: subs };
  return result;
}
module.exports = { isAllowed, survey };
