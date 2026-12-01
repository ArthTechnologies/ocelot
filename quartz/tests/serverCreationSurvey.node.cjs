const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { survey } = require('../scripts/serverCreationSurvey');
const catalog = require('../scripts/agentCatalog');

function fixture(run) {
  return async () => {
    const old = process.cwd(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'creation-survey-'));
    process.chdir(tmp);
    try {
      for (const dir of ['accounts', 'servers', 'logs', 'trashbin']) fs.mkdirSync(dir);
      const put = (file, data) => { fs.mkdirSync(path.dirname(file), {recursive:true}); fs.writeFileSync(file, JSON.stringify(data)); };
      const account = { accountId:'owner', email:'a@example.com', token:'private-token', servers:['7'], freeServers:1 };
      put('accounts/email:a.json', account); put('logs/subscriptions.json', []);
      const config = { mode:'provider', maxServers:'100' };
      const stripe = { customers:{ list(_q, cb) { cb(null, {data:[]}); } }, subscriptions:{ list(_q, cb) { cb(null, {data:[]}); } } };
      // The name field doubles as the mandatory subdomain label; it must be lowercase slug-shaped.
      const input = {id:'7',accountName:'email:a',config,stripe,inputs:{name:'world',software:'paper',version:'1.21'}};
      await run({put,account,config,stripe,input});
    } finally { process.chdir(old); fs.rmSync(tmp,{recursive:true,force:true}); }
  };
}
test('free reserved slot is eligible and survey does not change any fixture files', fixture(async ({input}) => {
  const before = fs.readFileSync('accounts/email:a.json','utf8');
  const result = await survey(input);
  assert.equal(result.created,false); assert.equal(result.info.code,101); assert.equal(result.creation.outcome,'eligible');
  assert.equal(fs.readFileSync('accounts/email:a.json','utf8'),before);
  assert.equal(fs.existsSync('servers/7'),false); assert.equal(JSON.stringify(result).includes('private-token'),false);
}));
test('created owner, denied user, grant and expired billing match the list and direct route decisions', fixture(async ({put,account,input}) => {
  put('servers/7/server.json',{id:'7',accountId:'owner',allowedAccounts:''});
  let result = await survey(input); assert.equal(result.created,true); assert.equal(result.directAccess,true); assert.equal(result.info.code,null); assert.equal(result.creation.outcome,'blocked');
  account.accountId='other'; put('accounts/email:a.json',account);
  result=await survey(input); assert.equal(result.directAccess,false); assert.equal(result.info.code,102);
  put('servers/7/server.json',{id:'7',accountId:'owner',allowedAccounts:'other'});
  put('logs/subscriptions.json',[{owner:'email:a.json',subscriptions:[{status:'canceled',current_period_end:1}]}]);
  account.freeServers=0; put('accounts/email:a.json',account);
  result=await survey(input); assert.equal(result.directAccess,true); assert.equal(result.info.code,106);
}));
test('linked login billing and free slots follow the info route, while creation uses the selected login', fixture(async ({put,account,input}) => {
  account.freeServers=0; put('accounts/email:a.json',account);
  put('accounts/google:a.json',{accountId:'sibling',email:'A@example.com',servers:[],freeServers:0});
  put('logs/subscriptions.json',[{owner:'google:a.json',subscriptions:[{status:'active',start_date:1}]}]);
  put('servers/7/server.json',{id:'7',accountId:'owner'});
  const result=await survey(input); assert.equal(result.info.code,null); assert.equal(result.info.billing.valid,true);
}));
test('not-owned, full capacity and missing customer match creation blockers', fixture(async ({put,account,config,input}) => {
  account.servers=['8']; put('accounts/email:a.json',account);
  assert.match((await survey(input)).creation.message,/don't own/);
  account.servers=['70']; put('accounts/email:a.json',account);
  assert.equal((await survey(input)).creation.outcome,'eligible'); // route uses substring matching
  account.servers=['7']; account.freeServers=0; put('accounts/email:a.json',account);
  put('servers/0/server.json',{id:'0'}); config.maxServers='0';
  assert.equal((await survey(input)).creation.message,'Maximum servers reached.');
  config.maxServers='100'; assert.equal((await survey(input)).creation.message,'You need to subscribe first.');
}));
test('Stripe entitlement, no entitlement and API errors match the first-customer route', fixture(async ({account,put,input,stripe}) => {
  account.freeServers=0; put('accounts/email:a.json',account);
  stripe.customers.list=(_q,cb)=>cb(null,{data:[{id:'cus_first'},{id:'cus_second'}]});
  stripe.subscriptions.list=(q,cb)=>{assert.equal(q.customer,'cus_first');cb(null,{data:[{status:'active',plan:{product:'p'}}]});};
  assert.equal((await survey(input)).creation.outcome,'eligible');
  stripe.subscriptions.list=(_q,cb)=>cb(null,{data:[]});
  assert.match((await survey(input)).creation.message,/another server/);
  stripe.subscriptions.list=(_q,cb)=>cb(new Error('api offline'));
  assert.equal((await survey(input)).creation.outcome,'unknown');
}));
test('missing parameters, literal undefined, trash and unreadable evidence are reported honestly', fixture(async ({input,put}) => {
  // A missing name is a missing subdomain label first; the route never reaches the inputs check.
  input.inputs={}; assert.equal((await survey(input)).creation.outcome,'unknown');
  input.inputs=undefined; assert.equal((await survey(input)).creation.outcome,'unknown');
  input.inputs={name:'world'}; assert.deepEqual((await survey(input)).creation.missingInputs,['software','version']);
  input.inputs={name:'undefined',software:'paper',version:'1'}; assert.equal((await survey(input)).creation.outcome,'not_created');
  fs.mkdirSync('trashbin/7-email:a'); assert.equal((await survey(input)).info.code,100);
  fs.writeFileSync('logs/subscriptions.json','bad json'); const partial = await survey(input);
  assert.equal(partial.created, false); assert.equal(partial.info.code, 'unknown'); assert.equal(partial.creation.outcome, 'not_created');
}));
test('detects a slot changed while Stripe is responding', fixture(async ({input,account,put,stripe}) => {
  account.freeServers=0; put('accounts/email:a.json',account);
  stripe.customers.list=(_q,cb)=>{put('servers/7/server.json',{id:'7'});cb(null,{data:[{id:'c'}]});};
  stripe.subscriptions.list=(_q,cb)=>cb(null,{data:[{status:'active',plan:{product:'p'}}]});
  assert.match((await survey(input)).creation.message,/changed during/);
}));
test('catalog exposes the read-only survey directly and validates identifiers', fixture(async ({input}) => {
  const item=catalog.TOOLS.find(x=>x.name==='survey_server_creation'); assert.equal(item.route,'/server/{id}/creationSurvey');
  input.id='../7'; await assert.rejects(survey(input), {status:400});
  input.id='7'; input.accountName='../secret'; await assert.rejects(survey(input), {status:400});
}));

test('survey matches the real creation route across its blocker branches', fixture(async ({put,account,config,input,stripe}) => {
  const vm = require('vm');
  const src = fs.readFileSync(path.join(__dirname,'../routes/server/index.js'),'utf8');
  const start=src.indexOf('router.post(`/new/:id`'), end=src.indexOf('router.delete(`/:id`',start);
  assert.ok(start>=0 && end>start);
  let handler;
  const sandbox={router:{post:(_path,fn)=>{handler=fn;}},fs,mode:'provider',config,stripe,
    creationDecision:require('../scripts/serverCreationDecision'),console:{log(){}},
    readJSON:file=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return {};}},
    writeJSON:(file,data)=>fs.writeFileSync(file,JSON.stringify(data)),
    schedules:{createTask(){}},security:{refreshKeys(){}},ftp:{startFtpServer(){}},deferFirstRun(){} };
  vm.runInNewContext(src.slice(start,end),sandbox);
  const call=()=>new Promise(resolve=>handler({params:{id:'7'},headers:{username:'email:a',token:'private-token'},body:input.inputs},
    {statusCode:200,header(){},status(n){this.statusCode=n;return this;},json(body){resolve({status:this.statusCode,body});},send(body){resolve({status:this.statusCode,body});}}));
  put('assets/data.json',{});
  const compare=async()=>{const result=await survey(input);const actual=await call();assert.equal(result.creation.message,actual.body.msg);};
  account.servers=['8'];put('accounts/email:a.json',account); await compare();
  account.servers=['7'];account.freeServers=0;put('accounts/email:a.json',account); await compare();
  stripe.customers.list=(_q,cb)=>cb(null,{data:[{id:'c'}]});
  stripe.subscriptions.list=(_q,cb)=>cb(null,{data:[]}); await compare();
  stripe.subscriptions.list=(_q,cb)=>cb(null,{data:[{status:'incomplete',plan:{product:'p'}}]}); await compare();
  stripe.customers.list=(_q,cb)=>cb(new Error('unavailable')); await compare();
  config.maxServers='0';put('servers/0/server.json',{id:'0'}); await compare();
  put('servers/7/server.json',{id:'7',accountId:'owner'}); await compare();
}));


test('survey can evaluate the route for a string slot list while marking info unavailable', fixture(async ({put,account,input}) => {
  account.servers='7'; account.freeServers=1; put('accounts/email:a.json',account);
  const result=await survey(input);
  assert.equal(result.info.code,'unknown');
  assert.equal(result.creation.outcome,'eligible');
}));

test('survey blocks incomplete payments and accepts active or trial subscriptions', fixture(async ({account,put,input,stripe}) => {
 account.freeServers=0;put('accounts/email:a.json',account);
 stripe.customers.list=(_q,cb)=>cb(null,{data:[{id:'c'}]});
 for (const status of ['incomplete','incomplete_expired','past_due','active','trialing']) {
  stripe.subscriptions.list=(_q,cb)=>cb(null,{data:[{status,plan:{product:'p'}}]});
  const r=await survey(input);assert.equal(r.creation.outcome,['active','trialing'].includes(status)?'eligible':'blocked',status);
 }
}));
