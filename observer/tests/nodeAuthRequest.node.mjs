import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nodeAuthRequest, nodeName, NodeUnavailableError, resetFailureMessage } from '../src/lib/scripts/nodeAuthRequest.js';
const base = 'https://us-dallas-3.arthmc.xyz/';
async function withFetch(mock, fn) { const old = globalThis.fetch; globalThis.fetch = mock; try { await fn(); } finally { globalThis.fetch = old; } }
const response = (status, data) => ({ status, json: async () => data });
test('node name is derived from selected URL without query or credentials', () => {
  assert.equal(nodeName(base), 'US Dallas 3');
  assert.equal(nodeName('bad'), 'The selected node');
});
test('network rejection reports the selected node without leaking request data', async () => {
  await withFetch(async () => { throw Error('private'); }, async () => {
    await assert.rejects(nodeAuthRequest(base, 'signin?email=secret', { body:'password' }), error => {
      assert.ok(error instanceof NodeUnavailableError); assert.equal(error.message,'US Dallas 3 cannot be reached and may be down'); assert.doesNotMatch(error.message,/secret|password|private/); return true;
    });
  });
});
test('timeout aborts the original request', async () => {
  await withFetch((_url, options) => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(Error('aborted')))), async () => {
    await assert.rejects(nodeAuthRequest(base, 'signin', {}, 5), NodeUnavailableError);
  });
});
test('gateway errors and malformed JSON are not treated as invalid credentials', async () => {
  for (const reply of [response(502,{}),response(503,{}),response(504,{}),{status:200,json:async()=>{throw Error('html');}}]) {
    await withFetch(async()=>reply, async()=>assert.rejects(nodeAuthRequest(base,'signin',{}),NodeUnavailableError));
  }
});
test('real invalid credentials and successful responses pass through unchanged', async () => {
  for (const data of [{token:-1,reason:'Incorrect email or password'},{token:'valid',accountId:'test'}]) {
    await withFetch(async()=>response(200,data), async()=>assert.deepEqual(await nodeAuthRequest(base,'signin',{}),data));
  }
});
test('wrong date displays remaining attempts and missing count never yields NaN', () => {
  const t = k => ({'alert.wrongCreationDate':'Wrong date. ','alert.attemptsLeft':' attempts left.'}[k]);
  assert.equal(resetFailureMessage({reason:'Wrong creation date',attempts:2},t),'Wrong date. 3 attempts left.');
  assert.equal(resetFailureMessage({reason:'Wrong creation date'},t),'Wrong date. ');
});
test('attempt limit and other reset failures preserve helpful backend response', () => {
  const t = k => ({'alert.tooManyAttempts':'Too many attempts.'}[k]);
  assert.equal(resetFailureMessage({reason:'Too many attempts'},t),'Too many attempts.');
  assert.equal(resetFailureMessage({reason:'Password is too short'},t),'Password is too short');
  assert.equal(resetFailureMessage({},t),null);
});

test('loginEmail distinguishes failure from credentials and stores only successful login', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const source = fs.readFileSync(new URL('../src/lib/scripts/req.ts', import.meta.url), 'utf8');
  const start = source.indexOf('export async function loginEmail('), end = source.indexOf('\nexport function changeServerState', start);
  assert.ok(start >= 0 && end > start);
  const code = source.slice(start, end).replace('export async function', 'async function').replace(/: string/g, '');
  const values = new Map([['userNode',base]]);
  let answer = {token:-1,reason:'Incorrect email or password'}, updates = 0;
  const context = { browser:true, apiurl:'', URLSearchParams, NodeUnavailableError,
    localStorage:{getItem:key=>values.get(key),setItem:(key,value)=>values.set(key,value)},
    updateReqTemplates:()=>updates++, nodeAuthRequest:async()=>{if(answer instanceof Error) throw answer; return answer;} };
  vm.runInNewContext(code,context);
  assert.equal(await context.loginEmail('USER@example.test','private'),'Incorrect email or password');
  assert.equal(values.has('token'),false);
  answer = new NodeUnavailableError(base);
  const failure = await context.loginEmail('USER@example.test','private');
  assert.equal(failure.nodeUnavailable,true); assert.match(failure.message,/US Dallas 3 cannot be reached/); assert.equal(values.has('token'),false);
  answer = {token:'fixture-token',accountId:'fixture-id'};
  assert.equal(await context.loginEmail('USER@example.test','private'),true);
  assert.equal(values.get('token'),'fixture-token'); assert.equal(values.get('accountEmail'),'email:user@example.test'); assert.equal(updates,1);
});
