const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const svelte = require('svelte/compiler');
const source = fs.readFileSync(path.join(__dirname, '../src/routes/(login)/billing/+page.svelte'), 'utf8');
const logic = source.slice(source.indexOf('  // ---- Cancel subscription ----'), source.indexOf('  // ---- Upgrade / downgrade plan'));
const markup = source.slice(source.indexOf('{#if showCancelModal && cancelTarget}'), source.indexOf('<!-- Upgrade / Downgrade Plan Modal -->'));
const names = ['CreditCard', 'Wrench', 'Clock', 'MessagesSquare', 'Zap', 'ClipboardList', 'CheckCircle2', 'X', 'ShieldAlert', 'AlertCircle', 'XCircle', 'Loader2', 'Ban'];
function compile(source) {
  const sandbox = { module: { exports: {} }, exports: {}, require };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(svelte.compile(source, { generate: 'ssr', format: 'cjs' }).js.code, sandbox);
  return sandbox.module.exports.default;
}
const Icon = compile('<svg aria-hidden="true"></svg>');
const props = ['showCancelModal', 'cancelTarget', 'cancelSubmitting', 'cancelError', 'selectedCancelReasons', 'cancelReasons'];
const Modal = compile('<script>' + [...props, ...names].map(name => `export let ${name};`).join('\n') +
  'const closeCancelModal = () => {}; const toggleCancelReason = () => {}; const confirmCancel = () => {}; const formatCurrency = () => "$5.99"; const formatDate = () => "date";</script>' + markup);
const expected = ['Too expensive', 'Too many issues', 'Taking a break', 'Bad/slow support', 'Missing features', 'Something else'];
const subscription = { id: 'sub_owned', name: 'basic', price: 599, currency: 'usd', interval: 'month' };
function fixture(fetch = async () => ({ ok: false, json: async () => ({ msg: 'Retry' }) })) {
  const sandbox = { module: { exports: {} }, exports: {}, fetch, apiurl: 'https://node.example/',
    localStorage: { getItem: () => 'test' }, alert() {}, loadBilling() {}, invoiceHistory: {}, upcomingInvoices: {}, console,
    ...Object.fromEntries(names.map(name => [name, Icon])) };
  sandbox.exports = sandbox.module.exports;
  const expose = '\nexport { openCancelModal, closeCancelModal, toggleCancelReason, confirmCancel }; export const state = () => ({ ' + props.join(', ') + ' });';
  vm.runInNewContext(ts.transpileModule(logic + expose, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, sandbox);
  const page = sandbox.module.exports;
  const render = () => Modal.render({ ...page.state(), ...Object.fromEntries(names.map(name => [name, Icon])) }).html;
  return { page, render };
}
function cancelButton(html) { return html.match(/<button class="danger-btn"[^>]*>/)[0]; }

test('reason cards require a selection, toggle off, and reset when the modal is reopened', async () => {
  let calls = 0;
  const { page, render } = fixture(async () => { calls++; });
  page.openCancelModal(subscription);
  assert.deepEqual(JSON.parse(JSON.stringify(page.state().cancelReasons.map(reason => reason.label))), expected);
  assert.match(cancelButton(render()), / disabled/);
  await page.confirmCancel();
  assert.equal(calls, 0, 'zero reasons cannot submit even through the handler');
  page.toggleCancelReason('Too expensive');
  assert.doesNotMatch(cancelButton(render()), / disabled/);
  assert.match(render(), /aria-pressed="true"/);
  page.toggleCancelReason('Too expensive');
  assert.match(cancelButton(render()), / disabled/);
  page.toggleCancelReason('Taking a break');
  page.closeCancelModal();
  page.openCancelModal(subscription);
  assert.equal(page.state().selectedCancelReasons.length, 0);
  assert.match(cancelButton(render()), / disabled/);
});

test('multiple cards submit a comma-joined reason and cannot change or submit twice while pending', async () => {
  const calls = [];
  let finish;
  const { page, render } = fixture((url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return new Promise(resolve => { finish = () => resolve({ ok: false, json: async () => ({ msg: 'Retry' }) }); });
  });
  page.openCancelModal(subscription);
  page.toggleCancelReason('Too expensive');
  page.toggleCancelReason('Too many issues');
  const pending = page.confirmCancel();
  assert.deepEqual(calls, [{ url: 'https://node.example/info/billing/cancel', body: {
    subscriptionId: 'sub_owned', reason: 'Too expensive, Too many issues' } }]);
  assert.match(cancelButton(render()), / disabled/);
  page.toggleCancelReason('Taking a break');
  assert.equal(page.state().selectedCancelReasons.length, 2);
  await page.confirmCancel();
  assert.equal(calls.length, 1);
  finish(); await pending;
  assert.doesNotMatch(cancelButton(render()), / disabled/);
});
