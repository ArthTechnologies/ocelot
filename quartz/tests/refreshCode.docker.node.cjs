// Opt in: QUARTZ_DOCKER_TEST=1 node --test tests/refreshCode.docker.node.cjs
// Uses only disposable containers; no ports or production server mounts.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const docker = args => execFileSync('docker', args, { encoding: 'utf8', timeout: 30000 }).trim();

test('real Docker retains console control and an authenticated SFTP session across worker refreshes', { skip: process.env.QUARTZ_DOCKER_TEST !== '1', timeout: 30000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quartz-refresh-docker-'));
  let container;
  let worker;
  let ftpContainer;
  let sftp;
  try {
    container = docker(['run', '-di', '--label', 'quartz.test=refreshCode', 'eclipse-temurin:21', 'sh', '-c',
      'echo ready; while IFS= read -r line; do echo "reply:$line"; [ "$line" != stop ] || exit 0; done']);
    const before = JSON.parse(docker(['inspect', container]))[0];
    const key = path.join(root, 'key');
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', key], { stdio: 'ignore' });
    ftpContainer = docker(['run', '-d', '--label', 'quartz.test=refreshCode',
      '-p', '127.0.0.1::22', '-v', `${key}.pub:/home/test/.ssh/keys/test.pub:ro`,
      'atmoz/sftp', 'test::1000:1000:upload']);
    const ftpBefore = JSON.parse(docker(['inspect', ftpContainer]))[0];
    const ftpPort = ftpBefore.NetworkSettings.Ports['22/tcp'][0].HostPort;
    for (let attempt = 0; attempt < 50; attempt++) {
      const logs = require('node:child_process').spawnSync('docker', ['logs', ftpContainer], { encoding: 'utf8' });
      if ((logs.stdout + logs.stderr).includes('Server listening')) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    sftp = spawn('sftp', ['-b', '-', '-i', key, '-P', ftpPort,
      '-o', 'StrictHostKeyChecking=no', '-o', `UserKnownHostsFile=${path.join(root, 'known_hosts')}`,
      'test@127.0.0.1'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let ftpOutput = '';
    sftp.stdout.on('data', d => { ftpOutput += d; });
    sftp.stderr.on('data', d => { ftpOutput += d; });
    const payload = path.join(root, 'payload');
    fs.writeFileSync(payload, 'refreshCode transfer verification');
    assert.equal(before.Config.StdinOnce, false);
    const mcSource = fs.readFileSync(path.join(__dirname, '../scripts/mc.js'), 'utf8');
    const restoreCode = mcSource.slice(mcSource.indexOf('function restoreAfterRefresh('), mcSource.indexOf('module.exports = {'));
    const entry = path.join(root, 'worker.cjs');
    fs.writeFileSync(entry, `
      if (!process.env.QUARTZ_WORKER) { require(${JSON.stringify(path.resolve(__dirname, '../scripts/supervisor'))}).supervise(__filename); return; }
      const states = [], terminalOutput = [], players = [], pendingUuids = [], globalTerminalState = {}, serversOnThreads = [], lastExitInfo = {};
      const eventEmitter = new (require('events').EventEmitter)();
      let terminalInput = '';
      ${restoreCode}
      restoreAfterRefresh({ id: '1', state: 'true', output: '', players: [], pendingUuids: {}, threads: '0', containerId: ${JSON.stringify(container)} }, new Date().toISOString());
      console.log('worker-ready');
      process.stdin.on('data', d => {
        const text = d.toString().trim();
        if (text === 'refreshCode') process.exit(75);
        else if (text === 'exit') process.exit(0);
        else { terminalInput = text; eventEmitter.emit('writeCmd:1'); }
      });
      let seen = '';
      setInterval(() => { if (terminalOutput[1] !== seen) { seen = terminalOutput[1]; console.log('OUTPUT ' + seen); } }, 20);
    `);
    worker = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', errors = '';
    worker.stdout.on('data', d => { output += d; });
    worker.stderr.on('data', d => { errors += d; });
    async function waitFor(predicate) {
      const deadline = Date.now() + 5000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error('Timed out: ' + output + errors);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    for (let round = 1; round <= 3; round++) {
      await waitFor(() => (output.match(/worker-ready/g) || []).length === round);
      // attach starts asynchronously; retry a harmless input until connected.
      const resend = setInterval(() => worker.stdin.write(`probe-${round}\n`), 100);
      try { await waitFor(() => output.includes(`reply:probe-${round}`)); }
      finally { clearInterval(resend); }
      const after = JSON.parse(docker(['inspect', container]))[0];
      assert.equal(after.Id, before.Id);
      assert.equal(after.State.StartedAt, before.State.StartedAt);
      assert.equal(after.State.Pid, before.State.Pid);
      assert.equal(after.State.Running, true);
      // The same authenticated SFTP process transfers files across every reload.
      sftp.stdin.write(`put ${payload} upload/round-${round}\nls upload/round-${round}\n`);
      await waitFor(() => ftpOutput.includes(`upload/round-${round}`));
      await waitFor(() => {
        try { return docker(['exec', ftpContainer, 'cat', `/home/test/upload/round-${round}`]) === 'refreshCode transfer verification'; }
        catch { return false; }
      });
      assert.equal(sftp.exitCode, null, ftpOutput);
      const ftpAfter = JSON.parse(docker(['inspect', ftpContainer]))[0];
      assert.equal(ftpAfter.State.StartedAt, ftpBefore.State.StartedAt);
      assert.equal(ftpAfter.State.Pid, ftpBefore.State.Pid);
      if (round < 3) worker.stdin.write('refreshCode\n');
    }
    worker.stdin.write('stop\n');
    await waitFor(() => JSON.parse(docker(['inspect', container]))[0].State.Running === false);
    worker.stdin.write('exit\n');
    assert.equal(await new Promise(resolve => worker.on('exit', resolve)), 0);
  } finally {
    worker?.kill();
    sftp?.kill();
    if (ftpContainer) docker(['rm', '-f', ftpContainer]);
    if (container) docker(['rm', '-f', container]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
