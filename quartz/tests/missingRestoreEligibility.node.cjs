const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../routes/server/restore.js'),'utf8');
const from=source.indexOf('function resolveGroup('), to=source.indexOf('function publicPlan(',from);
assert.ok(from>0 && to>from);
async function scenario({kind='missing',status=null,free=0,offline=false,siblingLive=false}={}) {
 const old=process.cwd(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'restore-elig-'));process.chdir(dir);
 try {
  for(const d of ['accounts','servers','trashbin'])fs.mkdirSync(d);
  const account={accountId:'owner',email:'a@example.com',servers:['7'],freeServers:free};
  fs.writeFileSync('accounts/email:a.json',JSON.stringify(account));
  if(siblingLive){fs.writeFileSync('accounts/google:a.json',JSON.stringify({accountId:'sibling',email:'a@example.com',servers:['8']}));fs.mkdirSync('servers/8');fs.writeFileSync('servers/8/server.json',JSON.stringify({id:'8',accountId:'sibling'}));}
  if(kind==='live'){fs.mkdirSync('servers/7');fs.writeFileSync('servers/7/server.json',JSON.stringify({id:'7',accountId:'owner'}));}
  if(kind==='incomplete'){fs.mkdirSync('trashbin/7-email:a');fs.writeFileSync('trashbin/7-email:a/world.dat','keep');}
  if(kind==='archive'){fs.mkdirSync('trashbin/7-email:a');fs.writeFileSync('trashbin/7-email:a/server.json',JSON.stringify({id:'7',accountId:'owner'}));}
  const context={fs,require:()=>require('../scripts/stripeSubscriptions.js'),mode:'provider',config:{idOffset:'0',maxServers:'100'},console,
   accountLinking:{getLinkedAccountFiles:()=>siblingLive?['email:a.json','google:a.json']:['email:a.json'],parseAllowedAccounts:()=>[]},
   readJSON:p=>{try{return JSON.parse(fs.readFileSync(p,'utf8'));}catch{return {};}},writeJSON(){},
   stripe:{customers:{list:async()=>{if(offline) throw Error('offline'); return {data:[{id:'c'}]};}},subscriptions:{list:async()=>({data:status?[{id:'s',status}]:[]})}}};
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

test('Stripe outages block restoration with a retry message rather than claiming no subscription',async()=>{const p=await scenario({offline:true,free:1});assert.equal(p.canRestore,false);assert.equal(p.blockers[0].code,'subscription_unavailable');assert.match(p.blockers[0].message,/try again/);});
test('linked logins cannot restore two servers at the same time', () => {
 const start=source.indexOf('router.post("/:id", function'),end=source.indexOf('router.get("/:id/progress"',start);
 let handler, started=0;
 const jobs=new Map([['8',{status:'running',account:'google:a'}]]);
 const context={router:{post:(_path,fn)=>handler=fn},authenticate:()=>({email:'email:a',account:{}}),
  accountLinking:{getLinkedAccountFiles:()=>['email:a.json','google:a.json']},
  readJSON:()=>({accountId:'owner'}),groupClaimsId:()=>true,
  restoreJobs:jobs,entitlementLock:require('../scripts/entitlementLock'),pruneJobs(){},publicJob:j=>j,createJob:(id,account)=>({serverId:id,account,status:'running'}),
  runRestore(){started++;}};
 const resolveStart=source.indexOf('function resolveGroup('),resolveEnd=source.indexOf('function accountIdsOf(',resolveStart);
 vm.runInNewContext(source.slice(resolveStart,resolveEnd)+source.slice(start,end),context);
 const request=()=>{const res={status(n){this.code=n;return this;},json(body){this.body=body;return this;}};handler({params:{id:'7'},body:{}},res);return res;};
 const blocked=request();assert.equal(blocked.code,409);assert.equal(started,0);
 jobs.get('8').status='done';const allowed=request();assert.equal(allowed.code,202);assert.equal(started,1);jobs.get('7').releaseEntitlement();
});

test('a newly created server on a linked login consumes the entitlement needed to restore',async()=>{const p=await scenario({status:'active',siblingLive:true});assert.equal(p.subscription.liveServers,1);assert.equal(p.subscription.required,2);assert.equal(p.canRestore,false);assert.equal(p.blockers[0].code,'insufficient_subscriptions');});
