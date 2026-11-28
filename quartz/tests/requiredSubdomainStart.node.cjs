const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../routes/server/index.js'),'utf8');
const start=source.indexOf('router.post(`/:id/state/:state`'), end=source.indexOf('\nrouter.',start+1);
assert.ok(start>=0 && end>start);
function request(server,state){let handler,run=0;const context={router:{post:(_,fn)=>handler=fn},readJSON:p=>p.startsWith('servers/')?server:{token:'t'},utils:{hasAccess:()=>true},f:{resetWatchdogFailures(){},run(){run++},stopAsync(_id,fn){fn()}},console:{log(){}}};vm.runInNewContext(source.slice(start,end),context);const res={code:200,status(n){this.code=n;return this},json(body){this.body=body;return this}};handler({headers:{username:'u',token:'t'},params:{id:'7',state}},res);return {res,run};}
test('pending subdomains block start and restart',()=>{for(const state of ['start','restart']){const r=request({pendingSubdomain:'example'},state);assert.equal(r.res.code,409);assert.equal(r.run,0)}});
test('a claimed subdomain allows start',()=>{const r=request({subdomain:'example'},'start');assert.equal(r.res.code,202);assert.equal(r.run,1)});
