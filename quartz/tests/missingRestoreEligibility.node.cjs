const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../routes/server/restore.js'),'utf8');
const from=source.indexOf('function resolveGroup('), to=source.indexOf('function publicPlan(',from);
assert.ok(from>0 && to>from);
async function scenario({kind='missing',status=null,free=0}={}) {
 const old=process.cwd(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'restore-elig-'));process.chdir(dir);
 try {
  for(const d of ['accounts','servers','trashbin'])fs.mkdirSync(d);
  const account={accountId:'owner',email:'a@example.com',servers:['7'],freeServers:free};
  fs.writeFileSync('accounts/email:a.json',JSON.stringify(account));
  if(kind==='live'){fs.mkdirSync('servers/7');fs.writeFileSync('servers/7/server.json',JSON.stringify({id:'7',accountId:'owner'}));}
  if(kind==='incomplete'){fs.mkdirSync('trashbin/7-email:a');fs.writeFileSync('trashbin/7-email:a/world.dat','keep');}
  if(kind==='archive'){fs.mkdirSync('trashbin/7-email:a');fs.writeFileSync('trashbin/7-email:a/server.json',JSON.stringify({id:'7',accountId:'owner'}));}
  const context={fs,mode:'provider',config:{idOffset:'0',maxServers:'100'},console,
   accountLinking:{getLinkedAccountFiles:()=>['email:a.json'],parseAllowedAccounts:()=>[]},
   readJSON:p=>{try{return JSON.parse(fs.readFileSync(p,'utf8'));}catch{return {};}},writeJSON(){},
   stripe:{customers:{list:async()=>({data:[{id:'c'}]})},subscriptions:{list:async()=>({data:status?[{id:'s',status}]:[]})}}};
  vm.createContext(context);vm.runInContext(source.slice(from,to)+'\nthis.build=buildRestorePlan;',context);
  const result = await context.build('email:a',account,'7');
  if(kind==='incomplete') assert.equal(fs.readFileSync('trashbin/7-email:a/world.dat','utf8'),'keep');
  return result;
 } finally {process.chdir(old);fs.rmSync(dir,{recursive:true,force:true});}
}
test('missing server requires one entitlement, blocks unpaid and permits paid or free',async()=>{
 let p=await scenario();assert.equal(p.kind,'missing');assert.equal(p.subscription.required,1);assert.equal(p.canRestore,false);assert.equal(p.blockers[0].code,'no_subscription');
 for(const opts of [{status:'incomplete'},{status:'incomplete_expired'}]){p=await scenario(opts);assert.equal(p.canRestore,false);}
 for(const opts of [{status:'active'},{status:'trialing'},{free:1}]){p=await scenario(opts);assert.equal(p.canRestore,true);assert.equal(p.subscription.required,1);}
});
test('existing live and archived restores still require exactly one entitlement',async()=>{
 for(const kind of ['live','archive']) {let p=await scenario({kind});assert.equal(p.subscription.required,1);assert.equal(p.canRestore,false);p=await scenario({kind,status:'active'});assert.equal(p.subscription.required,1);assert.equal(p.canRestore,true);}
});

test('checking an incomplete archive preserves it and blocks restore',async()=>{const p=await scenario({kind:'incomplete',status:'active'});assert.equal(p.kind,'archive');assert.ok(p.blockers.some(b=>b.code==='archive_incomplete'));assert.equal(p.canRestore,false);});
