export function defaultSubscriptionFilter(subscriptions, chosen, current) {
  if (chosen || !Array.isArray(subscriptions)) return current;
  return subscriptions.some(s => s.status === 'active' || s.status === 'trialing' || s.status === 'paused') ? 'active' : 'all';
}
