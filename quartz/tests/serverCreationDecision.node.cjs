const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { decide } = require('../scripts/serverCreationDecision');
const stripeSubscriptions = require('../scripts/stripeSubscriptions');
const entitlementLock = require('../scripts/entitlementLock');
const routeSource = fs.readFileSync(path.join(__dirname, '../routes/server/index.js'), 'utf8');
const start = routeSource.indexOf('router.post(`/new/:id`'), end = routeSource.indexOf('router.delete(`/:id`', start);
assert.ok(start >= 0 && end > start);
const before = fs.readFileSync(path.join(__dirname,'fixtures/newServerRoute.before.js'),'utf8');
const legacy = {
  ownsSlot: (account,id)=>JSON.stringify(account.servers).includes(id),
  creationBranch: (mode,account,max,count)=>{
    if ((mode==='solo' || (account.servers.length==account.freeServers && account.freeServers>0)) && (max>count || max==undefined || count==undefined)) return 'free';
    return max<count ? 'capacity' : 'stripe';
  },
  stripeEligible: (subs,free,full)=>subs+free>full,
};
function run(source, scenario) {
  return new Promise((resolve,reject) => {
    const events=[], records = new Map(Object.entries({
      'accounts/email:test.json': JSON.stringify({accountId:'owner',token:'good',servers:['7'],freeServers:scenario.free ?? 0,email:'a@example'}),
      'assets/data.json':'{}','logs/subscriptions.json':'[]',...(scenario.records || {}),
    }));
    const fakeFs = {
      existsSync(file) { events.push(['exists',file]); return records.has(file); },
      readdirSync(dir) { events.push(['readdir',dir]); return scenario.folders || []; },
      mkdirSync(dir) { events.push(['mkdir',dir]); },
    };
    const stripe={customers:{list(options,cb){ events.push(['customers',options.email]); setImmediate(()=>cb(scenario.customerError ? new Error('customer') : null,scenario.customers || {data:[]})); }},
      subscriptions:{list(options,cb){ events.push(['subscriptions',options.customer]); setImmediate(()=>{ if(scenario.changeDuringStripe) records.set('servers/7/server.json',JSON.stringify({id:'7',accountId:'other'})); cb(scenario.subscriptionError ? new Error('subscription') : null,(scenario.byCustomer && scenario.byCustomer[options.customer]) || scenario.subscriptions || {data:[]}); }); }}};
    let handler;
    const context={router:{post:(_p,fn)=>handler=fn},fs:fakeFs,mode:scenario.mode || 'provider',config:{maxServers:scenario.max ?? 100},stripe,
      creationSurvey:legacy,creationDecision:{decide}, stripeSubscriptions, entitlementLock, accountLinking:{getLinkedAccountFiles:(name)=>scenario.linked || [name+'.json'],parseAllowedAccounts:s=>String(s.allowedAccounts||'').split(',')}, console:{log(){},error(){}},
      readJSON(file){events.push(['read',file]);try{return JSON.parse(records.get(file) || '{}');}catch{return {};}},
      writeJSON(file,data){events.push(['write',file,JSON.parse(JSON.stringify(data))]);records.set(file,JSON.stringify(data));},
      schedules:{createTask(...args){events.push(['schedule',...args]);}}, security:{refreshKeys(){events.push(['keys']);}},
      ftp:{startFtpServer(){events.push(['ftp']);}},deferFirstRun(id,body){events.push(['defer',id,body]);},
    };
    vm.runInNewContext(source,context);
    const req={params:{id:'7'},headers:{username:'email:test',token:scenario.token ?? 'good'},body:scenario.body === 'missing' ? undefined : (scenario.body || {name:'World',software:'paper',version:'1'})};
    const res={statusCode:200,header(...v){events.push(['header',...v]);},status(n){this.statusCode=n;return this;},json(body){resolve({status:this.statusCode,body:JSON.parse(JSON.stringify(body)),events});},send(body){resolve({status:this.statusCode,body:JSON.parse(JSON.stringify(body)),events});}};
    try { handler(req,res); } catch(e){ reject(e); }
  });
}
const scenarios=[
  ['invalid credentials precede occupied slot',{token:'bad',records:{'servers/7/server.json':'{}'}}],
  ['occupied slot before ownership',{records:{'servers/7/server.json':'{}'}}],
  ['unowned slot',{records:{'accounts/email:test.json':JSON.stringify({accountId:'owner',token:'good',servers:['8'],freeServers:1})}}],
  ['node at capacity',{max:0,folders:['0'],records:{'servers/0/server.json':'{}'}}],
  ['free slot including side effects',{free:1}],
  ['missing customer',{}],
  ['customer error',{customerError:true}],
  ['subscription error',{customers:{data:[{id:'customer'}]},subscriptionError:true}],
  ['no subscription',{customers:{data:[{id:'customer'}]},subscriptions:{data:[]}}],
  ['paid slot including side effects',{customers:{data:[{id:'customer'}]},subscriptions:{data:[{id:'sub1',status:'active',plan:{product:'plan'}}]}}],
  ['literal undefined still follows route side effects',{free:1,body:{name:'undefined',software:'paper',version:'1'}}],
  ['missing body follows route error after prior writes',{free:1,body:'missing'}],
  ['occupied after Stripe lookup is not rechecked',{customers:{data:[{id:'customer'}]},subscriptions:{data:[{id:'sub1',status:'active',plan:{product:'plan'}}]},changeDuringStripe:true}],
  ['missing account server list errors before auth',{token:'bad',records:{'accounts/email:test.json':JSON.stringify({token:'good'})}}],
  ['substring ownership is preserved',{free:1,records:{'accounts/email:test.json':JSON.stringify({accountId:'owner',token:'good',servers:['70'],freeServers:1})}}],
  ['string server list follows old coercion',{free:1,records:{'accounts/email:test.json':JSON.stringify({accountId:'owner',token:'good',servers:'7',freeServers:1})}}],
  ['capacity equality still enters Stripe',{max:0}],
  ['solo mode uses its account and free path',{mode:'solo',records:{'accounts/noemail.json':JSON.stringify({accountId:'solo',servers:['7'],freeServers:0})}}],
];
for (const [name,scenario] of scenarios) test('previous route parity: '+name,async()=>{
  const actual=await run(routeSource.slice(start,end),scenario), expected=await run(before,scenario);
  assert.equal(actual.status,expected.status); assert.deepEqual(actual.body,expected.body);
});

