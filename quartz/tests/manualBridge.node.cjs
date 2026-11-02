const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bridge = require('../scripts/manualBridge.js');

test('classify recognises stock Geyser/Floodgate jars only', () => {
  assert.deepEqual(bridge.classify('Geyser-Spigot.jar'), { product: 'geyser', platform: 'spigot', disabled: false });
  assert.deepEqual(bridge.classify('floodgate-spigot.jar'), { product: 'floodgate', platform: 'spigot', disabled: false });
  assert.deepEqual(bridge.classify('Geyser-Velocity.jar'), { product: 'geyser', platform: 'velocity', disabled: false });
  assert.deepEqual(bridge.classify('floodgate-velocity.jar.disabled'), { product: 'floodgate', platform: 'velocity', disabled: true });
  assert.equal(bridge.classify('cx_geyser-spigot_Geyser.jar'), null);
  assert.equal(bridge.classify('Geyser-Spigot.txt'), null);
  assert.equal(bridge.classify('GeyserExtra.jar'), null);
  assert.equal(bridge.classify('Essentials.jar'), null);
});

test('convert swaps a stock jar for the managed copy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-bridge-'));
  try {
    const jars = path.join(dir, 'jars');
    const plugins = path.join(dir, 'plugins');
    fs.mkdirSync(jars);
    fs.mkdirSync(plugins);
    fs.writeFileSync(path.join(jars, 'geyser-spigot-1234.jar'), 'new-geyser');
    fs.writeFileSync(path.join(jars, 'floodgate-spigot.jar'), 'new-flood');
    fs.writeFileSync(path.join(plugins, 'Geyser-Spigot.jar'), 'old');
    fs.writeFileSync(path.join(plugins, 'floodgate-spigot.jar.disabled'), 'old');

    assert.deepEqual(bridge.findManual(plugins).map((e) => e.product).sort(), ['floodgate', 'geyser']);

    const g = bridge.convert(plugins, 'Geyser-Spigot.jar', jars);
    assert.equal(g.filename, 'cx_geyser-spigot_Geyser.jar');
    assert.equal(fs.readFileSync(path.join(plugins, g.filename), 'utf8'), 'new-geyser');
    assert.equal(fs.existsSync(path.join(plugins, 'Geyser-Spigot.jar')), false);

    const f = bridge.convert(plugins, 'floodgate-spigot.jar.disabled', jars);
    assert.equal(f.filename, 'cx_floodgate-spigot_Floodgate.jar');
    assert.equal(fs.readFileSync(path.join(plugins, f.filename + '.disabled'), 'utf8'), 'new-flood');

    assert.match(bridge.convert(plugins, 'Essentials.jar', jars).error, /Not a manually/);
    fs.writeFileSync(path.join(plugins, 'Geyser-Velocity.jar'), 'old');
    assert.match(bridge.convert(plugins, 'Geyser-Velocity.jar', jars).error, /isn't available/);
    assert.equal(fs.existsSync(path.join(plugins, 'Geyser-Velocity.jar')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
