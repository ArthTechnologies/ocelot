const fs = require('fs');
process.stdin.setEncoding('utf8');

console.log(`We're going to quickly setup this instance of quartz now.\n`);
console.log(`(1/4) Select mode: (solo/user/provider)`);
console.log(`  - solo: No accounts or payments, single user`);
console.log(`  - user: Accounts enabled, no payments`);
console.log(`  - provider: Accounts + Stripe payment processing`);
console.log(`Enter your choice:`);

let mode;
process.stdin.once('data', (input) => {
  const trimmedInput = input.trim().toLowerCase();


  if (trimmedInput === 'solo' || trimmedInput === 'user' || trimmedInput === 'provider') {
    mode = trimmedInput;
    if (mode === 'provider') {
        console.log(`\n(2/4) Enable docker mode? (HIGHLY RECOMMENDED for provider mode):`);
    } else {
        console.log(`\n(2/4) Enable docker mode? (Necessary for FTP, you will need to figure out how to install docker):`);
    }
    process.stdin.once('data', (input) => {
      const dockerMode = input.trim() === 'true';
      
      console.log(`\n(3/4) What should be the maximum number of servers on this node? (Max of 32):`);
      process.stdin.once('data', (input) => {
        const maxServers = parseInt(input.trim());
        if (isNaN(maxServers) || maxServers < 1 || maxServers > 32) {
          console.log(`Invalid input. Please enter a number between 1 and 32.`);
          return;
        }

        console.log(`\n(4/4) What is the name of this instance? (Ex: "us-seattle-1"):`);
        process.stdin.once('data', (input) => {
          const instanceName = input.trim();

          console.log(`\nSetting up Quartz with the following configuration:`);
          console.log(`Mode: ${mode}`);
          console.log(`Docker Mode: ${dockerMode}`);
          console.log(`Max Servers: ${maxServers}`);
          console.log(`Instance Name: ${instanceName}`);
  const configBackup = require('./scripts/configBackup.js');
  try { configBackup.snapshotExisting(); }
  catch (_) { console.error('Unable to back up existing configuration; setup stopped.'); process.exit(1); }
  // Built in memory and swapped in atomically: copying the template over
  // config.txt first would leave defaults behind if setup were interrupted.
  const configFile = require('./scripts/configFile.js');
          let configContent = fs.readFileSync('assets/template/config.txt', 'utf8');
          configContent = configContent.replace(/^mode=.*/m, `mode=${mode}`);
          configContent = configContent.replace(/^dockerMode=.*/m, `dockerMode=${dockerMode}`);
          configContent = configContent.replace(/^maxServers=.*/m, `maxServers=${maxServers}`);
          configContent = configContent.replace(/^nodeName=.*/m, `nodeName=${instanceName}`);
          try { configFile.atomicWriteConfig(Buffer.from(configContent)); } catch (_) { console.error('Unable to write config.txt; setup stopped.'); process.exit(1); }
          try { configBackup.snapshotExisting(); } catch (_) { console.error('Unable to back up new configuration.'); process.exit(1); }
          process.exit();
        });
      });
    });
   
  }
});