test('shared inputs preserve undefined-vs-literal and Stripe noemail behavior',()=>{
  assert.equal(decide('inputs',{branch:'free',body:{},username:'x'}).writeServer,true);
  assert.equal(decide('inputs',{branch:'free',body:{name:'undefined'},username:'x'}).writeServer,false);
  assert.equal(decide('inputs',{branch:'stripe',body:undefined,username:'noemail'}).writeServer,false);
  assert.throws(()=>decide('inputs',{branch:'free',body:undefined,username:'x'}));
});

test('creation and claim capacity count only active and trialing subscriptions',()=>{
  for (const status of ['incomplete','incomplete_expired','past_due','unpaid','canceled','paused']) {
    const result=decide('subscriptions',{account:{freeServers:0},full:0,subscriptions:{data:[{status,plan:{product:'p'}}]}});
    assert.equal(result.outcome,'blocked',status); assert.equal(result.subs,0,status);
  }
  for (const status of ['active','trialing']) {
    const result=decide('subscriptions',{account:{freeServers:0},full:0,subscriptions:{data:[{status,plan:{product:'p'}}]}});
    assert.equal(result.outcome,'continue',status);assert.equal(result.subs,1,status);
  }
});
test('creation chooses plan from eligible subscription and retains free slot coverage',()=>{
  const data=[{status:'active',plan:{product:'paid'}},{status:'incomplete',plan:{product:'unpaid'}}];
  let result=decide('subscriptions',{account:{freeServers:0},full:0,subscriptions:{data}});
  assert.equal(result.planId,'paid');assert.equal(result.subs,1);
  result=decide('subscriptions',{account:{freeServers:1},full:0,subscriptions:{data:[data[1]]}});
  assert.equal(result.outcome,'continue');assert.equal(result.subs,0);
});
test('real creation route blocks an incomplete subscription without creating files',async()=>{
 const result=await run(routeSource.slice(start,end),{customers:{data:[{id:'customer'}]},subscriptions:{data:[{id:'sub1',status:'incomplete',plan:{product:'p'}}]}});
 assert.equal(result.body.success,false);assert.match(result.body.msg,/another server/);
 assert.equal(result.events.some(e=>e[0]==='write' && e[1]==='servers/7/server.json'),false);
});

test('claim route uses shared subscription status decision before reserving a slot',async()=>{
 const start=routeSource.indexOf('router.get(`/claim/:id`'),end=routeSource.indexOf('router.',start+12);assert.ok(start>=0&&end>start);
 async function claim(status){
  let handler, made=false;const account={token:'good',servers:[],freeServers:0,email:'a@example'};
  const context={router:{get:(_p,fn)=>handler=fn},readJSON:()=>account,writeJSON(){},idOffset:0,config:{maxServers:100},mode:'provider',creationDecision:{decide},stripeSubscriptions,entitlementLock,console:{log(){}},fs:{existsSync:()=>false,mkdirSync:()=>{made=true;}},stripe:{customers:{list:(_p,cb)=>cb(null,{data:[{id:'c'}]})},subscriptions:{list:(_p,cb)=>cb(null,{data:[{id:'sub1',status,plan:{product:'p'}}]})}}};
  vm.runInNewContext(routeSource.slice(start,end),context);
  const response=await new Promise(resolve=>handler({params:{id:'7'},headers:{username:'email:a',token:'good'}},{status(n){this.code=n;return this;},json(body){resolve({code:this.code,body});}}));
  return {...response,made};
 }
 const denied=await claim('incomplete');assert.equal(denied.code,400);assert.equal(denied.made,false);
 const allowed=await claim('active');assert.equal(allowed.code,200);assert.equal(allowed.made,true);
});

test('creation uses an active subscription on a second customer',async()=>{
 const result=await run(routeSource.slice(start,end),{customers:{data:[{id:'first'},{id:'second'}]},byCustomer:{first:{data:[]},second:{data:[{id:'sub2',status:'active',plan:{product:'plan'}}]}}});
 assert.equal(result.status,202); assert.ok(result.events.some(e=>e[0]==='write' && e[1]==='servers/7/server.json'));
});

test('a server held by a linked login consumes the remaining creation entitlement',async()=>{
 const result=await run(routeSource.slice(start,end),{free:1,linked:['email:test.json','google:sibling.json'],records:{
  'accounts/google:sibling.json':JSON.stringify({accountId:'sibling',email:'a@example',servers:['8']}),
  'servers/8/server.json':JSON.stringify({id:'8',accountId:'sibling'})},
  customers:{data:[{id:'customer'}]},subscriptions:{data:[]}});
 assert.equal(result.body.success,false);assert.match(result.body.msg,/another server/);
 assert.equal(result.events.some(e=>e[0]==='write' && e[1]==='servers/7/server.json'),false);
});
