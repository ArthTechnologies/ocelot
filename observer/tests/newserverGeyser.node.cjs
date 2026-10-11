const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const svelte = require('svelte/compiler');
const { createRequire } = require('node:module');
const pagePath = path.join(__dirname, '../src/routes/(login)/newserver/+page.svelte');
const source = fs.readFileSync(pagePath, 'utf8');
const transpile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
function loadTs(source, deps = {}) {
  const sandbox = { module: { exports: {} }, exports: {}, ...deps };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(transpile(source), sandbox);
  return sandbox.module.exports;
}
const translations = loadTs(fs.readFileSync(path.join(__dirname, '../src/lib/scripts/translations.ts'), 'utf8')).default;
const i18n = loadTs(fs.readFileSync(path.join(__dirname, '../src/lib/scripts/i18n.ts'), 'utf8'), {
  require: name => name === './translations' ? { default: translations } : name === '$app/environment' ? { browser: false } : require(name),
});
function component(source) {
  const code = svelte.compile(source, { generate: 'ssr', format: 'cjs' }).js.code;
  const sandbox = { module: { exports: {} }, exports: {}, require: createRequire(pagePath) };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(code, sandbox);
  return sandbox.module.exports.default;
}
const chipMarkup = source.match(/<div class="flex-\[2\][\s\S]*?<\/div>/)[0];
const Chip = component('<script>export let isPaper; export let showGeyserBar; export let geyserCompatibility; export let version; export let t; export let Check; export let X; export let HelpCircle;</script>' + chipMarkup);
const icons = Object.fromEntries(['Check', 'X', 'HelpCircle'].map(name => [name, component(`<svg data-icon="${name}"></svg>`)]));
function render(paper, latest, status, language = 'en-US') {
  i18n.locale.set(language);
  return Chip.render({ isPaper: paper, showGeyserBar: paper && latest, geyserCompatibility: status,
    version: latest ? '26.3 Beta' : '1.21.1', t: i18n.t, ...icons }).html;
}
function assertIcon(html, icon) {
  assert.match(html, new RegExp(`data-icon="${icon}"`));
  assert.equal((html.match(/data-icon=/g) || []).length, 1);
  assert.match(html, /Geyser crossplay/);
}
test('non-Paper preserves the existing X regardless of compatibility', () => assertIcon(render(false, false, 'ready'), 'X'));
test('Paper ready shows Check on latest and older versions', () => {
  assertIcon(render(true, true, 'ready'), 'Check');
  assertIcon(render(true, false, 'ready'), 'Check');
});
test('latest Paper notready shows the translated version message', () => {
  const html = render(true, true, 'notready');
  assert.match(html, /Geyser isn't ready for 26\.3 yet/);
  assert.doesNotMatch(html, /data-icon=/);
  assert.match(render(true, true, 'notready', 'es-ES'), /Geyser aún no está listo para 26\.3/);
});
test('older Paper notready preserves X', () => assertIcon(render(true, false, 'notready'), 'X'));
test('latest Paper unknown shows the same version message', () => {
  assert.match(render(true, true, 'unknown'), /Geyser isn't ready for 26\.3 yet/);
});
test('older Paper unknown shows the neutral HelpCircle', () => assertIcon(render(true, false, 'unknown'), 'HelpCircle'));

function lookup(fetch) {
  const source = fs.readFileSync(path.join(__dirname, '../src/lib/components/ui/ReadinessList.svelte'), 'utf8');
  const script = source.match(/<script context="module" lang="ts">([\s\S]*?)<\/script>/)[1].replace(/import[^;]+;/, '');
  return loadTs(script, { fetch, apiurl: 'https://node.example/' }).geyserStatus;
}
function selection(geyserStatus) {
  const fn = source.match(/  async function updateGeyserStatus[\s\S]*?\n  }/)[0];
  return loadTs('let geyserRequest = 0; let geyserCompatibility = "unknown";\n' + fn +
    '\nexport { updateGeyserStatus }; export const status = () => geyserCompatibility;', { geyserStatus });
}
test('the page reuses the lookup for Paper, skips other software and handles null builds/fetch failures as unknown', async () => {
  const urls = [];
  const page = selection(lookup(async url => { urls.push(url); return { json: async () => ({ build: null, status: 'unknown' }) }; }));
  await page.updateGeyserStatus(true, '26.3');
  assert.equal(urls[0], 'https://node.example/info/geyser?software=paper&version=26.3');
  assert.equal(page.status(), 'unknown');
  await page.updateGeyserStatus(false, '26.3');
  assert.equal(urls.length, 1);
  const failed = selection(lookup(async () => { throw new Error('offline'); }));
  await failed.updateGeyserStatus(true, '26.3');
  assert.equal(failed.status(), 'unknown');
});
test('slow responses cannot overwrite a newer version or non-Paper selection', async () => {
  const pending = [];
  const page = selection(lookup(url => new Promise(resolve => pending.push(resolve))));
  const older = page.updateGeyserStatus(true, '1.21.1');
  const latest = page.updateGeyserStatus(true, '26.3');
  pending[1]({ json: async () => ({ status: 'notready' }) }); await latest;
  pending[0]({ json: async () => ({ status: 'ready' }) }); await older;
  assert.equal(page.status(), 'notready');
  const stale = page.updateGeyserStatus(true, '26.3');
  await page.updateGeyserStatus(false, '26.3');
  pending[2]({ json: async () => ({ status: 'ready' }) }); await stale;
  assert.equal(page.status(), 'unknown');
});
