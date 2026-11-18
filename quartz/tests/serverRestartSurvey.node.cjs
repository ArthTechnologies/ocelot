const {test}=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), os=require('node:os'), path=require('node:path'), vm=require('node:vm');
const survey=require('../scripts/serverRestartSurvey');
function fixture(fn) { return async()=>{const old=process.cwd(),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'restart-survey-')); process.chdir(tmp);try { for(const dir of ['servers/17','assets'])fs.mkdirSync(dir,{recursive:true}); await fn(); } finally {process.chdir(old);fs.rmSync(tmp,{recursive:true,force:true});}}; }
const put=(file,obj)=>fs.writeFileSync(file,JSON.stringify(obj));
const config={plus:'plus',premium:'premium',max:'max'};
function realLimit(server) {
  const source=fs.readFileSync(path.join(__dirname,'../scripts/mc.js'),'utf8'), start=source.indexOf('function serverStorageLimitGB('), end=source.indexOf('function run(',start);
  const context={config};vm.runInNewContext(source.slice(start,end),context);return context.serverStorageLimitGB(server);
}
const mc={ serverStorageLimitGB:realLimit,peekState:()=> 'starting', getLastExitInfo:()=>({code:null,signal:'SIGTERM',at:123}) };
const noDocker=async()=>{throw Error('daemon unavailable')};
test('returns actual startup and display limits, state and scoped watchdog evidence',fixture(async()=>{
  put('servers/17/server.json',{productID:'max',software:'paper',secret:'never-return'});
  put('assets/data.json',{tempToken:'never-return',serverStateDetails:{17:{shouldBeRunning:true,lastState:'false',failureCount:2,lastFailure:100,lastSuccess:80},18:{failureCount:99}}});
  put('assets/schedules.json',{userTasks:[],systemTasks:[]});
  fs.writeFileSync('servers/17/example','abcdef');
  const r=await survey.survey({id:'17',mc,config,runDocker:noDocker});
  assert.equal(r.storage.startupLimitGB,16);assert.equal(r.storage.panelDisplayLimitBytes,48*1024**3);
  assert.equal(r.storage.usage.status,'complete');assert.equal(r.storage.usage.bytes,fs.statSync('servers/17/server.json').size+6);
  assert.equal(r.storage.startupLimitExceeded,false); assert.equal(r.watchdog.record.failureCount,2);
  assert.equal(r.state,'starting');assert.equal(r.lastExit.signal,'SIGTERM');assert.equal(r.docker.status,'unavailable_or_limited');
  assert.doesNotMatch(JSON.stringify(r),/never-return/);
}));
test('clone uses actual override and quilt startup measures the nested server only',fixture(async()=>{
  put('servers/17/server.json',{staffClone:true,storageLimitGB:2.5,software:'quilt'});
  fs.mkdirSync('servers/17/server');fs.writeFileSync('servers/17/server/foo','abc');
  const r=await survey.survey({id:'17',mc,config,runDocker:noDocker});
  assert.equal(r.watchdog.isolated,true);assert.equal(r.storage.startupLimitGB,2.5);
  assert.equal(r.storage.startupUsage.bytes,3);assert.ok(r.storage.usage.bytes>3);assert.equal(r.storage.startupScanScope,'server subdirectory');
}));
test('bounded scans, symlinks and missing paths are not reported as complete usage',fixture(async()=>{
  fs.writeFileSync('servers/17/a','123');fs.writeFileSync('servers/17/b','456');
  fs.symlinkSync('/etc','servers/17/link');
  let r=await survey.diskSize('servers/17',{maxEntries:1});assert.equal(r.status,'limited');
  r=await survey.diskSize('servers/17');assert.equal(r.status,'complete'); assert.ok(r.bytes<1000);
  r=await survey.diskSize('missing');assert.equal(r.status,'unreadable_or_changed');
}));
test('schedules are scoped by exact id, include known global jobs and withhold commands',fixture(async()=>{
  put('assets/schedules.json',{userTasks:[{serverId:'17',type:'restart',enabled:true,schedule:'0 2 * * *',lastRun:'2026-11-18T01:00:00Z'},
   {serverId:17,type:'command',enabled:true,command:'say PRIVATE_TOKEN'}, {serverId:'170',type:'restart'}],
   systemTasks:[{serverId:null,type:'function',command:'autoUpdateServers',enabled:true,schedule:'30 */2 * * *'},{serverId:null,type:'function',command:'irrelevant'}]});
  const r=survey.scheduleEvidence('17');assert.equal(r.tasks.length,3);assert.equal(r.tasks[2].globalFunction,'autoUpdateServers');assert.doesNotMatch(JSON.stringify(r),/PRIVATE_TOKEN/);
}));
test('panel history uses exact server numbers and returns only safe event kinds',()=>{
  const diag={getConsoleLinesSince:()=>[{at:1,text:'Attempting to restart failed server 17 (Attempt 2 of 3)'},{at:2,text:'Attempting to restart failed server 170 (Attempt 1 of 3)'},{at:3,text:'[Scheduler] Server 17 stopped for restart'},{at:4,text:'Server 17 stopped (exit code 0) secret'},{at:5,text:'[AutoUpdate] Server 17: 1 -> 2 (Paper)'},{at:6,text:'[agent] ACTION server.stop by PRIVATE_USER args={\"serverId\":\"17\",\"token\":\"SECRET\"}'},{at:7,text:'[agent] ACTION server.stop by other args={\"serverId\":\"170\"}'}]};
  const r=survey.panelEvents('17',diag);assert.deepEqual(r.events.map(e=>e.kind),['watchdog_restart_attempt','scheduled_stop_completed','panel_attach_exit','paper_auto_update','agent_action_preflight_passed']);assert.doesNotMatch(JSON.stringify(r),/secret|SECRET|PRIVATE_USER/);
});
test('docker evidence accepts only exact server mount and returns sanitized event fields',fixture(async()=>{
  const id='a'.repeat(64),foreign='b'.repeat(64),root=path.resolve('servers/17');const calls=[];
  const run=async args=>{calls.push(args);if(args[0]==='ps')return id+'\n'+foreign;
   if(args[0]==='inspect'&&args[2].includes('Mounts'))return JSON.stringify([{Source:args[3]===id?root:'/other',Destination:'/server'}]);
   if(args[0]==='inspect')return JSON.stringify({Status:'exited',ExitCode:143,OOMKilled:false,StartedAt:'2026-11-18',FinishedAt:'2026-11-18',Error:'SECRET'});
   if(args[0]==='events')return JSON.stringify({Action:'kill',time:123,Actor:{Attributes:{signal:'15',secret:'SECRET'}}});throw Error();};
  const r=await survey.dockerEvidence(root,run);assert.equal(r.status,'ok');assert.equal(r.containers.length,1);
  assert.equal(r.containers[0].state.exitCode,143);assert.equal(r.containers[0].events[0].signal,15);assert.doesNotMatch(JSON.stringify(r),/SECRET/);
  assert.equal(calls.filter(a=>a[0]==='events').length,1);
}));
test('Docker error and invalid identifiers are reported without arbitrary execution',fixture(async()=>{
  const calls=[];const bad=await survey.survey({id:'../17',mc,config,runDocker:async a=>{calls.push(a);}});assert.equal(bad.error,'invalid_id');assert.equal(calls.length,0);
  const r=await survey.dockerEvidence(path.resolve('servers/17'),async()=>{throw Error('SECRET');});assert.equal(r.status,'unavailable_or_limited');assert.doesNotMatch(JSON.stringify(r),/SECRET/);
}));
test('missing or invalid state and schedule evidence remains explicit and read-only',fixture(async()=>{
  put('servers/17/server.json',{productID:'plus'}); fs.writeFileSync('assets/data.json','{');
  const r=await survey.survey({id:'17',mc,config,runDocker:noDocker});
  assert.equal(r.watchdog.status,'unreadable_or_invalid');assert.equal(r.watchdog.record,null);assert.equal(r.schedules.status,'missing');
  assert.equal(fs.existsSync('assets/schedules.json'),false);assert.equal(r.storage.startupLimitGB,24);
}));

test('the survey never invokes filesystem write operations',fixture(async()=>{
  put('servers/17/server.json',{productID:'plus'});put('assets/schedules.json',{userTasks:[],systemTasks:[]});
  const names=['writeFileSync','appendFileSync','mkdirSync','rmSync','renameSync'], originals=names.map(name=>fs[name]);
  try { names.forEach(name=>fs[name]=()=>{throw Error('unexpected write');});
    const r=await survey.survey({id:'17',mc,config,runDocker:noDocker}); assert.equal(r.storage.usage.status,'complete');
  } finally { names.forEach((name,i)=>fs[name]=originals[i]); }
}));
