const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolve, snapshot, zip, create } = require('../scripts/expiredDownload');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-export-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  for (const d of ['accounts','servers','trashbin']) fs.mkdirSync(path.join(root,d));
  const put = (p, data) => { fs.mkdirSync(path.dirname(path.join(root,p)), {recursive:true}); fs.writeFileSync(path.join(root,p), typeof data === 'string' ? data : JSON.stringify(data)); };
  put('accounts/email:a.json', {accountId:'a', token:'token', email:'a@example.com', servers:['10']});
  put('servers/10/server.json', {accountId:'a'}); put('servers/10/world/data.dat','hello');
  return {root,put};
}
test('streams the entire exact live server as a readable ZIP', async t => {
 const {root} = fixture(t); const x = resolve(root,'email:a','token','10'); const chunks=[];
 for await (const c of zip(x.p,snapshot(x.p))) chunks.push(c);
 const archive = path.join(root,'test.zip'); fs.writeFileSync(archive,Buffer.concat(chunks));
 const listed = spawnSync('unzip',['-Z','-1',archive],{encoding:'utf8'}); assert.equal(listed.status,0); assert.match(listed.stdout,/world\/data.dat/); assert.match(listed.stdout,/server.json/);
 const contents = spawnSync('unzip',['-p',archive,'world/data.dat'],{encoding:'utf8'}); assert.equal(contents.stdout,'hello');
});
test('allows a uniquely owned archive, but refuses multiple copies', t => {
 const {root}=fixture(t); fs.renameSync(path.join(root,'servers/10'),path.join(root,'trashbin/10-email:a'));
 assert.match(resolve(root,'email:a','token','10').p,/trashbin/);
 fs.cpSync(path.join(root,'trashbin/10-email:a'),path.join(root,'servers/10'),{recursive:true});
 assert.throws(()=>resolve(root,'email:a','token','10'),/More than one/);
});
test('refuses colliding identities, wrong tokens and traversal',t=>{
 const {root,put}=fixture(t); put('accounts/email:b.json',{accountId:'a',token:'other',email:'b@example.com'});
 assert.throws(()=>resolve(root,'email:a','token','10'),/ambiguous/);
 assert.throws(()=>resolve(root,'email:a','wrong','10'),/credentials/);
 assert.throws(()=>resolve(root,'../a','token','10'),/credentials/);
});
test('refuses symlinks and hardlinks instead of reading outside files',t=>{
 const {root}=fixture(t); const dir=path.join(root,'servers/10'); fs.symlinkSync('/etc/passwd',path.join(dir,'link'));
 assert.throws(()=>snapshot(dir),/link or special/); fs.unlinkSync(path.join(dir,'link'));
 fs.linkSync(path.join(dir,'world/data.dat'),path.join(dir,'hardlink')); assert.throws(()=>snapshot(dir),/link or special/);
});
test('refuses files replaced after the snapshot',async t=>{
 const {root}=fixture(t); const dir=path.join(root,'servers/10'); const snap=snapshot(dir);
 fs.unlinkSync(path.join(dir,'world/data.dat')); fs.symlinkSync('/etc/passwd',path.join(dir,'world/data.dat'));
 await assert.rejects(async()=>{ for await (const chunk of zip(dir,snap)) void chunk; });
});
test('returns expiry only for an unambiguous canceled subscription',async t=>{
 const {root}=fixture(t); const stripe={customers:{list:async()=>({data:[{id:'c'}],has_more:false})},subscriptions:{list:async()=>({data:[{status:'canceled',ended_at:1700000000}],has_more:false})}};
 const api=create({root,stripe}); let result; const res={json:x=>result=x,status(){return this}};
 await api.info({headers:{username:'email:a',token:'token'},params:{id:'10'}},res); assert.equal(result.archiveAfter,1700604800);
 stripe.subscriptions.list=async()=>({data:[{status:'canceled',ended_at:1700000000},{status:'unpaid'}]});
 await api.info({headers:{username:'email:a',token:'token'},params:{id:'10'}},res); assert.equal(result.archiveAfter,null);
});
test('an explicitly allowed account can download live and archived data',t=>{
 const {root,put}=fixture(t); put('accounts/email:b.json',{accountId:'b',token:'btoken',email:'b@example.com',servers:['10']});
 put('servers/10/server.json',{accountId:'a',allowedAccounts:'b'});
 assert.match(resolve(root,'email:b','btoken','10').p,/servers\/10$/);
 fs.renameSync(path.join(root,'servers/10'),path.join(root,'trashbin/10-email:a'));
 assert.match(resolve(root,'email:b','btoken','10').p,/trashbin/);
});
test('array grants authorize exact accounts for live and archived servers',t=>{
 const {root,put}=fixture(t); put('accounts/email:b.json',{accountId:'b',token:'btoken',email:'b@example.com',servers:['10']});
 put('servers/10/server.json',{accountId:'a',allowedAccounts:['unrelated','b']});
 assert.match(resolve(root,'email:b','btoken','10').p,/servers\/10$/);
 fs.renameSync(path.join(root,'servers/10'),path.join(root,'trashbin/10-email:a'));
 assert.match(resolve(root,'email:b','btoken','10').p,/trashbin/);
 put('trashbin/10-email:a/server.json',{accountId:'a',allowedAccounts:['b-extra',42]});
 assert.throws(()=>resolve(root,'email:b','btoken','10'),/No accessible/);
 put('trashbin/10-email:a/server.json',{accountId:'a',allowedAccounts:['b']});
 put('accounts/email:collision.json',{accountId:'b',token:'other',email:'collision@example.com'});
 assert.throws(()=>resolve(root,'email:b','btoken','10'),/ambiguous/);
});
test('preparing a download issues a ticket and unknown tickets fail',async t=>{
 const {root}=fixture(t); const api=create({root}); let body; let status;
 const res={set(){return this},json(x){body=x;return this},status(n){status=n;return this},send(x){body=x;return this}};
 api.prepare({headers:{username:'email:a',token:'token'},params:{id:'10'}},res); assert.match(body.ticket,/^[a-f0-9]{64}$/);
 api.download({params:{ticket:'not-a-ticket'}},res); assert.equal(status,404);
});
test('HTTP download streams a ZIP, consumes ticket once and does not write a ZIP in the server',async t=>{
 const {root}=fixture(t); const express=require('express'); const app=express(); const api=create({root});
 app.post('/:id/ticket',api.prepare); app.get('/file/:ticket',api.download);
 const server=app.listen(0,'127.0.0.1'); await new Promise(r=>server.once('listening',r));
 t.after(()=>new Promise(r=>server.close(r)));
 const url=`http://127.0.0.1:${server.address().port}`;
 const ticketRes=await fetch(url+'/10/ticket',{method:'POST',headers:{username:'email:a',token:'token'}});
 const {ticket}=await ticketRes.json(); const response=await fetch(url+'/file/'+ticket);
 assert.equal(response.status,200); assert.equal(response.headers.get('content-type'),'application/zip');
 const compressed=Buffer.from(await response.arrayBuffer()); const archive=path.join(root,'http.zip'); fs.writeFileSync(archive,compressed);
 const contents=spawnSync('unzip',['-p',archive,'world/data.dat'],{encoding:'utf8'}); assert.equal(contents.status,0); assert.equal(contents.stdout,'hello');
 assert.equal((await fetch(url+'/file/'+ticket)).status,404);
 assert.deepEqual(fs.readdirSync(path.join(root,'servers/10')).sort(),['server.json','world']);
});
test('ZIP export round trips long and Unicode names with standard unzip', async t => {
 const {root,put}=fixture(t);
 const paths=[`libraries/${'library-'.repeat(14)}artifact.jar`, `config/${'äö漢'.repeat(24)}/données-🌍.txt`, `world/${'x'.repeat(220)}.txt`];
 for (const [i,p] of paths.entries()) put('servers/10/'+p,'payload-'+i);
 const dir=path.join(root,'servers/10'); const chunks=[];
 for await (const chunk of zip(dir,snapshot(dir))) chunks.push(chunk);
 const archive=path.join(root,'long.zip'); fs.writeFileSync(archive,Buffer.concat(chunks));
 const result=spawnSync('unzip',['-Z','-1',archive],{encoding:'utf8'}); assert.equal(result.status,0,result.stderr);
 for (const [i,p] of paths.entries()) {
  assert.ok(result.stdout.split('\n').includes(p),p);
  const extracted=spawnSync('unzip',['-p',archive,p],{encoding:'utf8'}); assert.equal(extracted.status,0,extracted.stderr); assert.equal(extracted.stdout,'payload-'+i);
 }
});
test('unsafe control, backslash, and invalid UTF-8 filenames are refused',t=>{
 const {root}=fixture(t); const dir=path.join(root,'servers/10');
 for(const name of ['bad\nname','bad\\name','C:unsafe']) {const p=path.join(dir,name);fs.writeFileSync(p,'x');assert.throws(()=>snapshot(dir),/filename/);fs.unlinkSync(p);}
 const bad=Buffer.concat([Buffer.from(dir+'/'),Buffer.from([0xff])]);fs.writeFileSync(bad,'x');assert.throws(()=>snapshot(dir),/filename/);
});
test('failed payment attempts across Stripe customers use latest ended time without claiming paid expiry',async t=>{
 const {root}=fixture(t);const ends=[1794416093,1794416213,1794780183,1794780484];
 const stripe={customers:{list:async()=>({data:ends.map((_,i)=>({id:String(i)})),has_more:false})},subscriptions:{list:async({customer})=>({data:[{status:'incomplete_expired',ended_at:ends[Number(customer)]}],has_more:false})}};
 let result;const api=create({root,stripe});const res={json:x=>result=x,status(){return this}};const req={headers:{username:'email:a',token:'token'},params:{id:'10'}};
 await api.info(req,res);assert.equal(result.basis,'failed_payment');assert.equal(result.expiry,1794780484);assert.equal(result.archiveAfter,1795385284);
 stripe.subscriptions.list=async({customer})=>({data:[{status:customer==='0'?'active':'incomplete_expired',ended_at:1794780484}]});
 await api.info(req,res);assert.equal(result.archiveAfter,null);assert.equal(result.basis,null);
 stripe.subscriptions.list=async()=>({data:[{status:'incomplete_expired',ended_at:1794780484}],has_more:true});
 await api.info(req,res);assert.equal(result.archiveAfter,null);
 stripe.subscriptions.list=async()=>({data:[{status:'incomplete_expired',ended_at:null}]});
 await api.info(req,res);assert.equal(result.archiveAfter,null);
 stripe.subscriptions.list=async()=>{throw Error('Stripe unavailable')};
 await api.info(req,res);assert.equal(result.archiveAfter,null);
});

