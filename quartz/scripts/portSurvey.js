// Read-only, bounded evidence for planning network allocations. Never return
// raw customer files, Docker environment, process arguments or file paths.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const voice = require('./voiceChat.js');
const servicePorts = require('./servicePorts.js');
const { configuredWebrtcPort } = require('./geyserPortConfig.js');
const { keepsOwnPorts } = require('./staffCloneSlots.js');

const MAX_SERVERS = 2000, PAGE_SIZE = 50, MAX_DOCKER = 512, MAX_BYTES = 262144;
function safeRead(root, rel) {
  const parts = rel.split('/'); const fds=[];
  try {
    // Hold every directory open and refuse links so customer-controlled path
    // replacement cannot redirect a diagnostic to unrelated files.
    let dir = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW); fds.push(dir);
    for (let i = 0; i < parts.length; i++) {
      const last=i===parts.length-1;
      const fd=fs.openSync(`/proc/self/fd/${dir}/${parts[i]}`,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (last?fs.constants.O_NONBLOCK:fs.constants.O_DIRECTORY)); fds.push(fd);
      const st=fs.fstatSync(fd);
      if (last) { if(!st.isFile() || st.nlink!==1 || st.size>MAX_BYTES) return {status:'unsafe'}; return {status:'ok',text:fs.readFileSync(fd,'utf8')}; }
      dir=fd;
    }
  } catch (e) { return { status: e.code === 'ENOENT' ? 'missing' : (e.code === 'ELOOP' || e.code === 'ENOTDIR') ? 'unsafe' : 'unreadable' }; }
  finally { for(const fd of fds.reverse()) fs.closeSync(fd); }
}
function property(root, rel, key, delim) {
  const f = safeRead(root, rel); if (f.status !== 'ok') return { status: f.status, port: null };
  const lines = f.text.split(/\r?\n/).filter(s => !/^\s*[#;]/.test(s));
  const keyPattern = new RegExp('^\\s*' + key + '\\s*' + delim);
  const re = new RegExp('^\\s*' + key + '\\s*' + delim + '\\s*([0-9]+)\\s*(?:[#;].*)?$');
  const matching = lines.filter(s => keyPattern.test(s));
  if (!matching.length) return {status:'not_found', port:null};
  if (matching.length !== 1) return {status:'ambiguous', port:null};
  const match=matching[0].match(re), port=match ? Number(match[1]) : NaN;
  return Number.isInteger(port) && port <= 65535 ? {status:'configured', port} : {status:'invalid', port:null};
}
function geyser(root, rel) {
  const f = safeRead(root, rel); if (f.status !== 'ok') return { status:f.status, port:null };
  // Only a simple top-level bedrock section and its direct numeric port are
  // recognised; complex YAML is reported as unknown, never guessed.
  let section = false, values = [];
  for (const line of f.text.split(/\r?\n/)) {
    if (/^bedrock\s*:\s*(?:#.*)?$/.test(line)) { section = true; continue; }
    if (section && /^\S/.test(line) && !/^#/.test(line)) section = false;
    const m = section && line.match(/^\s{2}port\s*:\s*(\d+)\s*(?:#.*)?$/); if (m) values.push(+m[1]);
  }
  return values.length === 1 && values[0] <= 65535 ? {status:'configured',port:values[0]} : {status:values.length?'ambiguous':'not_found',port:null};
}
function jarEvidence(root, rel, matcher) {
  try { const dir = path.join(root, rel); if (rel.split('/').some((_, i, a) => fs.lstatSync(path.join(root,...a.slice(0,i+1))).isSymbolicLink())) return 'unknown'; return fs.readdirSync(dir).some(n => /\.jar$/i.test(n) && matcher(n)) ? 'detected' : 'not_detected'; }
  catch(e) { return e.code === 'ENOENT' ? 'not_detected' : 'unknown'; }
}
function docker(args) {
  return new Promise(resolve => execFile('docker', args, {timeout:5000,maxBuffer:8*1024*1024}, (err, out) => resolve(err ? null : out)));
}
async function dockerEvidence(serversPath, runDocker=docker) {
  const list = await runDocker(['ps','-q','--no-trunc']);
  if (list === null) return {status:'unavailable', mappings:[], truncated:false};
  const rawIds = list.trim() ? list.trim().split(/\s+/) : [];
  const ids = rawIds.filter(x => /^[a-f0-9]{12,64}$/.test(x));
  const invalidIds = rawIds.length - ids.length;
  const subset = ids.slice(0, MAX_DOCKER); if (!subset.length) return {status:invalidIds?'partial':'ok',mappings:[],truncated:false,malformed:invalidIds};
  // Format restricts the Docker response to mount sources and port bindings.
  const text = await runDocker(['inspect','--format','{{json .Mounts}}\t{{json .NetworkSettings.Ports}}',...subset]);
  if (text === null) return {status:'unavailable',mappings:[],truncated:ids.length>MAX_DOCKER};
  const mappings=[]; let malformed=invalidIds;
  for (const line of text.trim().split('\n')) {
    try {
      const tab=line.indexOf('\t'); if(tab<0) throw Error('format');
      const mounts=JSON.parse(line.slice(0,tab)), ports=JSON.parse(line.slice(tab+1)) || {};
      let serverId=null;
      for(const m of mounts || []) { if(m.Destination !== '/server' || typeof m.Source !== 'string') continue; const rel=path.relative(serversPath,m.Source).split(path.sep); if(/^\d+$/.test(rel[0]||'') && (rel.length===1 || (rel.length===2 && rel[1]==='server'))) serverId=rel[0]; }
      for(const [container, bindings] of Object.entries(ports)) {
        const m=container.match(/^(\d+)\/(tcp|udp)$/); if(!m || !Array.isArray(bindings)) continue;
        for(const b of bindings) { const hostPort=Number(b.HostPort); if(Number.isInteger(hostPort)&&hostPort>0&&hostPort<=65535) mappings.push({serverId,protocol:m[2],containerPort:+m[1],hostPort,bindAddress:typeof b.HostIp==='string'?b.HostIp:null}); }
      }
    } catch { malformed++; }
  }
  return {status:malformed?'partial':'ok',mappings,truncated:ids.length>MAX_DOCKER,malformed};
}
function hostSockets() {
  const sockets=[], failed=[];
  for(const [name,protocol,ipv] of [['tcp','tcp',4],['tcp6','tcp',6],['udp','udp',4],['udp6','udp',6]]) {
    try { const lines=fs.readFileSync('/proc/net/'+name,'utf8').split('\n').slice(1); for(const line of lines){ const p=line.trim().split(/\s+/); if(p.length<4 || (protocol==='tcp' && p[3]!=='0A')) continue; const hex=(p[1]||'').split(':')[1]; if(!/^[0-9a-f]{4}$/i.test(hex||'')) continue; sockets.push({protocol,port:parseInt(hex,16),ipVersion:ipv}); } } catch { failed.push(name); }
  }
  const uniq=[...new Map(sockets.map(s=>[`${s.protocol}/${s.port}/${s.ipVersion}`,s])).values()];
  return {status:failed.length?'partial':'ok',failed, sockets:uniq.slice(0,4096),truncated:uniq.length>4096, note:'Quartz process network namespace only, which may not be the host. UDP sockets may not be listening services. Owners and other namespaces are not inspected.'};
}
function conflicts(entries, kind) {
  const groups=new Map(),out=[]; let truncated=false;
  for(const e of entries){const key=e.protocol+'/'+e.port; if(!groups.has(key)) groups.set(key,[]); groups.get(key).push(e);}
  for(const [key,arr] of groups) if(arr.length>1) { if(out.length>=500) { truncated=true; break; } if(arr.length>20) truncated=true; out.push({protocol:arr[0].protocol,port:arr[0].port,claims:arr.slice(0,20),truncated:arr.length>20,kind}); }
  return {items:out,truncated, note:kind==='published_overlap'?'Same host port/protocol; bind-address compatibility and IPv6 dual-stack need review, so overlaps are not proof of a collision.':'These port values overlap; this does not prove that services are enabled, running or bound.'};
}
async function survey({config,getState,checkerSlots=null,offset=0,limit=25,collectDocker=dockerEvidence,collectSockets=hostSockets}) {
  offset=Math.max(0,Math.min(100000,parseInt(offset,10)||0)); limit=Math.max(1,Math.min(PAGE_SIZE,parseInt(limit,10)||25));
  const serverDir=path.resolve('servers'); let names;
  try { if(fs.lstatSync(serverDir).isSymbolicLink()) throw Error('link'); names=fs.readdirSync(serverDir).filter(x=>/^\d+$/.test(x)).sort((a,b)=>Number(a)-Number(b)); }
  catch { return {error:'server_directory_unavailable',partial:true}; }
  const truncated=names.length>MAX_SERVERS; names=names.slice(0,MAX_SERVERS);
  const dockerInfo=await collectDocker(serverDir), sockets=collectSockets(); const planned=[];
  for (const id of names) {
    const root = path.join(serverDir,id);
    const meta = safeRead(root, 'server.json'); let server = {};
    try { if (meta.status === 'ok') server = JSON.parse(meta.text); } catch (_) {}
    const actualRoot = String(server.software || '').toLowerCase() === 'quilt' ? path.join(root, 'server') : root;
    let safeRoot = false;
    try { safeRoot = !fs.lstatSync(root).isSymbolicLink() && !fs.lstatSync(actualRoot).isSymbolicLink(); } catch (_) {}
    let base = voice.gamePortFor(id);
    try { if (safeRoot) base = servicePorts.actualGamePort(actualRoot, server.software, id, keepsOwnPorts(server)); } catch (_) {}
    const geyser = safeRoot && servicePorts.hasGeyser(actualRoot, server.software);
    const voiceInstalled = safeRoot && voice.findVoiceChatJars(actualRoot, voice.locationFor(server.software)).length > 0;
    const bindings = [['tcp',base,'game'],['udp',base,'game'],['udp',base+33,'voice/geyser'],['tcp',base+66,'map']];
    if (geyser) bindings.push(['tcp',base+33,'geyser']);
    const bridgeConfig = safeRoot ? safeRead(actualRoot, servicePorts.geyserConfigRel(server.software)) : { status: 'unsafe' };
    const extraWebrtc = bridgeConfig.status === 'ok' && configuredWebrtcPort(bridgeConfig.text) === base + 66;
    if (geyser && (voiceInstalled || extraWebrtc)) bindings.push(['udp',base+66,voiceInstalled?'voice':'geyser-webrtc']);
    for (const [protocol,port,service] of bindings) if(port>0 && port<=65535) planned.push({serverId:id,protocol,port,service});
  }
  const configuredOffset=String(config.idOffset||'').match(/^\d+$/)?Number(config.idOffset):NaN;
  if (Number.isInteger(configuredOffset) && configuredOffset+10099<=65535) planned.push({serverId:null,protocol:'tcp',port:configuredOffset+10099,service:'sftp'});
  const records=names.slice(offset,offset+limit).map(id=>{
    const root=path.join(serverDir,id); try { if(!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink()) return {id,error:'unsafe_server_directory'}; } catch { return {id,error:'server_directory_unavailable'}; }
    const f=safeRead(root,'server.json'); let server; try { if(f.status!=='ok') return {id,error:'server_metadata_'+f.status}; server=JSON.parse(f.text); if(!server || typeof server!=='object' || Array.isArray(server)) throw Error(); } catch { return {id,error:'server_metadata_invalid'}; }
    const isQuilt=String(server.software||'').toLowerCase()==='quilt', gameRoot=isQuilt ? path.join(root,'server') : root;
    // Refuse a symlinked nested Quilt root before any reads under it.
    try { if(isQuilt && (!fs.lstatSync(gameRoot).isDirectory() || fs.lstatSync(gameRoot).isSymbolicLink())) return {id,error:'unsafe_server_root'}; } catch { return {id,error:'server_root_unavailable'}; }
    let base=voice.gamePortFor(id);
    try { base=servicePorts.actualGamePort(gameRoot, server.software, id, keepsOwnPorts(server)); } catch (_) {}
    const loc=voice.locationFor(server.software);
    const installed={geyser:jarEvidence(gameRoot,loc.jarDir,servicePorts.isGeyserJar),voice:jarEvidence(gameRoot,loc.jarDir,voice.isVoiceChatJar),dynmap:jarEvidence(gameRoot,'plugins',n=>/dynmap/i.test(n)),bluemap:jarEvidence(gameRoot,'plugins',n=>/bluemap/i.test(n))};
    const software=String(server.software||'').toLowerCase();
    return {id,state:getState(id) ?? 'unknown',software:['paper','spigot','bukkit','vanilla','fabric','quilt','forge','neoforge','velocity','waterfall','purpur'].includes(software)?software:'other', keepsOwnPorts:keepsOwnPorts(server),installed,
      configured:{game:property(gameRoot,'server.properties','server-port','='),voice:property(gameRoot,loc.configRel,'port','[=:]'),dynmap:property(gameRoot,'plugins/dynmap/configuration.txt','webserver-port',':'),bluemap:property(gameRoot,'plugins/BlueMap/webserver.conf','port',':'),geyserSpigot:geyser(gameRoot,'plugins/Geyser-Spigot/config.yml'),geyserVelocity:geyser(gameRoot,'plugins/Geyser-Velocity/config.yml')},
      expectedLaunch:{gameTcp:base,gameUdp:base,geyserTcp:installed.geyser==='detected'?base+33:null,geyserUdp:installed.geyser==='detected'?base+33:null,voiceUdp:base+(installed.geyser==='detected'?66:33),mapTcp:base+66, note:'Predicted docker launch ports, not proof of a running service; admin servers may keep custom settings.'},
      published:{status:dockerInfo.status, truncated:dockerInfo.truncated, mappings:dockerInfo.mappings.filter(m=>m.serverId===id), note:'Only containers associated with this server by their /server bind mount; missing mappings do not prove no container is running.'}, listeners:'unknown'};
  });
  const published=dockerInfo.mappings.map(m=>({serverId:m.serverId,protocol:m.protocol,port:m.hostPort,bindAddress:m.bindAddress}));
  const configured=[];
  for(const record of records) if(record.configured) for(const [key,protocol] of [['game','tcp'],['voice','udp'],['geyserSpigot','udp'],['geyserVelocity','udp'],['dynmap','tcp'],['bluemap','tcp']]) {
    const value=record.configured[key]; if(value.status==='configured' && value.port>0) configured.push({serverId:record.id,protocol,port:value.port,service:key});
  }
  const idOffset=String(config.idOffset||'').match(/^\d+$/)?Number(config.idOffset):NaN,maxServers=String(config.maxServers||'').match(/^\d+$/)?Number(config.maxServers):NaN;
  const cloneBase=String(config.staffCloneServerId||'').match(/^\d+$/)?Number(config.staffCloneServerId):51000;
  const cloneCount=String(config.staffCloneSlots||'').match(/^\d+$/)?Math.max(1,Math.min(32,Number(config.staffCloneSlots))):16;
  const checker=Array.isArray(checkerSlots) && checkerSlots.length<=32 && checkerSlots.every(n=>Number.isSafeInteger(n) && n>=0) ? checkerSlots : null;
  const structural=conflicts(planned,'potential'), publishedOverlap=conflicts(published,'published_overlap');
  const configuredOverlap=conflicts(configured,'potential');
  return {node:config.nodeName||null, range:Number.isInteger(idOffset)&&Number.isInteger(maxServers)&&maxServers>0?{firstId:idOffset,lastId:idOffset+maxServers-1}:null,
    reserved:{sftpPort:Number.isInteger(idOffset)?10000+idOffset+99:null,staffCloneRange:{firstId:cloneBase,lastId:cloneBase+cloneCount-1},modpackCheckerIds:checker,note:'Known configuration only; host and external reservations may not be visible.'},
    pagination:{offset,limit,totalScanned:names.length,nextOffset:offset+limit<names.length?offset+limit:null,truncated},servers:records,
    structuralOverlaps:structural,publishedOverlaps:publishedOverlap,configuredOverlaps:{...configuredOverlap,scope:'current page only; detected config values do not prove services are enabled or listening'},
    docker:{status:dockerInfo.status,truncated:dockerInfo.truncated,malformed:dockerInfo.malformed||0,unmatchedMappings:dockerInfo.mappings.filter(m=>m.serverId===null).length},namespaceSockets:sockets,
    partial:truncated||checker===null||!Number.isInteger(idOffset)||!Number.isInteger(maxServers)||maxServers<1||dockerInfo.status!=='ok'||dockerInfo.truncated||sockets.status!=='ok'||sockets.truncated||records.some(r=>r.error || Object.values(r.configured||{}).some(v=>v.status==='unreadable'||v.status==='unsafe') || Object.values(r.installed||{}).includes('unknown'))||structural.truncated||publishedOverlap.truncated||configuredOverlap.truncated,
    limitations:['Published ports do not prove a service is listening.','Process/container-internal listeners and external firewalls are not inspected.','Snapshots can change during the scan; collision checks are bounded and bind-address compatibility requires review.']};
}
module.exports={survey,property,geyser,conflicts,dockerEvidence};
