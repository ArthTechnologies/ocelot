// Stripe's Basil API exposes billing periods on subscription items. Older API
// versions return the subscription-level value. For mixed intervals use the
// earliest item end, matching Stripe's legacy representation; keep null when
// the data is incomplete so callers do not invent an expiry date.
function subscriptionPeriodEnd(subscription) {
  if (!subscription || typeof subscription !== 'object') return null;
  if (Number.isFinite(subscription.current_period_end) && subscription.current_period_end > 0)
    return subscription.current_period_end;
  const items = subscription.items;
  if (!items || items.has_more || !Array.isArray(items.data) || items.data.length === 0) return null;
  const ends = items.data.map(item => item && item.current_period_end);
  if (ends.some(end => !Number.isFinite(end) || end <= 0)) return null;
  return Math.min(...ends);
}
module.exports = { subscriptionPeriodEnd };