test('an interrupted ZIP stream closes its checked file descriptors',async t=>{
 const {root,put}=fixture(t); const dir=path.join(root,'servers/10');
 put('servers/10/world/large.bin',require('crypto').randomBytes(2 * 1024 * 1024));
 const stream=zip(dir,snapshot(dir));
 await new Promise((resolve,reject)=>{stream.once('error',reject);stream.once('data',()=>stream.destroy());stream.once('close',resolve);});
 await new Promise(resolve=>setTimeout(resolve,50));
 const paths=fs.readdirSync('/proc/self/fd').map(fd=>{try{return fs.readlinkSync('/proc/self/fd/'+fd)}catch{return ''}});
 assert.ok(!paths.some(p=>p===dir || p.startsWith(dir+'/')), 'server descriptors must be closed: '+JSON.stringify(paths.filter(p=>p.startsWith(dir))));
});

test('an archived server ZIP contains hidden files and empty folders',async t=>{
 const {root,put}=fixture(t); put('servers/10/.hidden/config','saved'); fs.mkdirSync(path.join(root,'servers/10/empty'));
 fs.renameSync(path.join(root,'servers/10'),path.join(root,'trashbin/10-email:a'));
 const source=resolve(root,'email:a','token','10'); const chunks=[];
 for await (const chunk of zip(source.p,snapshot(source.p))) chunks.push(chunk);
 const archive=path.join(root,'archive.zip');fs.writeFileSync(archive,Buffer.concat(chunks));
 const listed=spawnSync('unzip',['-Z','-1',archive],{encoding:'utf8'});assert.equal(listed.status,0);assert.match(listed.stdout,/\.hidden\/config/);assert.match(listed.stdout,/empty\//);
 const file=spawnSync('unzip',['-p',archive,'.hidden/config'],{encoding:'utf8'});assert.equal(file.stdout,'saved');
});
