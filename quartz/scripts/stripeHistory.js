// Complete Stripe history for one person. Stripe makes a new customer for each
// new checkout, so one billing email usually maps to several customers, each
// with its own subscriptions. Looking at one customer (the first match, or the
// id cached on the account) shows only a slice of what they've paid for.

const { subscriptionPeriodEnd } = require("./subscriptionPeriod.js");
const MAX_PAGES = 10; // 100 per page; a safety bound, reported when hit

async function listAll(fetchPage) {
  const items = [];
  let startingAfter;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await fetchPage(startingAfter);
    items.push(...res.data);
    if (!res.has_more || res.data.length === 0) return { items, truncated: false };
    startingAfter = res.data[res.data.length - 1].id;
  }
  return { items, truncated: true };
}

function shapeSubscription(sub, customerId) {
  return {
    id: sub.id,
    customerId,
    status: sub.status,
    created: sub.created,
    currentPeriodStart: sub.current_period_start,
    currentPeriodEnd: subscriptionPeriodEnd(sub),
    cancelAtPeriodEnd: sub.cancel_at_period_end,
    cancelAt: sub.cancel_at,
    canceledAt: sub.canceled_at,
    endedAt: sub.ended_at,
    cancellationReason:
      sub.cancellation_details?.comment || sub.cancellation_details?.feedback || null,
    items: (sub.items?.data || []).map((item) => ({
      priceId: item.price?.id || null,
      productId: item.price?.product || null,
      quantity: item.quantity,
      interval: item.price?.recurring?.interval || null,
      intervalCount: item.price?.recurring?.interval_count || null,
      unitAmount: item.price?.unit_amount ?? null,
      currency: item.price?.currency || null,
    })),
  };
}

// customerIds: ids known up front (an explicit id, one cached on the account).
// email: every Stripe customer with this email is included too.
function createStripeHistory(stripe) {
  async function collect({ email, customerIds = [] }) {
    const customers = new Map();
    const notes = [];
    let truncated = false;

    if (email) {
      const found = await listAll((after) =>
        stripe.customers.list({ email, limit: 100, ...(after ? { starting_after: after } : {}) })
      );
      truncated = truncated || found.truncated;
      for (const c of found.items) customers.set(c.id, c);
    }
    for (const id of customerIds.filter(Boolean)) {
      if (customers.has(id)) continue;
      try {
        customers.set(id, await stripe.customers.retrieve(id));
      } catch (err) {
        notes.push(`Could not retrieve ${id}: ${err.message}`);
      }
    }

    const result = [];
    for (const customer of customers.values()) {
      const subs = await listAll((after) =>
        stripe.subscriptions.list({
          customer: customer.id, status: "all", limit: 100,
          ...(after ? { starting_after: after } : {}),
        })
      );
      truncated = truncated || subs.truncated;
      result.push({
        customerId: customer.id,
        email: customer.deleted ? null : customer.email || null,
        created: customer.created || null,
        deleted: !!customer.deleted,
        subscriptions: subs.items
          .map((s) => shapeSubscription(s, customer.id))
          .sort((a, b) => a.created - b.created),
      });
    }
    result.sort((a, b) => (a.created || 0) - (b.created || 0));
    return { customers: result, truncated, notes };
  }
  return { collect };
}

module.exports = { createStripeHistory };
