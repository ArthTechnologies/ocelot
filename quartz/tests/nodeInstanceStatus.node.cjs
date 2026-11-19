const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {classify,processView,nodeNameStatus}=require('../scripts/nodeInstanceStatus');
test('groups supervisor and worker without calling them duplicates',()=>{
  assert.equal(classify([{pid:1,ppid:0},{pid:2,ppid:1}],true,false).duplicates,false);
  assert.equal(classify([{pid:1,ppid:0},{pid:2,ppid:1},{pid:3,ppid:0},{pid:4,ppid:3}],true,false).duplicates,true);
  assert.equal(classify([{pid:1,ppid:0},{pid:2,ppid:1},{pid:3,ppid:1}],true,true).duplicates,null);
  assert.equal(classify([{pid:1,ppid:0}],false,false).duplicates,null);
});
test('detects missing, blank, whitespace, configured, and unreadable names without returning secrets',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'node-name-')),file=path.join(dir,'config');
  try {assert.equal(nodeNameStatus(file).status,'unavailable');
    for(const [text,status] of [['mode=provider','missing'],['nodeName=','blank'],['nodeName=   ','blank'],['nodeName=dallas\npassword=SECRET','configured']]){fs.writeFileSync(file,text);const r=nodeNameStatus(file);assert.equal(r.status,status);assert.doesNotMatch(JSON.stringify(r),/SECRET|dallas/);}
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('scans synthetic process tree and returns unknown for inaccessible or other-checkout entries',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'node-proc-')),proc=path.join(dir,'proc'),root=path.join(dir,'quartz');
  fs.mkdirSync(proc);fs.mkdirSync(path.join(root,'assets'),{recursive:true});
  const put=(pid,ppid,cwd,args,state='S')=>{const d=path.join(proc,String(pid));fs.mkdirSync(d);fs.writeFileSync(path.join(d,'comm'),'node\n');fs.writeFileSync(path.join(d,'stat'),`${pid} (node) ${state} ${ppid} 0 0`);fs.symlinkSync(cwd,path.join(d,'cwd'));fs.writeFileSync(path.join(d,'cmdline'),args.join('\0')+'\0');};
  try {
    put(1,0,root,['node','run']);put(2,1,root,['node',path.join(root,'run.js')]);
    let r=processView({proc,root,selfPid:2});assert.equal(r.duplicates,false);assert.equal(r.processes,2);
    put(3,0,root,['node','run.js']);r=processView({proc,root,selfPid:2});assert.equal(r.duplicates,true);
    fs.rmSync(path.join(proc,'3'),{recursive:true});fs.writeFileSync(path.join(root,'assets/refresh-code.json'),'{}');put(4,1,root,['node','run.js']);
    r=processView({proc,root,selfPid:2});assert.equal(r.duplicates,null);assert.equal(r.status,'handoff_ambiguous');
    fs.rmSync(path.join(proc,'4'),{recursive:true});fs.unlinkSync(path.join(root,'assets/refresh-code.json'));fs.symlinkSync('/tmp',path.join(root,'assets/refresh-code.json'));
    r=processView({proc,root,selfPid:2});assert.equal(r.duplicates,null);assert.equal(r.scanComplete,false);fs.unlinkSync(path.join(root,'assets/refresh-code.json'));
    put(5,0,'/tmp',['node','run.js']);r=processView({proc,root,selfPid:2});assert.equal(r.duplicates,null);
    fs.unlinkSync(path.join(proc,'5','comm'));r=processView({proc,root,selfPid:2});assert.equal(r.duplicates,null);assert.equal(r.scanComplete,false);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
