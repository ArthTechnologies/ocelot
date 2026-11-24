// Creation is staged because the route writes capacity data before Stripe,
// and Stripe callbacks run later. This function makes decisions only; callers
// retain their existing reads, writes, callbacks and error handling.
function decide(stage, c) {
  switch (stage) {
    case 'ownershipEvidence':
      return require('./ownershipRecordSearch.js').searchSlot(c.id);
    case 'auth':
      return c.token === c.account.token || c.mode === 'solo'
        ? { outcome: 'continue' }
        : { outcome: 'blocked', status: 401, body: { success: false, msg: 'Invalid credentials.' } };
    case 'slot':
      return !c.exists ? { outcome: 'continue' }
        : { outcome: 'blocked', status: 401, body: { success: false, msg: `There's already a server using (ID: ${c.id}). Contact support if you think this is a mistake.` } };
    case 'ownership':
      return JSON.stringify(c.account.servers).includes(c.id) ? { outcome: 'continue' }
        : { outcome: 'blocked', status: 401, body: { success: false, msg: `You don't own (ID: ${c.id}).` } };
    case 'fullCount': {
      let full = 0;
      for (let i in c.account.servers) if (c.account.servers[i] != undefined && c.exists(`servers/${c.account.servers[i]}/server.json`)) full++;
      return { full };
    }
    case 'groupFullCount': {
      const accountIds = c.members.map(member => member.accountId).filter(Boolean);
      const live = new Set();
      for (const member of c.members) for (const entry of member.servers || []) {
        const id = String(entry);
        if (!/^\d+$/.test(id) || !c.exists(`servers/${id}/server.json`)) continue;
        const server = c.read(`servers/${id}/server.json`);
        if (accountIds.includes(server.accountId) || c.allowed(server).some(value => accountIds.includes(value))) live.add(id);
      }
      return { full: live.size };
    }
    case 'nodeCount': {
      let count = 0;
      // Preserve the route's index-based count, including sparse folder names.
      for (let i = 0; i < c.folders.length; i++) if (c.exists(`servers/${i}/server.json`)) count++;
      return { count };
    }
    case 'capacity':
      if ((c.mode === 'solo' || (c.account.servers.length == c.account.freeServers && c.account.freeServers > 0)) &&
          (c.max > c.count || c.max == undefined || c.count == undefined)) return { outcome: 'free' };
      if (c.max < c.count) return { outcome: 'blocked', status: 400, body: { success: false, msg: 'Maximum servers reached.' } };
      return { outcome: 'stripe' };
    case 'customers':
      if (c.error) return { outcome: 'blocked', status: 502, body: { success: false, msg: 'Could not verify subscription. Please try again.' } };
      if (c.customers.data.length > 0) return { outcome: 'continue', customerId: c.customers.data[0].id };
      return { outcome: 'blocked', status: 200, body: { success: false, msg: 'You need to subscribe first.', subscriptions: 0, isCustomer: false } };
    case 'subscriptions': {
      if (c.error) return { outcome: 'blocked', status: 502, body: { success: false, msg: 'Could not verify subscription. Please try again.' } };
      let subs = 0, planId = '';
      for (let i in c.subscriptions.data) {
        const subscription = c.subscriptions.data[i];
        if (!subscription || (subscription.status !== 'active' && subscription.status !== 'trialing')) continue;
        if (c.beforePlan) c.beforePlan();
        if (c.logPlan) c.logPlan(subscription.plan);
        planId = subscription.plan?.product || '';
        subs++;
      }
      let free = 0;
      if (c.account.freeServers != undefined) free = parseInt(c.account.freeServers);
      if (subs + free > c.full) return { outcome: 'continue', subs, planId, free };
      return { outcome: 'blocked', status: 200, body: { success: false, msg: 'If you want another server, please make a new subscription.', subscriptions: subs, isCustomer: true }, subs, planId, free };
    }
    case 'inputs':
      return { outcome: 'continue', writeServer: (c.branch !== 'stripe' || c.username !== 'noemail') &&
        c.body.software !== 'undefined' && c.body.version !== 'undefined' && c.body.name !== 'undefined' };
    default: throw new Error('Unknown creation decision stage');
  }
}
module.exports = { decide };
