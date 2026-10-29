const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const svelte = require('svelte/compiler');
const source = fs.readFileSync(path.join(__dirname, '../src/routes/(login)/billing/+page.svelte'), 'utf8');
const logic = source.slice(source.indexOf('  // ---- Stripe portal confirmation ----'), source.indexOf('  // ---- Cancel subscription ----'));
const markup = source.slice(source.indexOf('{#if showPortalModal}'), source.indexOf('<!-- Cancel Subscription Modal -->'));
function compile(src) {
  const sandbox = { module: { exports: {} }, exports: {}, require };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(svelte.compile(src, { generate: 'ssr', format: 'cjs' }).js.code, sandbox);
  return sandbox.module.exports.default;
}
const Icon = compile('<svg aria-hidden="true"></svg>');
const Modal = compile('<script>export let showPortalModal; export let X; const closePortalModal = () => {}; const confirmPortal = () => {};</script>' + markup);
function fixture() {
  const opened = [];
  const sandbox = { module: { exports: {} }, exports: {}, customerPortalLink: 'https://billing.stripe.com/p/login/abc', email: 'a@b.c',
    window: { open: (...args) => opened.push(args) } };
  sandbox.exports = sandbox.module.exports;
  const expose = '\nexport { openPortalModal, closePortalModal, confirmPortal }; export const open = () => showPortalModal;';
  vm.runInNewContext(ts.transpileModule(logic + expose, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, sandbox);
  return { page: sandbox.module.exports, opened };
}

test('clicking Stripe Portal shows the confirm modal and does not navigate', () => {
  const { page, opened } = fixture();
  let prevented = false;
  page.openPortalModal({ preventDefault() { prevented = true; } });
  assert.ok(prevented);
  assert.equal(page.open(), true);
  assert.equal(opened.length, 0);
  const html = Modal.render({ showPortalModal: true, X: Icon }).html;
  assert.match(html, /Are you sure\?/);
  assert.match(html, /only go to the stripe portal if you are experiencing a bug on this page/);
  assert.equal(Modal.render({ showPortalModal: false, X: Icon }).html.includes('Are you sure?'), false);
});

test('canceling closes the modal without navigating', () => {
  const { page, opened } = fixture();
  page.openPortalModal({ preventDefault() {} });
  page.closePortalModal();
  assert.equal(page.open(), false);
  assert.equal(opened.length, 0);
});

test('confirming opens the portal with prefilled email in a new tab, noopener', () => {
  const { page, opened } = fixture();
  page.openPortalModal({ preventDefault() {} });
  page.confirmPortal();
  assert.equal(page.open(), false);
  assert.deepEqual(opened, [['https://billing.stripe.com/p/login/abc?prefilled_email=a@b.c', '_blank', 'noopener,noreferrer']]);
});

test('the Manage link is intercepted and uses the Stripe Portal label', () => {
  assert.match(source, /id="manage"[\s\S]*?on:click=\{openPortalModal\}/);
  const tr = fs.readFileSync(path.join(__dirname, '../src/lib/scripts/translations.ts'), 'utf8');
  assert.match(tr, /"button\.manage": "Stripe Portal"/);
  assert.match(tr, /"button\.manage": "Portal de Stripe"/);
});
