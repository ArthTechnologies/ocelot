const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const decision = require('../scripts/secondPortDecision.js');
function fixture(subdomain) {
 let handler, writes=0, permitted=true, data={software:'paper', ...(subdomain ? {subdomain} : {})};
 const docker={status:'ok',truncated:false,mappings:['tcp','udp'].map(protocol=>({serverId:'121',protocol,hostPort:10187,containerPort:10187}))};
 const record={state:'true',installed:{geyser:'detected',voice:'not_detected',dynmap:'not_detected',bluemap:'not_detected'},configured:{geyserSpigot:{status:'configured',port:10121}}};
 const survey={dockerEvidence:async()=>docker,survey:async()=>({servers:[record]})};
 const src=fs.readFileSync(path.join(__dirname,'../routes/server/index.js'),'utf8');
 const start=src.indexOf('router.post("/:id/migrate-bedrock-port"');
 const end=src.indexOf('\nrouter.get(`/reserve`', start);
 assert(start >= 0 && end > start);
 const context={router:{post:(_,f)=>handler=f},fs:{existsSync:()=>true,readdirSync:()=>['121'],writeFileSync:(_,s)=>{writes++;data=JSON.parse(s)}},path,config:{},f:{peekState:()=>null},readJSON:()=>data,utils:{hasAccess:()=>permitted},require:n=>n.endsWith('portSurvey.js')?survey:decision};
 vm.runInNewContext(src.slice(start,end),context);
 async function call(){const out={code:200,status(n){this.code=n;return this},json(value){this.body=value;return this}};await handler({params:{id:'121'},headers:{username:'u',token:'t'}},out);return out}
 return {call,docker,record,deny(){permitted=false},get data(){return data},get writes(){return writes}};
}
test('rejects unauthorized requests without writing',async()=>{const a=fixture();a.deny();assert.equal((await a.call()).code,401);assert.equal(a.writes,0)});
test('saves selection and handles repeat safely',async()=>{const a=fixture();assert.equal((await a.call()).code,200);assert.equal(a.data.differentGeyserPort,2);assert.equal((await a.call()).code,200);assert.equal(a.writes,1)});
test('refuses conflicts without writing',async()=>{const a=fixture();a.docker.mappings.push({serverId:'122',hostPort:10187,protocol:'udp'});assert.equal((await a.call()).code,409);assert.equal(a.writes,0)});

test('migration preserves an existing subdomain',async()=>{const a=fixture('my-server');assert.equal((await a.call()).code,200);assert.equal(a.data.subdomain,'my-server')});
test('migration works without a subdomain',async()=>{const a=fixture();assert.equal((await a.call()).code,200);assert.equal(a.data.subdomain,undefined)});
