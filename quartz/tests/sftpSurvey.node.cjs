const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Server, utils } = require('ssh2');
const { survey, connectAndList } = require('../scripts/sftpSurvey');
const accountId = 'acc_' + Buffer.from('test*email:fixture').toString('base64url');
const config = { idOffset:'1000', dockerMode:'true' };
async function fixture(fn) {
  const old=process.cwd(), tmp=fs.mkdtempSync(path.join(os.tmpdir(),'sftp-survey-')); process.chdir(tmp);
  try {
    fs.mkdirSync('accounts'); fs.mkdirSync('servers/22',{recursive:true});
    fs.writeFileSync('accounts/email:fixture.json',JSON.stringify({accountId,servers:['22'],token:'DO_NOT_RETURN'}));
    fs.writeFileSync('servers/22/server.json','{}');
    await fn();
  } finally { process.chdir(old); fs.rmSync(tmp,{recursive:true,force:true}); }
}
const inputs = () => ({ id:'22', accountName:'email:fixture', config, ftp:{getTempToken:()=> 'fixture-password'} });
async function mockServer(files, {rejectAuth=false}={}) {
  const {privateKey,publicKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
  const key=utils.parseKey(privateKey.export({type:'pkcs1',format:'pem'})).getPublicSSH();
  let requested = [], auths=0;
  const server = new Server({hostKeys:[privateKey.export({type:'pkcs1',format:'pem'})]}, client => {
    client.on('error',()=>{});
    client.on('authentication', ctx => { if (ctx.method === 'password') auths++; if (!rejectAuth && ctx.method==='password' && ctx.password==='fixture-password') ctx.accept(); else ctx.reject(); });
    client.on('ready',()=>client.on('session',accept=>{
      const session=accept(); session.on('sftp',accept=>{
        const s=accept(); let sent=false;
        s.on('OPENDIR',(rid,name)=>{requested.push(name); if(name==='/server')s.handle(rid,Buffer.from('1'));else s.status(rid,2);});
        s.on('READDIR',(rid)=>{ if(sent || !files.length) return s.status(rid,1); sent=true; s.name(rid,files.map(filename=>({filename,longname:filename,attrs:{mode:0o100644}}))); });
        s.on('CLOSE',rid=>s.status(rid,0));
      });
    }));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {port:server.address().port,key,requested,get auths(){return auths;},close:()=>new Promise(resolve=>server.close(resolve))};
}
for (const [files, expected] of [[['server.json','world'],true],[[],false],[['server'],false]]) {
  test(`real SFTP handshake compares remote ${JSON.stringify(files)} listing`,async()=>fixture(async()=>{
    fs.mkdirSync('servers/22/world'); const server=await mockServer(files);
    try {
      const result=await survey({...inputs(),getHostKey:async()=>[server.key],connect:args=>connectAndList({...args,port:server.port})});
      assert.equal(result.status,'ok'); assert.equal(result.matchesLocal,expected); assert.deepEqual(result.listing,files.slice().sort());
      assert.deepEqual(server.requested,['/server']); assert.equal(server.auths,1);
      assert.doesNotMatch(JSON.stringify(result),/fixture-password|DO_NOT_RETURN/);
    } finally { await server.close(); }
  }));
}
test('matching empty lists are not treated as a failure',async()=>fixture(async()=>{
  const { hostListing }=require('../scripts/sftpSurvey'); fs.mkdirSync('servers/23');
  assert.deepEqual(hostListing('23'),{names:[],complete:true});
}));
test('wrong host key refuses password authentication',async()=>fixture(async()=>{
  const server=await mockServer(['server.json']);
  try { const result=await connectAndList({port:server.port,username:'fixture.22',password:'fixture-password',key:[Buffer.from('wrong')],timeoutMs:2000}); assert.equal(result.status,'host_key_mismatch'); assert.equal(server.auths,0); }
  finally { await server.close(); }
}));
test('authentication failure and local evidence failures are explicit',async()=>fixture(async()=>{
  const server=await mockServer([],{rejectAuth:true});
  try { const result=await survey({...inputs(),getHostKey:async()=>[server.key],connect:args=>connectAndList({...args,port:server.port})}); assert.equal(result.status,'authentication_failed'); }
  finally { await server.close(); }
  assert.equal((await survey({...inputs(),accountName:'../etc'})).error,'invalid_input');
  assert.equal((await survey({...inputs(),id:'23'})).status,'account_not_listed');
  assert.equal((await survey({...inputs(),ftp:{getTempToken:()=>undefined}})).status,'credentials_not_ready');
  assert.equal((await survey({...inputs(),getHostKey:async()=>{throw Error('secret');}})).status,'host_key_unavailable');
}));
test('changes and partial listings are reported as uncertain',async()=>fixture(async()=>{
  const options={...inputs(),getHostKey:async()=>[Buffer.from('key')],connect:async()=>{fs.writeFileSync('servers/22/new','');return {status:'ok',names:['server.json'],complete:true};}};
  let result=await survey(options); assert.equal(result.matchesLocal,null); assert.equal(result.changedDuringCheck,true);
  options.connect=async()=>({status:'ok',names:[],complete:false}); result=await survey(options); assert.equal(result.matchesLocal,null); assert.equal(result.listingComplete,false);
}));

test('uses the selected account derived username and does not expose credentials',async()=>fixture(async()=>{
  let seen;
  const result=await survey({...inputs(),ftp:{getTempToken:user=>{seen=user;return 'fixture-password';}},getHostKey:async()=>[Buffer.from('key')],connect:async({username,password})=>{assert.equal(username,seen);assert.equal(password,'fixture-password');return {status:'ok',names:['server.json'],complete:true};}});
  assert.equal(seen,accountId.slice(-6)+'.22'); assert.equal(result.matchesLocal,true);
  assert.doesNotMatch(JSON.stringify(result),/fixture-password|DO_NOT_RETURN/);
}));
test('connection timeout remains bounded',async()=>fixture(async()=>{
  const net=require('node:net'), sockets=[], server=net.createServer(socket=>sockets.push(socket));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try { const result=await connectAndList({port:server.address().port,username:'fixture.22',password:'fixture-password',key:[Buffer.from('key')],timeoutMs:30}); assert.equal(result.status,'timeout'); }
  finally { sockets.forEach(socket=>socket.destroy()); await new Promise(resolve=>server.close(resolve)); }
}));

test('listing names cannot expose the active SFTP password',async()=>fixture(async()=>{
  const result=await survey({...inputs(),getHostKey:async()=>[Buffer.from('key')],connect:async()=>({status:'ok',names:['fixture-password'],complete:true})});
  assert.deepEqual(result.listing,['[redacted]']); assert.doesNotMatch(JSON.stringify(result),/fixture-password/);
}));
