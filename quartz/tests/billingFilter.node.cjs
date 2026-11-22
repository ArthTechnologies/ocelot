const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
test('subscription filter defaults to available statuses and preserves user choice', async () => {
 const {defaultSubscriptionFilter:f} = await import(pathToFileURL(path.join(__dirname,'../../observer/src/lib/scripts/billingFilter.mjs')));
 assert.equal(f([{status:'active'}],false,'active'),'active');
 assert.equal(f([{status:'trialing'}],false,'active'),'active');
 assert.equal(f([{status:'incomplete_expired'}],false,'active'),'all');
 assert.equal(f([],false,'active'),'all');
 assert.equal(f([{status:'active'}],true,'all'),'all');
 assert.equal(f([],true,'active'),'active');
 assert.equal(f(undefined,false,'active'),'active');
});
