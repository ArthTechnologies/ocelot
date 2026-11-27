const {test} = require('node:test');
const assert = require('node:assert/strict');
const {decide} = require('../scripts/secondPortDecision.js');
function input() { return {id:'121',server:{software:'paper'},record:{state:'true',installed:{geyser:'detected',voice:'not_detected',dynmap:'not_detected',bluemap:'not_detected'},configured:{geyserSpigot:{status:'configured',port:10121}}},docker:{status:'ok',truncated:false,mappings:['tcp','udp'].map(protocol=>({serverId:'121',protocol,hostPort:10187,containerPort:10187}))}}; }
test('selects +66 only when both mappings and shared Geyser are confirmed',()=>assert.deepEqual(decide(input()),{ok:true,target:10187}));
test('refuses unknown mapping and overlapping service',()=>{let a=input();a.docker.status='unavailable';assert.equal(decide(a).ok,false);a=input();a.docker.mappings.push({serverId:'88',protocol:'udp',hostPort:10187});assert.equal(decide(a).ok,false)});
test('refuses unknown or conflicting voice port',()=>{let a=input();a.record.installed.voice='detected';a.record.configured.voice={status:'configured',port:10187};assert.equal(decide(a).ok,false);a.record.configured.voice={status:'unsafe'};assert.equal(decide(a).ok,false)});
test('retry is harmless once selected',()=>{let a=input();a.server.differentGeyserPort=2;assert.equal(decide(a).alreadySelected,true)});
test('requires actual shared-port configuration',()=>{let a=input();a.record.configured.geyserSpigot.port=12345;assert.equal(decide(a).ok,false)});

test('does not change custom admin server port settings',()=>{const a=input();a.server.adminServer=true;assert.equal(decide(a).ok,false)});

test('stopped server can save a selection when no container has the port',()=>{const a=input();a.record.state='false';a.docker.mappings=[];assert.equal(decide(a).ok,true);a.docker.mappings=[{serverId:'122',hostPort:10187,protocol:'udp'}];assert.equal(decide(a).ok,false)});
test('unknown state cannot claim ports',()=>{const a=input();a.record.state=null;assert.equal(decide(a).ok,false)});

test('refuses a port reserved by a stopped server',()=>{const a=input();a.serverIds=['121','187'];assert.equal(decide(a).ok,false);a.serverIds=['121','154'];assert.equal(decide(a).ok,false)});

test('refuses a stopped server migration if a local listener uses the target port',()=>{
  const record={state:'false',installed:{geyser:'detected',voice:'not_detected',dynmap:'not_detected',bluemap:'not_detected'},configured:{geyserSpigot:{status:'configured',port:10121}}};
  const d=decide({id:'121',server:{},record,docker:{status:'ok',mappings:[]},serverIds:['121'],sockets:{sockets:[{port:10187,protocol:'udp'}]}});
  assert.equal(d.ok,false); assert.match(d.reason,/local service/);
});

test('refuses a port reserved for file access',()=>{const a=input();a.reserved={sftpPort:10187};assert.equal(decide(a).ok,false);assert.match(decide(a).reason,/file access/)});
