const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const express = require('express');
if (typeof globalThis.crypto === 'undefined') globalThis.crypto = require('node:crypto').webcrypto;
const survey = require('../scripts/portSurvey.js');
const catalog = require('../scripts/agentCatalog.js');

function write(file, text) { fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,text); }
function fixture(fn) { const old=process.cwd(), tmp=fs.mkdtempSync(path.join(os.tmpdir(),'portsurvey-')); process.chdir(tmp); return Promise.resolve().then(fn).finally(()=>{process.chdir(old);fs.rmSync(tmp,{recursive:true,force:true});}); }
const docker = async () => ({status:'ok',truncated:false,mappings:[{serverId:'100',protocol:'tcp',containerPort:10100,hostPort:10100,bindAddress:'0.0.0.0'},{serverId:'133',protocol:'udp',containerPort:10133,hostPort:10133,bindAddress:'0.0.0.0'},{serverId:null,protocol:'udp',containerPort:80,hostPort:10133,bindAddress:'127.0.0.1'}]});
const sockets=()=>({status:'ok',truncated:false,sockets:[{protocol:'udp',port:10133,ipVersion:4}]});
function args() { return {config:{nodeName:'test',idOffset:'100',maxServers:'50'},getState:id=>id==='100'?'true':'false',checkerSlots:[50000,50001,50002],collectDocker:docker,collectSockets:sockets}; }
function setup() {
 for(const id of ['100','133','166']) write(`servers/${id}/server.json`,JSON.stringify({software:'paper',privateKey:'NEVER_EXPOSE'}));
 write('servers/100/server.properties','server-port=10100\nsecret=NEVER_EXPOSE\n');
 write('servers/100/plugins/Geyser-Spigot.jar','');
 write('servers/100/plugins/Geyser-Spigot/config.yml','bedrock:\n  port: 10100\nremote:\n  port: 25565\nsecret: NEVER_EXPOSE\n');
 write('servers/100/plugins/voicechat-bukkit.jar','');
 write('servers/100/plugins/voicechat/voicechat-server.properties','port=10133\npassword=NEVER_EXPOSE\n');
 write('servers/100/plugins/Dynmap.jar',''); write('servers/100/plugins/dynmap/configuration.txt','webserver-port: 10166\n');
 write('servers/100/plugins/BlueMap.jar',''); write('servers/100/plugins/BlueMap/webserver.conf','port: 10166\n');
}
test('peekState returns unknown without initializing stopped-state bookkeeping', () => {
 const code=fs.readFileSync(path.join(__dirname,'../scripts/mc.js'),'utf8');
 const start=code.indexOf('function peekState(id) {'), end=code.indexOf('\n}',start)+2;
 assert(start>=0 && end>start); const ctx={states:[]}; vm.runInNewContext(code.slice(start,end),ctx);
 assert.equal(ctx.peekState('42'),null); assert.equal(Object.hasOwn(ctx.states,'42'),false);
 ctx.states['42']='false'; assert.equal(ctx.peekState('42'),'false');
});
test('an unavailable checker-slot list is explicit and marks the report partial',()=>fixture(async()=>{
 setup(); const r=await survey.survey({...args(),checkerSlots:null}); assert.equal(r.reserved.modpackCheckerIds,null); assert.equal(r.partial,true);
}));
test('reports configured ports and presence without returning private contents',()=>fixture(async()=>{
 setup(); const r=await survey.survey(args()), s=r.servers.find(x=>x.id==='100');
 assert.equal(s.state,'true'); assert.equal(s.configured.game.port,10100); assert.equal(s.configured.geyserSpigot.port,10100); assert.equal(s.configured.voice.port,10133); assert.equal(s.configured.dynmap.port,10166); assert.equal(s.configured.bluemap.port,10166);
 assert.equal(s.installed.geyser,'detected'); assert.equal(s.installed.voice,'detected'); assert.equal(s.expectedLaunch.mapTcp,10166); assert.equal(s.expectedLaunch.geyserTcp,10133); assert.equal(s.expectedLaunch.geyserUdp,10133); assert.equal(s.expectedLaunch.voiceUdp,10166); assert.equal(s.published.mappings[0].protocol,'tcp'); assert.equal(s.listeners,'unknown'); assert.doesNotMatch(JSON.stringify(r),/NEVER_EXPOSE/);
 assert.equal(r.servers.find(x=>x.id==='133').state,'false'); assert.equal(r.servers.find(x=>x.id==='133').configured.game.status,'missing'); assert.equal(r.range.firstId,100); assert.equal(r.reserved.sftpPort,10199);
 assert.equal(r.reserved.modpackCheckerIds.join(','),'50000,50001,50002');
}));
test('Docker inspection keeps only mount-associated port bindings and reports failure',()=>fixture(async()=>{
 setup(); const id='a'.repeat(64); const source=path.resolve('servers/100');
 const run=async args=>args[0]==='ps'?id+'\n':JSON.stringify([{Source:source,Destination:'/server'},{Source:'/secret/NEVER_EXPOSE',Destination:'/unrelated'}])+'\t'+JSON.stringify({'10100/tcp':[{HostIp:'0.0.0.0',HostPort:'10100'}],'10133/udp':[{HostIp:'::',HostPort:'10133'}]})+'\n';
 const found=await survey.dockerEvidence(path.resolve('servers'),run); assert.equal(found.status,'ok'); assert.equal(found.mappings.length,2); assert.equal(found.mappings[0].serverId,'100'); assert.equal(found.mappings[1].protocol,'udp'); assert.doesNotMatch(JSON.stringify(found),/NEVER_EXPOSE/);
 assert.equal((await survey.dockerEvidence(path.resolve('servers'),async()=>null)).status,'unavailable');
 assert.equal((await survey.dockerEvidence(path.resolve('servers'),async()=> 'unexpected-output')).status,'partial');
}));
test('distinguishes structural and Docker overlaps by TCP and UDP',()=>fixture(async()=>{
 setup(); const r=await survey.survey(args());
 assert(r.structuralOverlaps.items.some(x=>x.protocol==='udp'&&x.port===10133&&x.claims.some(c=>c.service==='voice/geyser')&&x.claims.some(c=>c.service==='game')));
 assert(r.structuralOverlaps.items.some(x=>x.protocol==='tcp'&&x.port===10166&&x.claims.some(c=>c.service==='map')&&x.claims.some(c=>c.service==='game')));
 assert(r.structuralOverlaps.items.some(x=>x.protocol==='tcp'&&x.port===10199&&x.claims.some(c=>c.service==='sftp')));
 assert(r.configuredOverlaps.items.some(x=>x.protocol==='tcp'&&x.port===10166&&x.claims.some(c=>c.service==='dynmap')&&x.claims.some(c=>c.service==='bluemap')));
 assert(!r.publishedOverlaps.items.some(x=>x.protocol==='tcp'&&x.port===10133)); assert(r.publishedOverlaps.items.some(x=>x.protocol==='udp'&&x.port===10133));
 const many=survey.conflicts(Array.from({length:21},(_,id)=>({serverId:String(id),protocol:'tcp',port:1234})),'potential'); assert.equal(many.truncated,true); assert.equal(many.items[0].claims.length,20);
}));
test('reports ambiguous, missing, malformed, unsafe and partial data without guessing',()=>fixture(async()=>{
 setup(); write('servers/100/server.properties','server-port=10100\nserver-port=12345\n'); fs.unlinkSync('servers/133/server.json'); write('servers/166/server.json','{bad');
 const r=await survey.survey({...args(),collectDocker:async()=>({status:'unavailable',mappings:[],truncated:false}),collectSockets:()=>({status:'partial',failed:['tcp'],truncated:false,sockets:[]})});
 assert.equal(r.servers[0].configured.game.status,'ambiguous'); assert.equal(r.servers[1].error,'server_metadata_missing'); assert.equal(r.servers[2].error,'server_metadata_invalid'); assert.equal(r.partial,true); assert.equal(r.docker.status,'unavailable');
 fs.unlinkSync('servers/100/server.properties'); fs.symlinkSync('/etc/passwd','servers/100/server.properties'); assert.equal(survey.property(path.resolve('servers/100'),'server.properties','server-port','=').status,'unsafe');
}));
test('bounds pages and keeps fleet collision checks across pages',()=>fixture(async()=>{
 setup(); const r=await survey.survey({...args(),offset:0,limit:1}); assert.equal(r.servers.length,1); assert.equal(r.pagination.nextOffset,1); assert(r.structuralOverlaps.items.some(x=>x.port===10133));
 const second=await survey.survey({...args(),offset:1,limit:1}); assert.equal(second.servers[0].id,'133'); assert.equal(second.pagination.nextOffset,2);
}));
test('GET route inherits admin authentication and is registered as an MCP read tool',()=>fixture(async()=>{
 setup(); write('accounts/email:admin.json',JSON.stringify({token:'ok',adminAccess:true})); write('accounts/email:user.json',JSON.stringify({token:'ok',adminAccess:false}));
 const utils={getConfig:()=>({mode:'provider',stripeKey:'unused',idOffset:'100',maxServers:'50'}),readJSON:p=>{try{return JSON.parse(fs.readFileSync(p));}catch{return {};}}};
 const code=fs.readFileSync(path.join(__dirname,'../routes/agent.js'),'utf8'), sandbox={module:{exports:{}},console,require:n=>{
   if(n==='express')return express; if(['fs','path','zlib','dns'].includes(n))return require(n); if(n==='stripe')return()=>({}); if(n.endsWith('/utils.js'))return utils; if(n.endsWith('/agentCatalog.js'))return catalog; if(n.endsWith('/portSurvey.js'))return {survey:input=>survey.survey({...input,collectDocker:docker,collectSockets:sockets})}; if(n.endsWith('/mc.js'))return {getState:()=>{throw Error('must not initialize state')},peekState:id=>id==='100'?'true':null}; if(n.endsWith('/modpackChecker.js'))return {checkServerIds:()=>[50000,50001,50002]}; if(n.endsWith('/package.json'))return {version:'test'}; return {};
 }}; vm.runInNewContext(code,sandbox); const router=sandbox.module.exports;
 const call=(headers={})=>new Promise((resolve,reject)=>{const req={method:'GET',url:'/node/port-survey',originalUrl:'/agent/node/port-survey',headers,query:{},socket:{remoteAddress:'192.0.2.8'}};const res={statusCode:200,status(n){this.statusCode=n;return this},json(body){resolve({status:this.statusCode,body})}};router(req,res,e=>e?reject(e):resolve({status:404}));});
 assert.equal((await call()).status,401); assert.equal((await call({username:'email:user',token:'ok'})).status,401); assert.equal((await call({username:'email:admin',token:'wrong'})).status,401); const good=await call({username:'email:admin',token:'ok'}); assert.equal(good.status,200); assert.equal(good.body.servers[0].state,'true'); assert.equal(good.body.servers[1].state,'unknown'); assert.equal(good.body.reserved.modpackCheckerIds.join(','),'50000,50001,50002');
 const tool=catalog.TOOLS_BY_NAME.get('get_node_port_survey'); assert.equal(tool.route,'/node/port-survey'); assert(router.stack.some(layer=>layer.route?.path===tool.route&&layer.route.methods.get));
 // Exercise the actual MCP dispatch over HTTP; loopback is trusted by the
 // existing boundary, while the direct route checks above exercise admin auth.
 const mcpCode=fs.readFileSync(path.join(__dirname,'../routes/mcp.js'),'utf8');
 const mcpSandbox={module:{exports:{}},console,setTimeout,clearTimeout,URLSearchParams,crypto:require('node:crypto').webcrypto,require:n=>{
   if(n==='./agent.js') return router; if(n.endsWith('/agentCatalog.js')) return catalog; if(n.endsWith('/agentActions.js')) return {lowRiskActions:()=>[]}; if(n.endsWith('/package.json')) return {version:'test'}; return require(n);
 }};
 vm.runInNewContext(mcpCode,mcpSandbox); const app=express(); app.use(express.json()); app.use('/mcp',mcpSandbox.module.exports);
 const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 try {
   const rpc=async(method,params)=>{const response=await fetch(`http://127.0.0.1:${server.address().port}/mcp`,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}); assert.equal(response.status,200); return response.json();};
   const list=await rpc('tools/list',{}), listed=list.result.tools.find(t=>t.name==='get_node_port_survey'); assert.equal(listed.annotations.readOnlyHint,true);
   const result=await rpc('tools/call',{name:'get_node_port_survey',arguments:{offset:0,limit:1}}); assert.equal(result.result.isError,false); const report=JSON.parse(result.result.content[0].text); assert.equal(report.servers.length,1); assert.equal(report.pagination.nextOffset,1);
 } finally { await new Promise(resolve=>server.close(resolve)); }
}));
