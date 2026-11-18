const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStaleStartKillAction } = require('../scripts/staleStartKillAction');
const DAY = 86400000;

test('eligibility and execution recheck state and last log age', t => {
  const oldCwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-kill-'));
  process.chdir(dir);
  t.after(() => { process.chdir(oldCwd); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync('servers/2/logs', { recursive: true });
  fs.writeFileSync('servers/2/server.json', JSON.stringify({ software: 'vanilla' }));
  fs.writeFileSync('servers/2/logs/latest.log', 'old');
  const now = Math.floor(Date.now() / 1000) * 1000;
  const setLog = (name, time) => fs.utimesSync(`servers/2/logs/${name}`, time / 1000, time / 1000);
  setLog('latest.log', now - DAY - 10000);
  let state = 'starting', killed = 0;
  const action = createStaleStartKillAction({ getState: () => state, kill: () => killed++ }, { now: () => now });
  const args = { serverId: '2' };
  assert.equal(action.preflight(args).ok, true);
  for (const value of ['true', 'false', 'installing', 'stopping', 'disconnected']) {
    state = value; assert.equal(action.preflight(args).ok, false, value);
  }
  state = 'starting';
  assert.equal(action.preflight({ serverId: '../2' }).ok, false);
  setLog('latest.log', now - DAY); assert.equal(action.preflight(args).ok, false);
  setLog('latest.log', now); assert.equal(action.preflight(args).ok, false);
  setLog('latest.log', now - DAY - 10000);
  fs.writeFileSync('servers/2/logs/2026-01-01.log.gz', 'rotated');
  assert.equal(action.preflight(args).ok, false);
  setLog('2026-01-01.log.gz', now - DAY - 5000);
  assert.equal(action.preflight(args).ok, true);
  fs.unlinkSync('servers/2/logs/2026-01-01.log.gz');
  fs.renameSync('servers/2/logs/latest.log', 'servers/2/logs/old');
  assert.equal(action.preflight(args).ok, false);
  fs.symlinkSync('old', 'servers/2/logs/latest.log');
  assert.equal(action.preflight(args).ok, false);
  fs.unlinkSync('servers/2/logs/latest.log');
  fs.renameSync('servers/2/logs/old', 'servers/2/logs/latest.log');
  fs.chmodSync('servers/2/logs/latest.log', 0);
  assert.equal(action.preflight(args).ok, false);
  fs.chmodSync('servers/2/logs/latest.log', 0o600);
  assert.equal(action.preflight(args).ok, true);
  state = 'true'; assert.throws(() => action.execute(args));
  state = 'starting'; setLog('latest.log', now); assert.throws(() => action.execute(args));
  assert.equal(killed, 0);
  setLog('latest.log', now - DAY - 10000); action.execute(args);
  assert.equal(killed, 1);
});

test('Quilt uses its nested server log and refuses missing evidence', t => {
  const oldCwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-kill-quilt-'));
  process.chdir(dir);
  t.after(() => { process.chdir(oldCwd); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync('servers/3/server/logs', { recursive: true });
  fs.writeFileSync('servers/3/server.json', JSON.stringify({ software: 'quilt' }));
  const action = createStaleStartKillAction({ getState: () => 'starting', kill() {} }, { now: () => DAY * 3 });
  assert.equal(action.preflight({ serverId: '3' }).ok, false);
  fs.writeFileSync('servers/3/server/logs/latest.log', 'old');
  fs.utimesSync('servers/3/server/logs/latest.log', 1, 1);
  assert.equal(action.preflight({ serverId: '3' }).ok, true);
});

function stoppingFixture(t) {
  const oldCwd=process.cwd(), dir=fs.mkdtempSync(path.join(os.tmpdir(),'stale-stop-')); process.chdir(dir);
  t.after(()=>{process.chdir(oldCwd);fs.rmSync(dir,{recursive:true,force:true});});
  fs.mkdirSync('servers/2/logs',{recursive:true});fs.writeFileSync('servers/2/server.json',JSON.stringify({software:'vanilla'}));
  fs.writeFileSync('servers/2/logs/latest.log','old'); const now=Math.floor(Date.now()/1000)*1000;
  const setTime=time=>fs.utimesSync('servers/2/logs/latest.log',time/1000,time/1000);setTime(now-DAY-10000);
  let state='stopping', active=false, killed=0, calls=0, mode='true', socket='  sl  local_address rem_address\n';
  const mc={getState:()=>state,kill:()=>{killed++;},hasTrackedServerRun:()=>active,
    reconcileStaleStopping:()=>{if(state!=='stopping'||active)return false;state='false';return true;},
    restoreStaleStopping:()=>{if(state!=='false'||active)return false;state='stopping';return true;}};
  const deps={now:()=>now,getConfig:()=>({dockerMode:mode}),docker:()=>{calls++;return '';},readSocketTable:()=>socket};
  return {now,setTime,mc,deps,get state(){return state;},set state(v){state=v;},set active(v){active=v;},get killed(){return killed;},get calls(){return calls;},set mode(v){mode=v;},set socket(v){socket=v;}};
}
test('stale stopping with verified idle runtime reconciles state without killing',t=>{
  const f=stoppingFixture(t),action=createStaleStartKillAction(f.mc,f.deps);
  const args={serverId:'2'};assert.equal(action.preflight(args).ok,true);
  const result=action.execute(args);assert.equal(result.done,true);assert.equal(result.stopped,null);assert.equal(result.processStatus,'not_observed');assert.equal(result.state,'false');assert.equal(f.killed,0);assert.equal(f.calls,6);
});
test('stopping refuses fresh, exact boundary, missing, active and non-Docker evidence',t=>{
  const f=stoppingFixture(t),action=createStaleStartKillAction(f.mc,f.deps),args={serverId:'2'};
  f.setTime(f.now-DAY);assert.equal(action.preflight(args).ok,false);
  f.setTime(f.now-1000);assert.equal(action.preflight(args).ok,false);
  f.setTime(f.now-DAY-10000);f.active=true;assert.equal(action.preflight(args).ok,false);
  f.active=false;f.mode='false';assert.equal(action.preflight(args).ok,false);
  f.mode='true';fs.unlinkSync('servers/2/logs/latest.log');assert.equal(action.preflight(args).ok,false);
  assert.equal(f.killed,0);assert.equal(f.state,'stopping');
});
test('stopping refuses any container, host port, malformed socket data or Docker errors',t=>{
  const f=stoppingFixture(t),args={serverId:'2'}, action=()=>createStaleStartKillAction(f.mc,f.deps);
  f.deps.docker=()=> 'unrelated-container';assert.match(action().preflight(args).reason,/container/);
  f.deps.docker=()=>{throw Error('permission');};assert.match(action().preflight(args).reason,/unavailable/);
  f.deps.docker=()=>'';f.socket='bad';assert.match(action().preflight(args).reason,/invalid/);
  f.socket='  sl  local_address rem_address\n  0: 00000000:2712 00000000:0000';assert.match(action().preflight(args).reason,/socket/);
  assert.equal(f.killed,0);
});
test('changed state, log or work between preflight and execution refuses recovery',t=>{
  const f=stoppingFixture(t),action=createStaleStartKillAction(f.mc,f.deps),args={serverId:'2'};
  assert.equal(action.preflight(args).ok,true);f.state='true';assert.throws(()=>action.execute(args));
  f.state='stopping';f.setTime(f.now);assert.throws(()=>action.execute(args));
  f.setTime(f.now-DAY-10000);f.active=true;assert.throws(()=>action.execute(args));assert.equal(f.killed,0);
});
test('post-check failure restores stopping and does not claim success',t=>{
  const f=stoppingFixture(t);let calls=0;f.deps.docker=()=>{calls++;return calls>=3?'new-container':'';};
  const result=createStaleStartKillAction(f.mc,f.deps).execute({serverId:'2'});
  assert.equal(result.done,false);assert.equal(result.stopped,false);assert.equal(result.restoredStopping,true);assert.equal(f.state,'stopping');assert.equal(f.killed,0);
});
test('runtime tracking refuses pending launches, downloads and stop callbacks and preserves generations',()=>{
  const vm=require('node:vm'),source=fs.readFileSync(path.join(__dirname,'../scripts/mc.js'),'utf8');
  const start=source.indexOf('const gracefulOnlyStops'),end=source.indexOf('const files =',start);
  const context={states:[],isModpackDownloadActive:()=>false,getPendingManualMods:()=>[],getDownloadProgress:()=>({inFlight:[]}),getArchiveDownloadProgress:()=>({active:false})};
  vm.runInNewContext(source.slice(start,end)+'\nthis.track=trackServerRun;this.finish=finishServerRun;this.busy=hasTrackedServerRun;this.reconcile=reconcileStaleStopping;this.pending=pendingStopCallbacks;',context);
  context.states[2]='stopping';const a=context.track('2'),b=context.track('2');context.finish('2',a);assert.equal(context.busy('2'),true);assert.equal(context.reconcile('2'),false);
  context.finish('2',b);context.pending.set('2',1);assert.equal(context.reconcile('2'),false);context.pending.delete('2');
  context.isModpackDownloadActive=()=>true;assert.equal(context.reconcile('2'),false);context.isModpackDownloadActive=()=>false;
  assert.equal(context.reconcile('2'),true);assert.equal(context.states[2],'false');
});

test('log changes while Docker is checked prevent reconciliation',t=>{
  const f=stoppingFixture(t),args={serverId:'2'}; let calls=0;
  f.deps.docker=()=>{if(++calls===1)f.setTime(f.now);return '';};
  const action=createStaleStartKillAction(f.mc,f.deps);assert.equal(action.preflight(args).ok,false);
  assert.equal(f.state,'stopping');assert.equal(f.killed,0);
});
test('actual stopAsync registers and clears pending callbacks',()=>{
  const vm=require('node:vm'), source=fs.readFileSync(path.join(__dirname,'../scripts/mc.js'),'utf8');
  const a=source.indexOf('const gracefulOnlyStops'), b=source.indexOf('const files =',a);
  const c=source.indexOf('function stopAsync('),d=source.indexOf('function killAsync(',c);
  let tick, called=0;
  const context={states:[],isModpackDownloadActive:()=>false,getPendingManualMods:()=>[],getDownloadProgress:()=>({inFlight:[]}),getArchiveDownloadProgress:()=>({active:false}),
    isHeldForManualMods:()=>false, releaseManualModsHold(){},setInterval:fn=>{tick=fn;return 1;},clearInterval(){}};
  vm.runInNewContext(source.slice(a,b)+'\n'+source.slice(c,d)+'\nthis.stop=stopAsync;this.busy=hasTrackedServerRun;this.reconcile=reconcileStaleStopping;',context);
  context.states[2]='true';context.stop('2',()=>called++);assert.equal(context.states[2],'stopping');
  assert.equal(context.busy('2'),true);assert.equal(context.reconcile('2'),false);assert.equal(called,0);
  context.states[2]='false';tick();assert.equal(called,1);assert.equal(context.busy('2'),false);
});
test('stopping checks both slot mount and game port using fixed Docker arguments',t=>{
  const f=stoppingFixture(t),calls=[];f.deps.docker=args=>{calls.push(args);return '';};
  assert.equal(createStaleStartKillAction(f.mc,f.deps).preflight({serverId:'2'}).ok,true);
  assert.equal(calls.length,2);assert.deepEqual(calls.map(args=>args.slice(0,4)),[['ps','-q','--no-trunc','--filter'],['ps','-q','--no-trunc','--filter']]);
  assert.equal(calls[0][4],'volume='+path.resolve('servers/2'));assert.equal(calls[1][4],'publish=10002');
});
test('real local listening socket prevents stopping reconciliation', async () => {
  const net=require('node:net'), { stoppingIsIdle }=require('../scripts/staleStartKillAction');
  const server=net.createServer();await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject));
  try {
    const port=server.address().port,id=String(port-10000);
    const mc={hasTrackedServerRun:()=>false,reconcileStaleStopping(){},restoreStaleStopping(){}};
    const result=stoppingIsIdle(id,mc,{getConfig:()=>({dockerMode:'true'}),docker:()=>''});
    assert.equal(result.ok,false);assert.match(result.reason,/socket/);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});
