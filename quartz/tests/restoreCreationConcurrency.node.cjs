const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const lock = require('../scripts/entitlementLock');
const decision = require('../scripts/serverCreationDecision');
const stripeSubscriptions = require('../scripts/stripeSubscriptions');
const index = fs.readFileSync(path.join(__dirname,'../routes/server/index.js'),'utf8');
const restore = fs.readFileSync(path.join(__dirname,'../routes/server/restore.js'),'utf8');

test('real creation and restore handlers exclude overlapping linked-account operations', async () => {
 const accounts={
  'accounts/email:a.json':{accountId:'a',email:'person@example.com',token:'ok',servers:['7'],freeServers:0},
  'accounts/google:a.json':{accountId:'b',email:'PERSON@example.com',token:'ok',servers:['8:freed'],freeServers:0},
 };
 const files={...accounts,'assets/data.json':{},'logs/subscriptions.json':[]};
 const clone=x=>JSON.parse(JSON.stringify(x));
 const readJSON=p=>clone(files[p] || {});
 const writeJSON=(p,x)=>{files[p]=clone(x);};
 const fakeFs={existsSync:p=>Object.hasOwn(files,p),readdirSync:()=>[],mkdirSync(){}};
 const linking={getLinkedAccountFiles:()=>['email:a.json','google:a.json'],parseAllowedAccounts:s=>String(s.allowedAccounts||'').split(',')};
 let respondStripe;
 const stripe={customers:{list:()=>new Promise(resolve=>{respondStripe=resolve;})},subscriptions:{list:async()=>({data:[{id:'sub',status:'active',plan:{product:'p'}}]})}};
 const jobs=new Map(); let creation, restoration, restoreStarted=0;
 const ctx={router:{post:(route,fn)=>{if(route==='/new/:id') creation=fn;else restoration=fn;}},
  readJSON,writeJSON,fs:fakeFs,accountLinking:linking,entitlementLock:lock,creationDecision:decision,stripeSubscriptions,stripe,
  mode:'provider',config:{maxServers:100},console:{log(){},error(){}},security:{refreshKeys(){}},ftp:{startFtpServer(){}},deferFirstRun(){},
  authenticate:()=>({email:'google:a',account:readJSON('accounts/google:a.json')}),groupClaimsId:()=>true,pruneJobs(){},restoreJobs:jobs,
  createJob:(id,account)=>({serverId:id,account,status:'running'}),publicJob:job=>job,runRestore(){restoreStarted++;}};
 const newStart=index.indexOf('router.post(`/new/:id`'),newEnd=index.indexOf('router.delete(`/:id`',newStart);
 const groupStart=restore.indexOf('function resolveGroup('),groupEnd=restore.indexOf('function accountIdsOf(',groupStart);
 const restoreStart=restore.indexOf('router.post("/:id", function'),restoreEnd=restore.indexOf('router.get("/:id/progress"',restoreStart);
 vm.runInNewContext(restore.slice(groupStart,groupEnd)+restore.slice(restoreStart,restoreEnd)+index.slice(newStart,newEnd),ctx);
 function response(){let done;const promise=new Promise(r=>done=r);return {promise,statusCode:200,header(){},status(n){this.statusCode=n;return this;},json(body){done({status:this.statusCode,body});return this;},send(body){return this.json(body);}};}
 const newReq={params:{id:'7'},headers:{username:'email:a',token:'ok'},body:{name:'World',software:'paper',version:'1'}};
 const restoreReq={params:{id:'8'},body:{}};
 const first=response(); creation(newReq,first);
 const concurrent=response(); restoration(restoreReq,concurrent);
 assert.equal((await concurrent.promise).status,409); assert.equal(restoreStarted,0);
 respondStripe({data:[{id:'customer'}]}); assert.equal((await first.promise).status,202);
 assert.equal(files['servers/7/server.json'].accountId,'a');
 const groupCount=decision.decide('groupFullCount',{members:Object.values(accounts),exists:fakeFs.existsSync,read:readJSON,allowed:linking.parseAllowedAccounts});
 assert.equal(groupCount.full,1,'the next restore must count the newly created server');
 const started=response(); restoration(restoreReq,started); assert.equal((await started.promise).status,202);
 const duringRestore=response(); creation(newReq,duringRestore); assert.equal((await duringRestore.promise).status,409);
 jobs.get('8').releaseEntitlement();
});
