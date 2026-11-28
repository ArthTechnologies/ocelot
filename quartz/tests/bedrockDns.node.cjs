const {test} = require('node:test');
const assert = require('node:assert/strict');
const {create} = require('../scripts/bedrockDns.js');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
 let writes=[],timers=[],active=true, fail=false, readFail=false, subdomain='example';
 const rec={id:'abcd1234',type:'SRV',name:'_minecraft._udp.example.arthmc.xyz',data:{port:10121,priority:10,weight:5,target:'node.arthmc.xyz'}};
 const security={isSafeDnsLabel:s=>/^[a-z0-9-]+$/i.test(s),curlGetJSON:async()=>({success:true,result:[rec]}),curlPatchJSON:async(url,h,body)=>{writes.push({url,body});if(fail)return {success:false};rec.data.port=body.data.port;return {success:true}}};
 const dns=create({config:{address:'arthmc.xyz',cloudflareZone:'zone'},security,readServer:()=>{if(readFail)throw Error('read failed');return {subdomain}},isCurrent:()=>active,schedule:fn=>{timers.push(fn)},log:()=>{}});
 dns.start('121');return {dns,writes,timers,stop:()=>active=false,fail:v=>fail=v,readFail:v=>readFail=v,unclaim:()=>subdomain=null,claim:()=>subdomain="example"};
}
test('only a confirmed Geyser UDP start changes the DNS record',async()=>{const a=fixture();a.dns.observe('121','Done (1s)\nStarted Geyser on UDP ');await tick();assert.equal(a.writes.length,0);a.dns.observe('121','port 10187\n');await tick();assert.equal(a.writes.length,1);assert.equal(a.writes[0].body.data.port,10187);assert.equal(a.writes[0].body.data.target,'node.arthmc.xyz')});
test('failed update retries while same server is running',async()=>{const a=fixture();a.fail(true);a.dns.observe('121','Started Geyser on UDP port 10187\n');await tick();assert.equal(a.timers.length,1);a.fail(false);await a.timers.shift()();assert.equal(a.writes.length,2)});
test('old boot retry cannot update after a restart',async()=>{const a=fixture();a.fail(true);a.dns.observe('121','Started Geyser on UDP port 10187\n');await tick();a.dns.start('121');a.fail(false);await a.timers.shift()();assert.equal(a.writes.length,1)});
test('no write occurs for stopped server or no subdomain',async()=>{const a=fixture();a.stop();a.dns.observe('121','Started Geyser on UDP port 10187\n');await tick();assert.equal(a.writes.length,0);const b=fixture();b.unclaim();b.dns.observe('121','Started Geyser on UDP port 10187\n');await tick();assert.equal(b.writes.length,0)});

test('accepts the published host and port startup format',async()=>{const a=fixture();a.dns.observe('121','[Geyser-Spigot] Started Geyser on 0.0.0.0:10187\n');await tick();assert.equal(a.writes[0].body.data.port,10187)});
test('does not trust unrelated or incomplete startup lines',async()=>{const a=fixture();a.dns.observe('121','Started Geyser on UDP port 10187 and failed\n');await tick();assert.equal(a.writes.length,0)});

test('claiming a subdomain after startup updates the active port',async()=>{const a=fixture();a.unclaim();a.dns.observe('121','Started Geyser on UDP port 10187\n');await tick();assert.equal(a.writes.length,0);a.claim();a.dns.subdomainClaimed('121');await tick();assert.equal(a.writes[0].body.data.port,10187)});
test('a new boot clears the previously observed port',async()=>{const a=fixture();a.unclaim();a.dns.observe('121','Started Geyser on UDP port 10187\n');await tick();a.dns.start('121');a.claim();a.dns.subdomainClaimed('121');await tick();assert.equal(a.writes.length,0)});

test('recognizes coloured startup output',async()=>{const a=fixture();a.dns.observe('121','[Geyser] \x1b[32mStarted Geyser on UDP port 10187\x1b[0m\n');await tick();assert.equal(a.writes[0].body.data.port,10187)});

test('retries when reading server settings fails temporarily',async()=>{const a=fixture();a.readFail(true);a.dns.observe('121','Started Geyser on UDP port 10187\n');await tick();assert.equal(a.timers.length,1);a.readFail(false);await a.timers.shift()();assert.equal(a.writes[0].body.data.port,10187)});

test('an older port retry cannot overwrite a newer startup report',async()=>{const a=fixture();a.fail(true);a.dns.observe('121','Started Geyser on UDP port 10187\n');await tick();assert.equal(a.timers.length,1);a.fail(false);a.dns.observe('121','Started Geyser on UDP port 10188\n');await tick();await a.timers.shift()();assert.equal(a.writes.length,2);assert.equal(a.writes[1].body.data.port,10188)});

test('overlapping DNS requests finish in port report order',async()=>{
 let completeFirst, calls=[], current=10121;
 const rec={id:'abcd',type:'SRV',name:'_minecraft._udp.example.arthmc.xyz',data:{port:10121}};
 const security={isSafeDnsLabel:s=>/^[a-z0-9-]+$/i.test(s),curlGetJSON:async()=>({success:true,result:[{...rec,data:{port:current}}]}),curlPatchJSON:async(_url,_headers,body)=>{calls.push(body.data.port);if(calls.length===1)await new Promise(resolve=>completeFirst=resolve);current=body.data.port;return {success:true}}};
 const dns=create({config:{address:'arthmc.xyz',cloudflareZone:'zone'},security,readServer:()=>({subdomain:'example'}),isCurrent:()=>true,log:()=>{}});
 dns.start('121');dns.observe('121','Started Geyser on UDP port 10187\n');await tick();assert.deepEqual(calls,[10187]);
 dns.observe('121','Started Geyser on UDP port 10188\n');await tick();assert.deepEqual(calls,[10187]);completeFirst();await tick();await tick();assert.deepEqual(calls,[10187,10188]);assert.equal(current,10188);
});
