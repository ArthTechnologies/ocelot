const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const source = fs.readFileSync(require('node:path').join(__dirname, '../src/lib/components/ui/ReadinessList.svelte'), 'utf8');
const moduleScript = source.match(/<script context="module" lang="ts">([\s\S]*?)<\/script>/)[1].replace(/import[^;]+;/, '');
const sandbox = { exports: {} };
vm.runInNewContext(ts.transpileModule(moduleScript, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, sandbox);
const { buildRows } = sandbox.exports;
function status(variant, geyser = 'unknown', software = 'paper') {
  return buildRows({ software, version: '26.3', jars: [`${software}-26.3-${variant}.jar`], addons: [], geyser })[1].status;
}
test('experimental Paper without observations shows Geyser notready', () => {
  assert.equal(status('beta'), 'notready');
  assert.equal(status('alpha'), 'notready');
});
test('stable or absent Paper jars and other software keep unknown', () => {
  assert.equal(status('release'), 'unknown');
  assert.equal(status('', 'unknown'), 'unknown');
  assert.equal(status('beta', 'unknown', 'spigot'), 'unknown');
});
test('an observed verdict overrides the experimental fallback', () => {
  assert.equal(status('beta', 'ready'), 'ready');
  assert.equal(status('beta', 'notready'), 'notready');
});
