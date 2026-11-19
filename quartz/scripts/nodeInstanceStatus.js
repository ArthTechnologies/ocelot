// Bounded local process inspection; no environment variables or command-line
// values are returned. A partial /proc view cannot establish a single instance.
const fs=require('fs'), path=require('path');
const LIMIT=16384, MAX_MS=1500;
function classify(processes, complete, handoff) {
  if (!complete) return { duplicates:null, status:'unknown', processes:processes.length };
  const byId=new Map(processes.map(p=>[p.pid,p]));
  const roots=processes.filter(p=>!byId.has(p.ppid));
  if (roots.length>1) return { duplicates:true, status:'multiple_instances', processes:processes.length, groups:roots.length };
  if (processes.length===0) return { duplicates:null, status:'unknown', processes:0 };
  if (processes.length>2) return handoff ? { duplicates:null,status:'handoff_ambiguous',processes:processes.length } : {duplicates:true,status:'multiple_workers',processes:processes.length};
  return { duplicates:false,status:'single_instance',processes:processes.length, supervisors:roots.length, workers:processes.length-roots.length };
}
function processView(opts={}) {
  const proc=opts.proc || '/proc', root=opts.root || process.cwd(), entry=path.resolve(root,'run.js');
  let dir;try { dir=fs.opendirSync(proc); } catch (_) { return {duplicates:null,status:'unknown',reason:'process_view_unavailable'}; }
  let complete=true, otherEntrypoint=false;const started=Date.now(), processes=[];let visited=0;
  try { let item; while((item=dir.readSync())) {
    const name=item.name;
    if(!/^\d+$/.test(name))continue;
    if(++visited>LIMIT || Date.now()-started>MAX_MS){complete=false;break;}
    const dir=path.join(proc,name);let comm;
    try { comm=fs.readFileSync(path.join(dir,'comm'),'utf8').trim(); }
    catch(_){complete=false;continue;}
    if(!/^(?:node|nodejs)$/.test(comm))continue;
    try {
      const stat=fs.readFileSync(path.join(dir,'stat'),'utf8'),end=stat.lastIndexOf(')');
      if(end<0)throw Error();const fields=stat.slice(end+2).split(' '),state=fields[0],ppid=Number(fields[1]);
      if(!Number.isInteger(ppid))throw Error();if(state==='Z'||state==='X')continue;
      const cwd=fs.readlinkSync(path.join(dir,'cwd'));
      const args=fs.readFileSync(path.join(dir,'cmdline')).toString().split('\0').filter(Boolean);
      if (!args.length) throw Error();
      // A later "run" argument can belong to an unrelated program.
      const script=args[1];
      if (!script || script.startsWith('-')) { if(args.slice(1).some(arg=>/(?:^|\/)run(?:\.js)?$/.test(arg))) otherEntrypoint=true; continue; }
      let target=path.resolve(cwd,script);if(target===path.join(root,'run'))target += '.js';
      if(target===entry)processes.push({pid:Number(name),ppid});
      else if(/(?:^|\/)run(?:\.js)?$/.test(script)) otherEntrypoint=true;
    } catch(_){complete=false;}
  }} catch (_) { complete=false; } finally { dir.closeSync(); }
  let handoff=false;try {const st=fs.lstatSync(path.join(root,'assets/refresh-code.json'));if(st.isSymbolicLink()||!st.isFile()) complete=false;else handoff=true;} catch(e){if(e.code!=='ENOENT')complete=false;}
  if(!processes.some(p=>p.pid===(opts.selfPid ?? process.pid))) complete=false;
  const result=classify(processes,complete,handoff);
  if(otherEntrypoint && result.duplicates === false) { result.duplicates=null; result.status='other_node_entrypoint_ambiguous'; }
  return {...result,scanComplete:complete,scope:'visible local /proc processes matching this checkout run.js', note:'Processes outside this PID namespace or running a different checkout may not be visible; a refresh handoff can make a multi-worker view ambiguous.'};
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
    return {status:value===undefined?'missing':value.trim()===''?'blank':'configured',blank:value===undefined||value.trim()===''};
  } catch(_){return {status:'unavailable',blank:null};} finally {if(fd!==undefined)fs.closeSync(fd);}
}
function survey(opts={}) { return { nodeName:nodeNameStatus(opts.configFile), instances:processView(opts) }; }
module.exports={survey,classify,processView,nodeNameStatus};
