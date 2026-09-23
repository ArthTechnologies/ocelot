// Keep the terminal and launcher PID stable while replacing the application.
const { fork } = require('child_process');
function supervise(entry) {
  let worker;
  let stopping = false;
  function start() {
    worker = fork(entry, process.argv.slice(2), {
      env: { ...process.env, QUARTZ_WORKER: '1' },
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    worker.on('error', error => { console.error(error); process.exitCode = 1; });
    worker.on('exit', (code, signal) => {
      if (code === 75 && !stopping) start();
      else process.exit(signal ? 1 : (code || 0));
    });
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => { stopping = true; worker?.kill(signal); });
  }
  start();
}
module.exports = { supervise };
