const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the two actual launch stdout callbacks without requiring mc.js,
// which starts background work and reads production-shaped configuration.
const source = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
const handlers = [...source.matchAll(/ls\.stdout\.on\("data", \(data\) => \{([\s\S]*?)\n\s*\}\);/g)];
assert.equal(handlers.length, 2, 'both launch handlers must be exercised');
function launch(index, state = 'starting') {
  let killed = 0;
  const observed = [];
  const context = { count: 0, readinessTail: '', id: '2', server: {}, states: { 2: state }, terminalOutput: { 2: '' }, lastStartFailure: {},
    bedrockDns: { observe() {} }, geyserCompat: { observe(_id, _server, text) { observed.push(text); } }, console: { log() {} }, ls: { kill() { killed++; } }, killObstructingProcess() { killed++; } };
  const callback = vm.runInNewContext(`(data) => {${handlers[index][1]}\n}`, context);
  return { push: text => callback(Buffer.from(text)), context, observed, killed: () => killed };
}
for (const [name, index] of [['installer', 0], ['regular', 1]]) {
  test(`${name}: first and second stdout chunks can mark the server online`, () => {
    for (const prefix of [[], ['boot']]) {
      const server = launch(index);
      for (const chunk of [...prefix, 'Done (17.606s)!', 'later']) server.push(chunk);
      assert.equal(server.context.states[2], 'true');
      assert.equal(server.killed(), 0);
    }
  });
  test(`${name}: readiness survives chunk boundaries without changing console formatting`, () => {
    for (const chunks of [['Do', 'ne ('], ['boot', 'Do', 'ne ('], ['one', 'two', 'Do', 'ne (']]) {
      const server = launch(index);
      chunks.forEach(server.push);
      assert.equal(server.context.states[2], 'true');
      assert.equal(server.context.terminalOutput[2], chunks.slice(2).map(chunk => `\n${chunk}`).join(''));
    }
  });
  test(`${name}: normal startup and unrelated output retain their behavior`, () => {
    const server = launch(index);
    ['one', 'two', 'loading', 'Done (3s)!'].forEach(server.push);
    assert.equal(server.context.states[2], 'true');
    assert.equal(server.context.terminalOutput[2], '\nloading\nDone (3s)!');
    const waiting = launch(index);
    ['one', 'two', 'loading'].forEach(waiting.push);
    assert.equal(waiting.context.states[2], 'starting');
    // Preserve the existing check of text already appended by stderr.
    waiting.context.terminalOutput[2] += '\nDone (1s)!';
    waiting.push('later stdout');
    assert.equal(waiting.context.states[2], 'true');
  });
  test(`${name}: readiness never overrides stopping`, () => {
    const server = launch(index, 'stopping');
    ['Do', 'ne (3s)!', 'later'].forEach(server.push);
    assert.equal(server.context.states[2], 'stopping');
    assert.equal(server.killed(), 0);
  });
}

for (const [name,index] of [['installer',0],['regular',1]]) {
  test(`${name}: Geyser receives the first stdout chunks without changing console display`, () => {
    const server=launch(index);server.push('first');server.push('second');
    assert.deepEqual(server.observed,['first','second']);
    assert.equal(server.context.terminalOutput[2],'');
  });
}
