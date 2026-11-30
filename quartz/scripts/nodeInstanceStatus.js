// Bounded local process inspection; no environment variables or command-line
// values are returned. A partial /proc view cannot establish a single instance.
const fs=require('fs'), path=require('path');
const LIMIT=16384, MAX_MS=1500;
function classify(processes, complete, handoff, launchers=[]) {
  const byId=new Map(processes.map(p=>[p.pid,p]));
  const roots=processes.filter(p=>!byId.has(p.ppid));
  const base={processes:processes.length,groups:roots.length,launchers:launchers.length};
  // Independent roots or independent autorestart loops are positive evidence,
  // even if unrelated processes could not be inspected.
  if ((roots.length>1 && new Set(roots.map(p=>p.ppid)).size>1) || launchers.length>1)
    return {...base,duplicates:true,status:'multiple_instances'};
  if (!complete || !processes.length || roots.length>1)
    return {...base,duplicates:null,status:'unknown'};
  if (launchers.length && roots[0].ppid!==launchers[0].pid)
    return {...base,duplicates:null,status:'launcher_ancestry_ambiguous'};
  if (processes.length>2) return {...base,duplicates:null,status:handoff?'handoff_ambiguous':'multiple_workers_ambiguous'};
  return {...base,duplicates:false,status:'single_instance',supervisors:roots.length,workers:processes.length-roots.length};
}
function processView(opts={}) {
  const proc=opts.proc || '/proc', root=path.resolve(opts.root || process.cwd()), entry=path.join(root,'run.js');
  let dir;try { dir=fs.opendirSync(proc); } catch (_) { return {duplicates:null,status:'unknown',scanComplete:false,incompleteReasons:['process_view_unavailable']}; }
  const reasons=new Set(), processes=[], launchers=[];let otherEntrypoint=false,visited=0;const started=Date.now();
  function failed(e,reason,d) { if(e.code==='ENOENT' || e.code==='ESRCH') { try { fs.statSync(d); } catch (gone) { if(gone.code==='ENOENT' || gone.code==='ESRCH') return; } } reasons.add(reason); }
  try { let item; while((item=dir.readSync())) {
    const name=item.name;if(!/^\d+$/.test(name))continue;
    if(++visited>(opts.limit ?? LIMIT) || Date.now()-started>(opts.maxMs ?? MAX_MS)){reasons.add('scan_limit');break;}
    const d=path.join(proc,name);let comm,args;
    try { comm=fs.readFileSync(path.join(d,'comm'),'utf8').trim(); } catch(e){failed(e,'process_metadata_unreadable',d);continue;}
    if(!/^(?:node|nodejs|MainThread|bash|sh)$/.test(comm))continue;
    try {args=fs.readFileSync(path.join(d,'cmdline')).toString().split('\0').filter(Boolean);} catch(e){failed(e,'candidate_arguments_unreadable',d);continue;}
    const script=args[1];
    const isNode=/^(?:node|nodejs)$/.test(comm) || (comm==='MainThread' && /^(?:node|nodejs)$/.test(path.basename(args[0] || '')));
    const candidate=isNode ? script && /(?:^|\/)run(?:\.js)?$/.test(script) : /^(?:bash|sh)$/.test(comm) && script && /(?:^|\/)autorestart\.sh$/.test(script);
    if(!candidate) {if(isNode && script && script.startsWith('-') && args.slice(2).some(arg=>/(?:^|\/)run(?:\.js)?$/.test(arg))) otherEntrypoint=true;continue;}
    try {
      // MainThread is shared by other programs; argv alone is not identity.
      if(comm==='MainThread' && !/^(?:node|nodejs)$/.test(path.basename(fs.readlinkSync(path.join(d,'exe')).replace(/ \(deleted\)$/, '')))) continue;
      const stat=fs.readFileSync(path.join(d,'stat'),'utf8'),end=stat.lastIndexOf(')');
      if(end<0)throw Error();const fields=stat.slice(end+2).split(' '),state=fields[0],ppid=Number(fields[1]);
      if(!Number.isInteger(ppid))throw Error();if(state==='Z'||state==='X')continue;
      const cwd=fs.readlinkSync(path.join(d,'cwd'));
      let target=path.resolve(cwd,script);if(isNode && target===path.join(root,'run'))target += '.js';
      if(target===(isNode?entry:path.join(root,'scripts/autorestart.sh'))) (isNode?processes:launchers).push({pid:Number(name),ppid});
      else if(isNode) otherEntrypoint=true;
    } catch(e){failed(e,'candidate_identity_unavailable',d);}
  }} catch (_) { reasons.add('process_scan_failed'); } finally { try{dir.closeSync();}catch(_){reasons.add('process_scan_failed');} }
  let handoff=false;try {const st=fs.lstatSync(path.join(root,'assets/refresh-code.json'));if(st.isSymbolicLink()||!st.isFile()) reasons.add('handoff_unreadable');else handoff=true;} catch(e){if(e.code!=='ENOENT')reasons.add('handoff_unreadable');}
  if(!processes.some(p=>p.pid===(opts.selfPid ?? process.pid))) reasons.add('self_not_observed');
  if(otherEntrypoint) reasons.add('other_node_entrypoint');
  const complete=reasons.size===0, result=classify(processes,complete,handoff,launchers);
  return {...result,scanComplete:complete,incompleteReasons:[...reasons],scope:'visible local /proc processes matching this checkout run.js or scripts/autorestart.sh', note:'Other PID namespaces, checkouts and nonstandard launchers may be invisible; counts are a point-in-time observation.'};
}
function nodeNameStatus(file='config.txt') {
  let fd;
  try {
    const target=fs.realpathSync(file);
    fd=fs.openSync(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const st=fs.fstatSync(fd);if(!st.isFile()||st.size>1024*1024)throw Error();
    const buf=Buffer.alloc(st.size+1),n=fs.readSync(fd,buf,0,buf.length,0),after=fs.fstatSync(fd);
    if(n!==st.size||after.size!==st.size||after.mtimeMs!==st.mtimeMs||fs.realpathSync(file)!==target)throw Error();
    let value;for(const line of buf.subarray(0,n).toString('utf8').split('\n')) {const parts=line.split('=');if(parts[0]==='nodeName')value=parts[1];}
    return {status:value===undefined?'missing':value.trim()===''?'blank':'configured',blank:value===undefined||value.trim()==='',identityValidated:false};
  } catch(_){return {status:'unavailable',blank:null,identityValidated:false};} finally {if(fd!==undefined)fs.closeSync(fd);}
}
function survey(opts={}) { return { nodeName:nodeNameStatus(opts.configFile), instances:processView(opts) }; }
module.exports={survey,classify,processView,nodeNameStatus};
