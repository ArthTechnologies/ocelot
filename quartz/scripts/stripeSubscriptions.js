// Collect complete Stripe results; incomplete evidence must not authorize a
// restore or cause a paid server to be moved to storage.
async function listAll(resource, params) {
  const data = [];
  let after;
  for (let page = 0; page < 100; page++) {
    const result = await new Promise((resolve, reject) => {
      const result = resource.list({ ...params, limit: 100, ...(after ? { starting_after: after } : {}) },
        (error, value) => error ? reject(error) : resolve(value));
      if (result && typeof result.then === 'function') result.then(resolve, reject);
    });
    if (!result || !Array.isArray(result.data)) throw new Error('Invalid Stripe response');
    data.push(...result.data);
    if (!result.has_more) return data;
    const next = result.data[result.data.length - 1]?.id;
    if (!next || next === after) throw new Error('Incomplete Stripe response');
    after = next;
  }
  throw new Error('Stripe pagination limit reached');
}
async function collect(stripe, emails, customerIds = []) {
  const ids = new Set(customerIds.filter(Boolean));
  const normalizedEmails = new Set(emails.filter(e => typeof e === 'string' && e.trim()).map(e => e.trim().toLowerCase()));
  if (!ids.size && !normalizedEmails.size) throw new Error('Billing identity is missing');
  for (const email of normalizedEmails) {
    for (const customer of await listAll(stripe.customers, { email })) {
      if (customer.id) ids.add(customer.id);
    }
  }
  const subs = new Map();
  for (const customer of ids) {
    for (const sub of await listAll(stripe.subscriptions, { customer, status: 'all' })) {
      if (!sub.id) throw new Error('Stripe subscription has no id');
      subs.set(sub.id, sub);
    }
  }
  return { customerIds: [...ids], subscriptions: [...subs.values()] };
}
module.exports = { listAll, collect };
