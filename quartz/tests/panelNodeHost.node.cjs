const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Load only the two helpers from utils.js without pulling Stripe/etc.
const src = fs.readFileSync(path.join(__dirname, '../scripts/utils.js'), 'utf8');
const match = src.match(/function panelApexDomain[\s\S]*?function panelNodeHost[\s\S]*?\n\}/);
assert.ok(match, 'panel helpers missing from utils.js');
const sandbox = {};
vm.runInNewContext(match[0] + '\nthis.panelApexDomain = panelApexDomain;\nthis.panelNodeHost = panelNodeHost;', sandbox);

test('panelApexDomain strips region labels', () => {
  assert.equal(sandbox.panelApexDomain('eu-de-1.arthmc.xyz'), 'arthmc.xyz');
  assert.equal(sandbox.panelApexDomain('arthmc.xyz'), 'arthmc.xyz');
  assert.equal(sandbox.panelApexDomain(''), 'arthmc.xyz');
});

test('panelNodeHost builds resolvable panel hosts', () => {
  assert.equal(sandbox.panelNodeHost('eu-germany-1', 'eu-de-1.arthmc.xyz'), 'eu-germany-1.arthmc.xyz');
  assert.equal(sandbox.panelNodeHost('us-dallas-1', 'arthmc.xyz'), 'us-dallas-1.arthmc.xyz');
  assert.equal(sandbox.panelNodeHost('eu-germany-1.arthmc.xyz', 'eu-de-1.arthmc.xyz'), 'eu-germany-1.arthmc.xyz');
  assert.equal(sandbox.panelNodeHost('eu-germany-1.eu-de-1', 'arthmc.xyz'), 'eu-germany-1.arthmc.xyz');
});
