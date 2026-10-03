const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const http = require('http');
const express = require('express');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { createCloneAccess } = require('../scripts/staffCloneAccess.js');
const catalog = require('../scripts/agentCatalog.js');
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;
const root = path.resolve(__dirname, '..');
const quiet = { log() {}, error() {}, warn() {} };
function load(file, overrides = {}) {
  const absolute = path.join(root, file);
  const localRequire = require('module').createRequire(absolute);
  const sandbox = { module: { exports: {} }, console: quiet, Buffer, URL, URLSearchParams,
    process, setTimeout, clearTimeout, setInterval: (fn, ms) => setInterval(fn, ms).unref(), clearInterval, crypto: crypto.webcrypto,
    require(name) {
      if (name in overrides) return overrides[name];
      if (name.endsWith('/utils.js') || name === './utils.js') return overrides.utils;
      if (name.endsWith('/mc.js') || name === './mc.js') return overrides.mc;
      if (name.endsWith('/files.js') && !name.startsWith('./')) return overrides.files || {};
      if (name === 'stripe') return () => ({});
      if (/\/(ftp|stats|backups|schedules|commands|accountLinking|bootCheck)\.js$/.test(name)) return {};
      if (name.endsWith('/security/rce.js')) return { getFileAccessKey: () => 'fixture-key', isSafeStartupFlags: () => true };
      if (name === './commands.js' || name === './files.js' || name === './subdomainCleanup') return {};
      return localRequire(name);
    } };
  vm.runInNewContext(fs.readFileSync(absolute, 'utf8'), sandbox, { filename: absolute });
  return sandbox.module.exports;
}
function fixture(fn) {
  return async t => {
    const cwd = process.cwd(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-access-'));
    process.chdir(tmp);
    for (const dir of ['accounts','servers/51000/config','servers/5','assets/uploads','logs']) fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync('config.txt', 'mode=provider\nstripeKey=unused\nidOffset=0\nmaxServers=8\nenableVirusScan=false\nnodeName=eu-germany-1\naddress=eu-de-1.arthmc.xyz\nobserverUrl=https://observer.example\n');
    const put = (file,data) => fs.writeFileSync(file,JSON.stringify(data));
    put('accounts/email:admin.json',{accountId:'admin',adminAccess:true,token:'admin-fixture',servers:[],email:'admin@example'});
    put('accounts/email:other.json',{accountId:'other',adminAccess:false,token:'other-fixture',servers:['5'],email:'other@example'});
    put('servers/51000/server.json',{id:'51000',staffClone:true,adminServer:true,software:'fabric',version:'26.2',name:'Test clone',allowedAccounts:'',clone:{sourceId:'5'},storageLimitGB:17});
    put('servers/5/server.json',{id:'5',name:'Customer',accountId:'other',allowedAccounts:'',software:'fabric',version:'26.2'});
    fs.writeFileSync('servers/51000/config/example.properties','port=61033\n');
    fs.writeFileSync('servers/51000/server.properties','motd=clone\n');
    put('logs/subscriptions.json',[{owner:'email:admin.json',subscriptions:[{status:'canceled',current_period_end:1}]}]);
    const utils=load('scripts/utils.js');
    const runs=[], inputs=[]; let state='false';
    const mc={ getState:()=>state, checkServer:id=>({state,software:'fabric'}),
      run:(...args)=>runs.push(args),stop:(...args)=>{runs.push(args);state='false';},
      readTerminal:()=> 'CLONE-CONSOLE', writeTerminal:(id,cmd)=>inputs.push([id,cmd]),getTerminalTail:()=> 'CLONE-CONSOLE' };
    const files={readFilesRecursiveAsync:async()=>['example.properties:servers/51000/config/example.properties:11']};
    const access=createCloneAccess(utils,mc);
    const filesRouter=load('routes/server/files.js',{utils,mc,files});
    const terminal=load('routes/server/terminal.js',{utils,mc,files});
    const settings=load('routes/server/settings.js',{utils,mc,files});
    const serverRouter=load('routes/server/index.js',{utils,mc,files,'./files.js':filesRouter,'./terminal.js':terminal,'./settings.js':settings,
      './proxy.js':express.Router(),'./scheduler.js':express.Router(),'./access.js':express.Router()});
    const info=load('routes/info.js',{utils,mc,files,'../scripts/freeSlots.js':{freeSlotCoveredServers:()=>new Set()}});
    const app=express();app.use(express.json());app.use('/server',serverRouter);app.use('/info',info);
    const server=http.createServer(app);await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const base=`http://127.0.0.1:${server.address().port}`;
    const headers={username:'email:admin',token:'admin-fixture','Content-Type':'application/json'};
    const request=(url,method='GET',body,custom=headers)=>fetch(base+url,{method,headers:custom,body:body===undefined?undefined:JSON.stringify(body)});
    try {await fn({t,tmp,utils,mc,access,app,base,request,headers,put,runs,inputs,setState:x=>{state=x;}});}
    finally {server.closeAllConnections();await new Promise(r=>server.close(r));process.chdir(cwd);fs.rmSync(tmp,{recursive:true,force:true});}
  };
}

test('admin claims idempotently; list and ordinary Files/Terminal/settings/lifecycle work without changing customer or account slots',fixture(async({request,utils,runs,inputs})=>{
  const source=fs.readFileSync('servers/5/server.json');const account=fs.readFileSync('accounts/email:admin.json');
  assert.equal((await request('/server/51000/files/read/config*example.properties')).status,403);
  for(let i=0;i<2;i++) assert.equal((await request('/server/51000/clone/claim','POST',{})).status,200);
  assert.equal(utils.readJSON('servers/51000/server.json').allowedAccounts,'admin');
  const list=await (await request('/info/servers')).json();assert.equal(list.length,1);assert.equal(list[0].id,'51000');assert.equal(list[0].isStandard,true);
  assert.equal((await request('/server/51000/files')).status,200);
  assert.equal((await (await request('/server/51000/files/read/config*example.properties')).json()).content,'port=61033\n');
  assert.equal((await request('/server/51000/files/write/config*example.properties','POST',{content:'port=61033\nchanged=true\n'})).status,200);
  assert.equal((await request('/server/51000/terminal')).status,200);
  assert.equal((await request('/server/51000/terminal?cmd=say%20test','POST',{})).status,200);assert.equal(inputs[0][1],'say test');
  assert.equal((await request('/server/51000/settings')).status,200);
  assert.equal((await request('/server/51000/settings','POST',{desc:'Experiment',newName:'Renamed',javaVersion:'25'})).status,200);
  assert.equal((await request('/server/51000/state/start','POST',{})).status,202);assert.equal(runs[0][6],false);
  assert.equal((await request('/server/51000/state/stop','POST',{})).status,202);assert.equal(runs[1][1].gracefulOnly,true);
  assert.deepEqual(fs.readFileSync('servers/5/server.json'),source);assert.deepEqual(fs.readFileSync('accounts/email:admin.json'),account);
  const clone=utils.readJSON('servers/51000/server.json');assert.equal(clone.staffClone,true);assert.equal(clone.adminServer,true);assert.equal(clone.accountId,undefined);assert.equal(clone.productID,undefined);assert.equal(clone.clone.sourceId,'5');
}));

test('nonadmins, invalid sessions, wrong node accounts and customer IDs cannot claim; demotion revokes list, console and keyed downloads',fixture(async({request,put,utils})=>{
  const ordinary={username:'email:other',token:'other-fixture','Content-Type':'application/json'};
  for(const creds of [ordinary,{}, {username:'email:admin',token:'wrong'}, {username:'../outside',token:'admin-fixture'}]) assert.equal((await request('/server/51000/clone/claim','POST',{},creds)).status,403);
  assert.equal((await request('/server/5/clone/claim','POST',{})).status,404);
  assert.equal((await request('/server/51000/clone/claim','POST',{})).status,200);
  assert.equal((await request('/server/51000/files/download/config*example.properties?key=fixture-key','GET',undefined,{})).status,403);
  assert.equal((await request('/server/51000/files/download/config*example.properties?key=fixture-key')).status,200);
  const admin=utils.readJSON('accounts/email:admin.json');admin.adminAccess=false;put('accounts/email:admin.json',admin);
  assert.equal((await (await request('/info/servers')).json()).length,0);
  for(const route of ['terminal','settings','files/read/config*example.properties','files/download/config*example.properties?key=fixture-key','files/mainfolder?key=fixture-key','']) assert.equal((await request('/server/51000/'+route)).status,403,route);
  assert.equal(utils.hasAccess('admin-fixture',admin,51000),false);
  // A forged account.servers entry never creates clone access.
  const other=utils.readJSON('accounts/email:other.json');other.servers.push('51000');put('accounts/email:other.json',other);
  const list=await (await request('/info/servers','GET',undefined,ordinary)).json();assert.equal(list.some(x=>x.id==='51000'),false);
}));

test('clone sharing, customer deletion, auto-start controls and metadata mutation routes refuse while safe file edits remain usable',fixture(async({request,setState})=>{
  await request('/server/51000/clone/claim','POST',{});
  for(const [url,method,body] of [
    ['allowAccount?accountId=other','POST',{}],['','DELETE',{}],['settings/setAutoUpdate','POST',{autoUpdate:true}],['scheduler','POST',{}],['claimSubdomain?subdomain=clone','POST',{}],['backups','GET'],
    ['files/write/server%2ejson','POST',{content:'{}'}],['files/delete/server.json','POST',{}],['files/rename','POST',{from:'config',to:'server.json'}],['files/move','POST',{from:'server.json',to:'config'}],['files/upload/*?filename=server.json','POST',{}]
  ]) assert.equal((await request('/server/51000/'+url,method,body)).status,403,url);
  fs.symlinkSync(path.resolve('servers/5'),'servers/51000/outside');
  assert.equal((await request('/server/51000/files/read/outside*server.json')).status,400);
  assert.equal((await request('/server/51000/files/write/outside*server.json','POST',{content:'{}'})).status,400);
  setState('true');assert.equal((await request('/server/51000/files/write/config*example.properties','POST',{content:'x'})).status,409);
}));

test('stopped clone extracts ordinary mod zips and blocks archive traversal, links and identity replacement',fixture(async({request})=>{
  await request('/server/51000/clone/claim','POST',{});
  const source=fs.readFileSync('servers/5/server.json');
  const cloneMetadata=fs.readFileSync('servers/51000/server.json');
  const input=path.resolve('assets/uploads/zip-fixture');fs.mkdirSync(input,{recursive:true});
  fs.writeFileSync(path.join(input,'example.jar'),'mod bytes');
  let zipped=spawnSync('zip',['-q','-r',path.resolve('servers/51000/mods.zip'),'.'],{cwd:input});
  assert.equal(zipped.status,0,zipped.stderr.toString());
  let response=await request('/server/51000/files/extract/mods.zip','POST',{});
  const body=await response.text();assert.equal(response.status,200,body);
  const events=body.trim().split('\n').filter(Boolean).map(JSON.parse);
  assert.ok(events.some(event=>event.msg==='Done'));
  assert.equal(fs.readFileSync('servers/51000/mods/example.jar','utf8'),'mod bytes');

  fs.mkdirSync(path.join(input,'a','b'),{recursive:true});fs.writeFileSync(path.join(input,'a','b','cde'),'escape attempt');
  zipped=spawnSync('zip',['-q','-r',path.resolve('servers/51000/traversal.zip'),'a'],{cwd:input});
  assert.equal(zipped.status,0,zipped.stderr.toString());
  const traversalArchive=path.resolve('servers/51000/traversal.zip');
  const bytes=fs.readFileSync(traversalArchive), validName=Buffer.from('a/b/cde'), escapedName=Buffer.from('../../x');
  let replacements=0;
  for(let i=0;i<=bytes.length-validName.length;i++) if(bytes.subarray(i,i+validName.length).equals(validName)) { escapedName.copy(bytes,i);replacements++;i+=validName.length-1; }
  assert.ok(replacements>=2,'patches both ZIP local and central directory names');fs.writeFileSync(traversalArchive,bytes);
  response=await request('/server/51000/files/extract/traversal.zip','POST',{});
  assert.equal(response.status,400);assert.match((await response.json()).msg,/path|outside the clone/);
  assert.equal(fs.existsSync('servers/x'),false);

  fs.mkdirSync(path.join(input,'linked'));
  fs.symlinkSync('../../../../outside-secret',path.join(input,'linked','escape'));
  zipped=spawnSync('zip',['-q','-r','-y',path.resolve('servers/51000/linked.zip'),'linked'],{cwd:input});
  assert.equal(zipped.status,0,zipped.stderr.toString());
  response=await request('/server/51000/files/extract/linked.zip','POST',{});
  assert.equal(response.status,400);assert.match((await response.json()).msg,/symbolic link/);

  zipped=spawnSync('zip',['-q','-r',path.resolve('servers/51000/server.json.zip'),'.'],{cwd:input});
  assert.equal(zipped.status,0,zipped.stderr.toString());
  response=await request('/server/51000/files/extract/server.json.zip','POST',{});
  assert.equal(response.status,400);assert.match((await response.json()).msg,/protected/);
  assert.deepEqual(fs.readFileSync('servers/51000/server.json'),cloneMetadata);
  assert.deepEqual(fs.readFileSync('servers/5/server.json'),source);
}));

test('clone ZIP entry validation rejects traversal and Windows absolute paths',async()=>{
  const {validateEntryName}=require('../scripts/staffCloneArchive.js');
  for(const name of ['../outside','world/../../outside','C:\\outside','\\\\host\\share']) assert.throws(()=>validateEntryName(name),/outside the clone/);
  assert.deepEqual(validateEntryName('world/region/r.0.0.mca'),['world','region','r.0.0.mca']);
});

test('MCP catalog exposes a credential-free link to the implemented Observer route and refuses customer IDs',fixture(async({utils,mc,app,base})=>{
  const registry={lowRiskActions:()=>[],get:()=>null};
  const agent=load('routes/agent.js',{utils,mc,'../scripts/agentActions.js':registry,'./server/restore.js':{},'../scripts/stripe.js':{},'../scripts/backupInspection.js':{}});
  const mcp=load('routes/mcp.js',{'./agent.js':agent,'../scripts/agentActions.js':registry});
  app.use('/mcp',mcp);
  let id=0;
  const rpc=async(method,params)=>{
    const response=await fetch(base+'/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params})});
    assert.equal(response.status,200);return response.json();
  };
  const list=await rpc('tools/list',{});assert.ok(list.result.tools.some(x=>x.name==='get_clone_access_link'));
  const reply=await rpc('tools/call',{name:'get_clone_access_link',arguments:{id:'51000'}});assert.equal(reply.result.isError,false);
  const result=JSON.parse(reply.result.content[0].text),url=new URL(result.url);
  assert.equal(url.origin,'https://observer.example');assert.equal(url.pathname,'/clone-access');assert.equal(url.searchParams.get('cloneId'),'51000');assert.equal(url.searchParams.get('userNode'),'https://eu-germany-1.arthmc.xyz/');
  assert.deepEqual([...url.searchParams.keys()].sort(),['cloneId','userNode']);assert.ok(fs.existsSync(path.resolve(root,'../observer/src/routes/clone-access/+page.svelte')));
  const denied=await rpc('tools/call',{name:'get_clone_access_link',arguments:{id:'5'}});assert.equal(denied.result.isError,true);
}));

test('Observer rejects credential-bearing/unknown node URLs and selects the normal port-slug page',async()=>{
  const {trustedCloneTarget,selectClone}=await import('../../observer/src/lib/scripts/cloneAccess.mjs');
  const valid='https://eu-germany-1.arthmc.xyz/';
  const search=node=>new URLSearchParams({cloneId:'51000',userNode:node}).toString();
  assert.equal(trustedCloneTarget(search('https://outside.example/'),[valid]),null);
  assert.equal(trustedCloneTarget(search('https://user:pass@eu-germany-1.arthmc.xyz/'),[valid]),null);
  assert.equal(trustedCloneTarget(search(valid+'other'),[valid]),null);
  assert.equal(trustedCloneTarget(search(valid),[valid]).userNode,valid);
  const stored=new Map([['serverSubdomain','customer'],['pendingCloneAccess','pending']]);
  const storage={setItem:(k,v)=>stored.set(k,String(v)),removeItem:k=>stored.delete(k)};
  assert.equal(selectClone(storage,{id:'51000',software:'fabric',version:'26.2',name:'Clone'}),'/server/61000');
  assert.equal(stored.get('serverID'),'51000');assert.equal(stored.has('pendingCloneAccess'),false);assert.equal(stored.has('serverSubdomain'),false);assert.equal(stored.get('serverStaffClone'),'true');
});
