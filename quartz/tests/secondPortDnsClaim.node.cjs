const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
function fixture({failSecond=false, failWrite=false, failRollback=false, concurrentChange=false, failReconcile=false, existingSubdomain}={}) {
  let handler, count=0, deleted=[], written=null;
  const server=existingSubdomain ? {subdomain:existingSubdomain} : {pendingSubdomain:"example"};
  const security={isSafeDnsLabel:s=>/^[a-z0-9-]+$/i.test(s),curlPostJSON:async()=>{count++;if(count===2 && concurrentChange)server.differentGeyserPort=2;return count===2 && failSecond?{success:false}:{success:true,result:{id:count===1?'aaaa':'bbbb'}}},curlDeleteJSON:async url=>{deleted.push(url.split('/').pop());return {success:!failRollback}}};
  const src=fs.readFileSync(path.join(__dirname,'../routes/server/index.js'),'utf8');
  const start=src.indexOf('router.post("/:id/claimSubdomain"'),end=src.indexOf('router.post("/:id/deleteSubdomain"',start);assert(start>=0&&end>start);
  const context={f:{reconcileBedrockSubdomain:()=>{if(failReconcile)throw Error("reconcile failed")}},router:{post:(_,f)=>handler=f},security,config:{address:'arthmc.xyz',cloudflareZone:'test'},portOffset:10000,readJSON:p=>p.startsWith('servers/')?{...server}:{},utils:{hasAccess:()=>true},fs:{existsSync:()=>true,writeFileSync:(p,s)=>{if(failWrite)throw Error('disk full');written=JSON.parse(s)}},console};
  vm.runInNewContext(src.slice(start,end),context);
  async function call(){const res={code:200,status(n){this.code=n;return this},json(body){this.body=body;return this}};await handler({params:{id:'121'},headers:{username:'user',token:'token'},query:{subdomain:'example',baseUrl:'dallas2'}},res);return res;}
  return {call,deleted,get written(){return written}};
}
test('claims both records before recording the subdomain',async()=>{const a=fixture();const r=await a.call();assert.equal(r.code,200);assert.equal(a.written.subdomain,'example');assert.deepEqual(a.deleted,[])});
test('cleans up the first record if the second fails',async()=>{const a=fixture({failSecond:true});const r=await a.call();assert.equal(r.code,500);assert.deepEqual(a.deleted,['aaaa']);assert.equal(a.written,null)});
test('cleans up both records if saving fails',async()=>{const a=fixture({failWrite:true});const r=await a.call();assert.equal(r.code,500);assert.deepEqual(a.deleted,['bbbb','aaaa'])});
test('reports failed cleanup instead of claiming success',async()=>{const a=fixture({failSecond:true,failRollback:true});const r=await a.call();assert.match(r.body.msg,/cleanup failed/i)});

test('tries both cleanup operations even if one fails',async()=>{const a=fixture({failWrite:true,failRollback:true});const r=await a.call();assert.equal(r.code,500);assert.deepEqual(a.deleted,['bbbb','aaaa'])});

test('preserves server settings changed during DNS creation',async()=>{const a=fixture({concurrentChange:true});const r=await a.call();assert.equal(r.code,200);assert.equal(a.written.differentGeyserPort,2)});

test('keeps a saved subdomain if reconciliation cannot start',async()=>{const a=fixture({failReconcile:true});const r=await a.call();assert.equal(r.code,200);assert.equal(a.written.subdomain,'example');assert.deepEqual(a.deleted,[])});

test('repeating a completed claim returns success without changing DNS',async()=>{const a=fixture({existingSubdomain:'example'});const r=await a.call();assert.equal(r.code,200);assert.equal(r.body.msg,'Done');assert.deepEqual(a.deleted,[]);assert.equal(a.written,null)});

test('a successful claim clears the pending marker',async()=>{const a=fixture();await a.call();assert.equal(a.written.pendingSubdomain,undefined)});
