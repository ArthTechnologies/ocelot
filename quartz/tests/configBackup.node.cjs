const {test}=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), os=require('node:os'), path=require('node:path'), vm=require('node:vm');
const backup=require('../scripts/configBackup');
function fixture(fn){return async()=>{const old=process.cwd(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'config-backup-'));process.chdir(dir);try{fs.mkdirSync('assets/template',{recursive:true});await fn();}finally{process.chdir(old);fs.rmSync(dir,{recursive:true,force:true});}};}
function snapshots(){return fs.readdirSync('assets/config-backups').filter(n=>n.endsWith('.conf')).sort();}
test('startup rewrite saves original and new config with owner-only permissions',fixture(async()=>{
  const old='mode=user\nnodeName=old-startup\npassword=SECRET_STARTUP\n';
  fs.writeFileSync('config.txt',old);fs.writeFileSync('assets/template/config.txt','mode=solo\nnodeName=\npassword=\nnewOption=yes\n');
  const source=fs.readFileSync(path.join(__dirname,'../run.js'),'utf8');
  const begin=source.indexOf('if (!fs.existsSync("config.txt")) {'),end=source.indexOf('\nif (!fs.existsSync("logs"))',begin);
  assert.ok(begin>=0&&end>begin);
  vm.runInNewContext(source.slice(begin,end),{fs,crypto:require('crypto'),files:{hashNoSalt:()=>''},process:{exit:()=>{throw Error('unexpected exit');}},console,require:(name)=>name.includes('configFile')?require('../scripts/configFile'):backup});
  const files=snapshots(),contents=files.map(f=>fs.readFileSync('assets/config-backups/'+f,'utf8'));
  assert.ok(contents.includes(old));assert.ok(contents.includes(fs.readFileSync('config.txt','utf8')));
  assert.equal(fs.statSync('assets/config-backups').mode&0o777,0o700);
  for(const name of files)assert.equal(fs.statSync('assets/config-backups/'+name).mode&0o777,0o600);
}));
test('existing snapshot deduplicates unchanged input and keeps at most 50 snapshots',fixture(async()=>{
  for(let i=0;i<56;i++)backup.snapshot(Buffer.from('unique-retention-value-'+i));
  assert.equal(snapshots().length,50);assert.ok(snapshots().some(n=>fs.readFileSync('assets/config-backups/'+n,'utf8')==='unique-retention-value-55'));assert.equal(backup.snapshot(Buffer.from('unique-retention-value-55')),false);
  assert.equal(snapshots().length,50);
}));
test('missing config is not invented; unsafe backup directories are refused',fixture(async()=>{
  assert.equal(backup.snapshotExisting(),false);
  fs.writeFileSync('target','linked-config-secret');fs.symlinkSync('target','config.txt');assert.equal(backup.snapshotExisting(),true);
  assert.ok(snapshots().some(n=>fs.readFileSync('assets/config-backups/'+n,'utf8')==='linked-config-secret'));fs.unlinkSync('config.txt');fs.rmSync('assets/config-backups',{recursive:true});
  fs.mkdirSync('elsewhere');fs.symlinkSync('../elsewhere','assets/config-backups');
  assert.throws(()=>backup.snapshot(Buffer.from('unique-secret-symlink')));assert.deepEqual(fs.readdirSync('elsewhere'),[]);
}));
test('setup snapshots before replacement and refuses replacement on backup failure',fixture(async()=>{
  const {spawn}=require('node:child_process');const setup=path.join(__dirname,'../setup.js');
  fs.writeFileSync('config.txt','old-setup-secret');fs.writeFileSync('assets/template/config.txt','mode=solo\ndockerMode=false\nmaxServers=1\nnodeName=default\n');
  // Copy the actual entrypoint and helper into this isolated setup fixture.
  fs.mkdirSync('scripts');fs.copyFileSync(setup,'setup.js');fs.copyFileSync(path.join(__dirname,'../scripts/configBackup.js'),'scripts/configBackup.js');fs.copyFileSync(path.join(__dirname,'../scripts/configFile.js'),'scripts/configFile.js');
  const child=spawn(process.execPath,['setup.js'],{cwd:process.cwd(),stdio:['pipe','pipe','pipe']});let text='';let step=0;
  child.stdout.on('data',buf=>{text+=buf;const markers=['Enter your choice:','(2/4)','(3/4)','(4/4)'];const answers=['user\n','true\n','8\n','fixture-node\n'];while(step<markers.length&&text.includes(markers[step]))child.stdin.write(answers[step++]);});
  const result=await new Promise(resolve=>child.on('exit',code=>resolve(code)));
  assert.equal(result,0);assert.ok(snapshots().some(n=>fs.readFileSync('assets/config-backups/'+n,'utf8')==='old-setup-secret'));
  assert.match(fs.readFileSync('config.txt','utf8'),/nodeName=fixture-node/);assert.doesNotMatch(text,/old-setup-secret/);
}));

