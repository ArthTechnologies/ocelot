const { test } = require('node:test');
const assert = require('node:assert/strict');
const Stripe = require('stripe-modern');

test('modern subscription requests use the flexible API version', async () => {
  const requests = [];
  const client = {
    getClientName: () => 'test',
    makeRequest: async (host, port, path, method, headers, body) => {
      requests.push({ path, method, headers, body });
      return { getHeaders: () => ({}), getStatusCode: () => 200,
        toJSON: async () => ({ id: 'sub_test', status: 'active', items: { data: [] } }) };
    },
  };
  const stripe = Stripe('sk_test_placeholder', { apiVersion: '2025-06-30.basil', httpClient: client, maxNetworkRetries: 0 });
  await stripe.subscriptions.retrieve('sub_test');
  await stripe.subscriptions.update('sub_test', { cancel_at_period_end: true });
  assert.equal(requests.length, 2);
  for (const request of requests) assert.equal(request.headers['Stripe-Version'], '2025-06-30.basil');
  assert.equal(requests[1].method, 'POST');
  assert.match(requests[1].body, /cancel_at_period_end=true/);
});
