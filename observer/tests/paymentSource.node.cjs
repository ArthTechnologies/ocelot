const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.join(__dirname, '../src/routes/(login)');
const success = fs.readFileSync(path.join(root, 'subscription-success/+page.svelte'), 'utf8');
const creation = fs.readFileSync(path.join(root, 'newserver/+page.svelte'), 'utf8');
const compile = code => ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;

async function completeSubscription(fail) {
  const requests = [], redirects = [];
  const logic = success.slice(success.indexOf('  onMount('), success.indexOf('\n</script>'));
  const ctx = {
    localStorage: { getItem: () => '42' }, apiurl: 'https://node/',
    onMount: callback => callback(), goto: url => redirects.push(url),
    fetch: (url, options) => { requests.push({url, options}); return fail ? Promise.reject(new Error('offline')) : Promise.resolve({json: () => Promise.resolve({msg:'Success'})}); }
  };
  vm.runInNewContext(compile(logic), ctx);
  await new Promise(resolve => setImmediate(resolve));
  return { requests, redirects };
}

function sourceDecision(referrer, campaign = 'autumn') {
  const start = creation.indexOf('    if (params.get("fromSubscription") === "true")');
  const end = creation.indexOf('\n    if (document.location.href', start);
  const requests = [];
  const values = { referrer, campaign_name: campaign, email: 'billing@example.test', accountId: 'acc_test' };
  const ctx = { params: new URLSearchParams('fromSubscription=true'), localStorage: { getItem: key => values[key] ?? null, setItem: (key, value) => {values[key] = value;} }, SITE_URL: 'https://site', showSourceModal: false, console,
    fetch: (url, opts) => { requests.push({url, body: JSON.parse(opts.body)}); return Promise.resolve(); } };
  vm.runInNewContext(compile(creation.slice(start, end)), ctx);
  const handlerStart = creation.indexOf('  function handleSourceModalSubmit(');
  const handlerEnd = creation.indexOf('\n  function send()', handlerStart);
  vm.runInNewContext(compile(creation.slice(handlerStart, handlerEnd)), ctx);
  return {ctx, requests};
}

test('subscription success and failed claims redirect without sending a payment event', async () => {
  for (const fail of [false, true]) {
    const {requests, redirects} = await completeSubscription(fail);
    assert.deepEqual(redirects, ['/newserver?fromSubscription=true']);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://node/server/claim/42');
  }
});

test('known non-Google source sends one payment event with campaign', () => {
  const {ctx, requests} = sourceDecision('geysermc');
  assert.equal(ctx.showSourceModal, false);
  assert.deepEqual(requests, [{url:'https://site/api/analytics/payment', body:{referrer:'geysermc', campaign:'autumn', billingEmail:'billing@example.test', accountId:'acc_test'}}]);
});

test('Google and unknown sources wait for popup answer and attribute exactly one event', () => {
  for (const referrer of ['google', 'unknown', null]) {
    const {ctx, requests} = sourceDecision(referrer);
    assert.equal(ctx.showSourceModal, true);
    assert.equal(requests.length, 0);
    ctx.handleSourceModalSubmit({detail:{source:'youtube', youtuberName:'Creator'}});
    assert.equal(ctx.showSourceModal, false);
    assert.deepEqual(requests, [{url:'https://site/api/analytics/payment', body:{referrer:'youtube:Creator', campaign:'autumn', billingEmail:'billing@example.test', accountId:'acc_test'}}]);
  }
});

test('other popup answer retains its explanation and default campaign', () => {
  const {ctx, requests} = sourceDecision('google', null);
  ctx.handleSourceModalSubmit({detail:{source:'other', other:'a friend'}});
  assert.deepEqual(requests[0].body, {referrer:'other:a friend', campaign:'unknown', billingEmail:'billing@example.test', accountId:'acc_test'});
});