test('unchanged config is backed up again if the backup directory was removed',fixture(async()=>{
  const content=Buffer.from('recreate-snapshot-value');backup.snapshot(content);
  fs.rmSync('assets/config-backups',{recursive:true});assert.equal(backup.snapshot(content),true);assert.equal(snapshots().length,1);
}));
test('setup fails closed and preserves prior config when backup path is unsafe',fixture(async()=>{
  const {spawn}=require('node:child_process');fs.writeFileSync('config.txt','keep-original-setup');fs.writeFileSync('assets/template/config.txt','mode=solo\ndockerMode=false\nmaxServers=1\nnodeName=x\n');
  fs.mkdirSync('outside');fs.symlinkSync('../outside','assets/config-backups');fs.mkdirSync('scripts');
  fs.copyFileSync(path.join(__dirname,'../setup.js'),'setup.js');fs.copyFileSync(path.join(__dirname,'../scripts/configBackup.js'),'scripts/configBackup.js');fs.copyFileSync(path.join(__dirname,'../scripts/configFile.js'),'scripts/configFile.js');
  const child=spawn(process.execPath,['setup.js'],{cwd:process.cwd(),stdio:['pipe','pipe','pipe']});let output='',step=0;
  child.stdout.on('data',buf=>{output+=buf;const markers=['Enter your choice:','(2/4)','(3/4)','(4/4)'],answers=['user\n','true\n','8\n','node\n'];while(step<4&&output.includes(markers[step]))child.stdin.write(answers[step++]);});
  const code=await new Promise(resolve=>child.on('exit',resolve));assert.equal(code,1);assert.equal(fs.readFileSync('config.txt','utf8'),'keep-original-setup');assert.deepEqual(fs.readdirSync('outside'),[]);
}));

test('periodic sampling records an externally replaced config',fixture(async()=>{
  fs.writeFileSync('config.txt','watch-original-secret');backup.snapshotExisting();
  const timer=backup.watch(10);
  try {
    fs.writeFileSync('new-config','watch-replacement-secret');fs.renameSync('new-config','config.txt');
    await new Promise(resolve=>setTimeout(resolve,60));
    const contents=snapshots().map(name=>fs.readFileSync('assets/config-backups/'+name,'utf8'));
    assert.ok(contents.includes('watch-original-secret'));assert.ok(contents.includes('watch-replacement-secret'));
  } finally {clearInterval(timer);}
}));
test('modified backup is not accepted as an unchanged snapshot',fixture(async()=>{
  const data=Buffer.from('cached-config-secret');backup.snapshot(data);const file='assets/config-backups/'+snapshots()[0];fs.writeFileSync(file,'tampered');
  assert.equal(backup.snapshot(data),true);assert.ok(snapshots().some(n=>fs.readFileSync('assets/config-backups/'+n,'utf8')==='cached-config-secret'));
}));

test('unchanged configuration does not fill retention during repeated worker restarts',fixture(async()=>{
  const {execFileSync}=require('node:child_process'), helper=path.join(__dirname,'../scripts/configBackup.js');
  fs.writeFileSync('config.txt','restart-stable-secret');
  for(let i=0;i<4;i++)execFileSync(process.execPath,['-e',`require(${JSON.stringify(helper)}).snapshotExisting()`],{cwd:process.cwd()});
  assert.equal(snapshots().length,1);assert.equal(fs.readFileSync('assets/config-backups/'+snapshots()[0],'utf8'),'restart-stable-secret');
}));

test('a dangling config symlink is not mistaken for a missing configuration',fixture(async()=>{
  fs.symlinkSync('missing-target','config.txt');assert.throws(()=>backup.snapshotExisting());
}));
