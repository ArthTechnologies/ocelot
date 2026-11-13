const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { search, decodeAccountId } = require('../scripts/ownershipRecordSearch');
const { survey } = require('../scripts/serverCreationSurvey');
const owner = 'acc_dXMtZGFsbGFzLTEqZW1haWw6ZW1tb250bw';
function fixture(fn) {
  return async () => {
    const old = process.cwd(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ownership-search-'));
    process.chdir(tmp);
    try {
      for (const dir of ['accounts','servers','trashbin','logs']) fs.mkdirSync(dir);
      const put=(file,data)=>{ fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(data)); };
      fs.writeFileSync('logs/subscriptions.json','[]');
      fs.writeFileSync('servers.tsv','id\towner\tstage\tname\tsoftware\tversion\tproductID\tallowedAccounts\tspecialDatapacks\tspecialPlugins\n');
      fs.writeFileSync('accounts.tsv','id\tusername\tbillingEmail\tservers\tstripeServers\tfreeServers\tlastSignin\ttoken\tsalt\tpassword\tresetAttempts\n');
      await fn({tmp,put});
    } finally { process.chdir(old); fs.rmSync(tmp,{recursive:true,force:true}); }
  };
}
test('IDs decode only valid base64url and distinguish a possibly truncated seven-character prefix', () => {
  assert.deepEqual(decodeAccountId(owner),{node:'us-dallas-1',provider:'email',usernamePrefix:'emmonto'});
  for (const id of ['acc_@@@','not-an-id','acc_Zm9v','acc__w']) assert.equal(decodeAccountId(id),null);
  const full = 'acc_' + Buffer.from('node*discord:complete_username').toString('base64url');
  assert.equal(decodeAccountId(full).usernamePrefix, 'complete_username');
});
test('exact account IDs take priority and skip legacy accounts.tsv', fixture(async ({put}) => {
  put('accounts/email:someone.json',{accountId:owner,token:'NEVER_RETURN',password:'HIDDEN',servers:['11']});
  const found=search({accountId:owner});
  assert.equal(found.exactAccountRecord,'found'); assert.equal(found.exactIdentifierFound,true); assert.equal(found.complete,false);
  assert.equal(found.scope['accounts.tsv'].status,'skipped');
  assert.equal(found.exactAccountRecordsMatched,1);
  assert.ok(found.matches.some(m=>m.source==='accounts' && m.field==='accountId' && m.kind==='exact_account_id'));
  assert.doesNotMatch(JSON.stringify(found),/NEVER_RETURN|HIDDEN/);
}));
test('decoded prefixes and explicit username mentions are candidates, never exact account ID evidence', fixture(async ({put}) => {
  put('accounts/email:emmonton@example.com.json',{accountId:'different',email:'emmonton@example.com',servers:[]});
  put('accounts/email:emmontoya@example.com.json',{accountId:'another',email:'emmontoya@example.com',servers:[]});
  const found=search({accountId:owner}); assert.equal(found.exactAccountRecord,'not_found'); assert.equal(found.complete,true);
  assert.equal(found.matches.filter(m=>m.kind==='decoded_prefix_candidate' && m.field==='account').length,2);
  assert.equal(found.matches.some(m=>m.kind==='exact_account_id'),false);
  const explicit=search({username:'email:emmonton@example.com'}); assert.ok(explicit.matches.some(m=>m.kind==='exact_username'));
}));
test('searches live, archived and subscription ownership metadata without reading worlds', fixture(async ({put}) => {
  put('servers/11/server.json',{accountId:owner,allowedAccounts:'other',password:'not-exposed'});
  put('trashbin/12-email:emmonton/server.json',{accountId:owner});
  put('logs/subscriptions.json',[{serverId:'11',accountId:owner,owner:'email:emmonton.json',email:'emmonton@example',token:'do-not-leak'}]);
  fs.mkdirSync('servers/11/world',{recursive:true}); fs.writeFileSync('servers/11/world/secret','WORLD_SECRET');
  const found=search({accountId:owner});
  for (const source of ['servers','trashbin','subscriptions']) assert.ok(found.matches.some(m=>m.source===source && m.kind==='exact_account_id'),source);
  assert.equal(found.exactAccountRecord,'not_found');
  assert.doesNotMatch(JSON.stringify(found),/do-not-leak|WORLD_SECRET|not-exposed/);
}));
test('accounts.tsv is a last resort, reads only safe ID and username columns', fixture(async () => {
  fs.appendFileSync('accounts.tsv',`${owner}\temail:emmonton@example.com\temmonton@example.com\t11\t0\t0\t0\tSECRETTOKEN\tSALT\tPASSWORD\t0\n`);
  const found=search({accountId:owner}); assert.equal(found.exactAccountRecord,'found');
  assert.ok(found.matches.some(m=>m.source==='accounts.tsv' && m.kind==='exact_account_id'));
  assert.equal(found.scope['accounts.tsv'].status,'complete'); assert.doesNotMatch(JSON.stringify(found),/SECRETTOKEN|SALT|PASSWORD/);
}));
test('invalid, unsafe and oversized evidence produces unknown rather than a complete negative', fixture(async () => {
  fs.writeFileSync('accounts/bad.json','{'); fs.symlinkSync('/etc/passwd','accounts/link.json');
  fs.writeFileSync('servers.tsv','x'.repeat(1024*1024+1));
  const found=search({accountId:owner}); assert.equal(found.complete,false); assert.equal(found.exactAccountRecord,'unknown');
  assert.equal(found.scope.accounts.status,'incomplete'); assert.equal(found.scope['servers.tsv'].status,'incomplete');
  assert.ok(found.scope.accounts.reasons.includes('invalid_json')); assert.ok(found.scope.accounts.reasons.includes('unreadable_or_unsafe'));
}));
test('absent sources are reported explicitly and complete negatives remain scoped', fixture(async () => {
  fs.rmSync('trashbin',{recursive:true}); fs.unlinkSync('accounts.tsv');
  const found=search({accountId:owner}); assert.equal(found.exactAccountRecord,'not_found'); assert.equal(found.complete,true);
  assert.equal(found.scope.trashbin.status,'absent'); assert.equal(found.scope['accounts.tsv'].status,'absent');
}));
test('creation survey includes owner evidence for conflict, but not a permitted account', fixture(async ({put}) => {
  put('accounts/discord:bulbatrainer.json',{accountId:'different',email:'bulba@example',token:'NEVER_RETURN',servers:['11'],freeServers:0});
  put('servers/11/server.json',{id:'11',accountId:owner,allowedAccounts:''});
  put('accounts/email:emmonton@example.json',{accountId:'else',email:'emmonton@example',servers:[]});
  const input={id:'11',accountName:'discord:bulbatrainer',config:{mode:'provider'},stripe:{},inputs:{}};
  let result=await survey(input);
  assert.equal(result.info.code,102); assert.equal(result.ownershipConflict.ownerId,owner);
  assert.equal(result.ownershipConflict.evidence.exactAccountRecord,'not_found');
  assert.ok(result.ownershipConflict.evidence.matches.some(m=>m.kind==='decoded_prefix_candidate'));
  assert.doesNotMatch(JSON.stringify(result),/NEVER_RETURN/);
  put('servers/11/server.json',{id:'11',accountId:owner,allowedAccounts:'different'});
  result=await survey(input); assert.equal(result.ownershipConflict,undefined);
}));


test('colliding IDs return both account records and warn about identity ambiguity', fixture(async ({put}) => {
  put('accounts/email:first.json',{accountId:owner}); put('accounts/email:second.json',{accountId:owner});
  const result=search({accountId:owner});
  assert.equal(result.exactAccountRecordsMatched,2);
  assert.match(result.notes.join(' '),/collide/);
}));
test('search performs no filesystem writes', fixture(async ({put}) => {
  put('servers/11/server.json',{accountId:owner});
  const methods=['writeFileSync','appendFileSync','mkdirSync','rmSync','renameSync'];
  const originals=methods.map(name=>fs[name]);
  try {
    methods.forEach(name=>{fs[name]=()=>{throw Error('unexpected write');};});
    assert.ok(search({accountId:owner}).matches.some(m=>m.source==='servers'));
  } finally { methods.forEach((name,i)=>{fs[name]=originals[i];}); }
}));


test('finds an ID appearing only in live and archived array and legacy string grants', fixture(async ({put}) => {
  put('servers/20/server.json',{accountId:'other',allowedAccounts:['unrelated',owner]});
  put('trashbin/21-email:another/server.json',{accountId:'another',allowedAccounts:[owner]});
  put('servers/22/server.json',{accountId:'other',allowedAccounts:`other,${owner}`});
  const found=search({accountId:owner});
  for (const [source,record] of [['servers','20'],['trashbin','21-email:another'],['servers','22']]) {
    assert.ok(found.matches.some(m=>m.source===source && m.record===record && m.field==='allowedAccounts' && m.kind==='exact_account_id'));
  }
  assert.equal(found.exactIdentifierFound,true); assert.equal(found.exactAccountRecord,'not_found');
}));
test('finds exact grants in servers.tsv', fixture(async () => {
  fs.appendFileSync('servers.tsv',`23\tother\tcreated\tWorld\tpaper\t1\tplan\tother,${owner}\t\t\n`);
  const found=search({accountId:owner});
  assert.ok(found.matches.some(m=>m.source==='servers.tsv' && m.record==='23' && m.field==='allowedAccounts' && m.kind==='exact_account_id'));
  assert.equal(found.exactIdentifierFound,true);
}));
test('unknown grant shapes and TSV headers cannot produce a confident negative', fixture(async ({put}) => {
  put('accounts/email:malformed.json',{accountId:[owner]});
  put('servers/20/server.json',{accountId:'other',allowedAccounts:{accountId:owner}});
  put('trashbin/21-email:another/server.json',{accountId:'other',allowedAccounts:[42]});
  fs.writeFileSync('servers.tsv','id\towner\n23\tother\n');
  fs.writeFileSync('accounts.tsv','unrecognized\tcolumns\nexample\tother\n');
  const found=search({accountId:owner});
  assert.equal(found.complete,false); assert.equal(found.exactIdentifierFound,null); assert.equal(found.exactAccountRecord,'unknown');
  for (const source of ['accounts','servers','trashbin','servers.tsv']) assert.equal(found.scope[source].status,'incomplete');
  assert.equal(found.scope['accounts.tsv'].status,'complete');
  assert.equal(found.scope['accounts.tsv'].interpretation.status,'incomplete');
}));

test('reordered TSV headers find exact ID, username and possible server slots without secrets', fixture(async () => {
  fs.writeFileSync('accounts.tsv', `password\tservers\tusername\ttoken\tid\tsalt\nPASS_SECRET\t11,12:freed\temail:emmonton@example.com\tTOKEN_SECRET\t${owner}\tSALT_SECRET\n`);
  const found=search({accountId:owner});
  assert.equal(found.exactAccountRecord,'found'); assert.equal(found.scope['accounts.tsv'].status,'complete');
  assert.ok(found.matches.some(m=>m.source==='accounts.tsv' && m.kind==='exact_account_id' && m.record==='line 2'));
  assert.ok(found.matches.some(m=>m.field==='account' && m.candidate==='email:emmonton@example.com'));
  assert.deepEqual(found.matches.filter(m=>m.kind==='possible_server_slot').map(m=>m.candidate),['11','12:freed']);
  assert.doesNotMatch(JSON.stringify(found),/PASS_SECRET|TOKEN_SECRET|SALT_SECRET/);
}));
test('headerless canonical rows retain the first row and label slots as possible', fixture(async () => {
  fs.writeFileSync('accounts.tsv',`${owner}\temail:emmonton@example.com\temmonton@example.com\t11\t0\t0\t0\tTOKEN_SECRET\tSALT_SECRET\tPASS_SECRET\t0\n`);
  const found=search({accountId:owner}); assert.equal(found.exactAccountRecord,'found');
  assert.ok(found.matches.some(m=>m.record==='line 1' && m.field==='accountId' && m.kind==='exact_account_id'));
  assert.ok(found.matches.some(m=>m.field==='account' && m.candidate==='email:emmonton@example.com'));
  assert.ok(found.matches.some(m=>m.field==='server_slot' && m.candidate==='11' && m.kind==='possible_server_slot'));
  assert.doesNotMatch(JSON.stringify(found),/TOKEN_SECRET|SALT_SECRET|PASS_SECRET/);
}));
test('substring mentions do not become exact IDs or expose arbitrary numeric and secret cells', fixture(async () => {
  fs.writeFileSync('accounts.tsv',`unknown\tformat\nq\tpassword_${owner}_suffix\t11\tTOKEN_SECRET\n`);
  const found=search({accountId:owner});
  assert.ok(found.matches.some(m=>m.kind==='id_substring_mention' && m.record==='line 2'));
  assert.equal(found.exactIdentifierFound,false); assert.equal(found.exactAccountRecord,'unknown');
  assert.equal(found.matches.some(m=>m.kind==='possible_server_slot'),false);
  assert.doesNotMatch(JSON.stringify(found),/TOKEN_SECRET|password_/);
}));
test('an exact ID in a non-ID field is a mention, not an account identity', fixture(async () => {
  fs.writeFileSync('accounts.tsv',`id\tusername\tservers\ttoken\tpassword\nother\tdiscord:bulbatrainer\t11\t${owner}\tPASS_SECRET\n`);
  const found=search({accountId:owner}); assert.equal(found.exactIdentifierFound,true); assert.equal(found.exactAccountRecord,'unknown');
  assert.ok(found.matches.some(m=>m.kind==='exact_identifier_cell' && m.field==='id_mention'));
  assert.equal(found.matches.some(m=>m.kind==='exact_account_id'),false);
  assert.ok(found.matches.some(m=>m.kind==='related_username_candidate' && m.candidate==='discord:bulbatrainer'));
  assert.doesNotMatch(JSON.stringify(found),/PASS_SECRET/);
}));
test('decoded username candidates are found even when the ID is absent', fixture(async () => {
  fs.writeFileSync('accounts.tsv',`id\tusername\tservers\nother\temail:emmonton@example.com\t11\n`);
  const found=search({accountId:owner}); assert.equal(found.exactIdentifierFound,false); assert.equal(found.exactAccountRecord,'not_found');
  assert.ok(found.matches.some(m=>m.kind==='decoded_prefix_candidate' && m.candidate==='email:emmonton@example.com'));
  assert.ok(found.matches.some(m=>m.kind==='possible_server_slot' && m.candidate==='11'));
}));
test('unrecognised layouts and truncated or unsafe TSV data do not yield confident negatives', fixture(async () => {
  fs.writeFileSync('accounts.tsv',`mystery\tfield\nanything\t${owner}\n`);
  let found=search({accountId:owner}); assert.equal(found.exactIdentifierFound,true); assert.equal(found.exactAccountRecord,'unknown');
  assert.ok(found.scope['accounts.tsv'].interpretation.reasons.includes('unrecognized_columns'));
  fs.writeFileSync('accounts.tsv','id\tusername\tservers\nother\n');
  found=search({accountId:owner}); assert.equal(found.exactIdentifierFound,false); assert.equal(found.exactAccountRecord,'not_found');
  assert.equal(found.scope['accounts.tsv'].interpretation.status,'incomplete');
  fs.unlinkSync('accounts.tsv'); fs.symlinkSync('/etc/passwd','accounts.tsv');
  found=search({accountId:owner}); assert.equal(found.scope['accounts.tsv'].status,'incomplete'); assert.equal(found.exactAccountRecord,'unknown');
}));
test('creation survey surfaces safe legacy TSV evidence for an ownership conflict', fixture(async ({put}) => {
  put('accounts/discord:bulbatrainer.json',{accountId:'other',email:'bulba@example',token:'LIVE_TOKEN',servers:['11'],freeServers:0});
  put('servers/11/server.json',{id:'11',accountId:owner,allowedAccounts:''});
  fs.writeFileSync('accounts.tsv',`${owner}\temail:emmonton@example.com\temmonton@example.com\t11\t0\t0\t0\tTSV_TOKEN\tTSV_SALT\tTSV_PASSWORD\t0\n`);
  const result=await survey({id:'11',accountName:'discord:bulbatrainer',config:{mode:'provider'},stripe:{},inputs:{}});
  const evidence=result.ownershipConflict.evidence;
  assert.equal(evidence.exactAccountRecord,'found');
  assert.ok(evidence.matches.some(m=>m.source==='accounts.tsv' && m.kind==='possible_server_slot' && m.candidate==='11'));
  assert.doesNotMatch(JSON.stringify(result),/LIVE_TOKEN|TSV_TOKEN|TSV_SALT|TSV_PASSWORD/);
}));


test('blank-first-line synthetic TSV reports whole-file absence independently of columns', fixture(async () => {
  const lines = Array.from({length:801}, (_, i) => `acc_test${i}\tname${i}\tmail${i}\t${i}\t0\t0\t0\ttoken${i}\tsalt${i}\tpassword${i}\t0`);
  fs.writeFileSync('accounts.tsv', '\n' + lines.join('\n') + '\n');
  const result = search({accountId:owner}); const evidence = result.scope['accounts.tsv'];
  assert.equal(evidence.status,'complete'); assert.equal(evidence.rawSearch.status,'complete');
  assert.equal(evidence.rawSearch.accountIdSubstring,'not_found'); assert.equal(evidence.rawSearch.accountIdSubstringCaseInsensitive,'not_found');
  assert.equal(evidence.rawSearch.usernameSubstringCaseInsensitive,'not_found');
  assert.equal(evidence.interpretation.status,'incomplete'); assert.equal(result.exactAccountRecord,'not_found');
  assert.doesNotMatch(JSON.stringify(result),/token[0-9]|salt[0-9]|password[0-9]/);
}));
test('unknown columns still report ID substring and decoded username mentions without raw cells', fixture(async () => {
  fs.writeFileSync('accounts.tsv', `mystery\tfield\nother\tTOKEN_${owner}_SECRET\nother\tpassword_EMMONTO_SECRET\n`);
  const result=search({accountId:owner}), tsv=result.scope['accounts.tsv'];
  assert.equal(tsv.status,'complete'); assert.equal(tsv.rawSearch.accountIdSubstring,'found'); assert.equal(tsv.rawSearch.usernameSubstringCaseInsensitive,'found');
  assert.equal(tsv.interpretation.status,'incomplete'); assert.equal(result.exactAccountRecord,'unknown');
  assert.ok(result.matches.some(m=>m.source==='accounts.tsv' && m.kind==='id_substring_mention' && m.record==='line 2'));
  assert.ok(result.matches.some(m=>m.source==='accounts.tsv' && m.kind==='username_substring_mention' && m.record==='line 3'));
  assert.doesNotMatch(JSON.stringify(result),/TOKEN_|_SECRET|password_/);
}));
test('case-insensitive ID mentions are separate from exact case-sensitive identifiers', fixture(async () => {
  fs.writeFileSync('accounts.tsv',`unknown\t${owner.toUpperCase()}\n`);
  const result=search({accountId:owner}), raw=result.scope['accounts.tsv'].rawSearch;
  assert.equal(raw.accountIdSubstring,'not_found'); assert.equal(raw.accountIdSubstringCaseInsensitive,'found');
  assert.equal(result.exactIdentifierFound,false); assert.ok(result.matches.some(m=>m.kind==='id_case_variant_mention'));
  assert.equal(result.exactAccountRecord,'unknown');
}));
test('raw username search handles explicit username anywhere in a headerless line', fixture(async () => {
  fs.writeFileSync('accounts.tsv','x\ty\nsecret-DISCORDNAME-value\tz\n');
  const result=search({username:'DiscordName'});
  assert.equal(result.scope['accounts.tsv'].rawSearch.usernameSubstringCaseInsensitive,'found');
  assert.equal(result.scope['accounts.tsv'].rawSearch.accountIdSubstring,'not_requested');
  assert.ok(result.matches.some(m=>m.kind==='username_substring_mention' && m.record==='line 2'));
  assert.doesNotMatch(JSON.stringify(result),/secret-|-value/);
}));
test('unreadable or oversized TSV cannot claim a completed raw search', fixture(async () => {
  fs.unlinkSync('accounts.tsv'); fs.symlinkSync('/etc/passwd','accounts.tsv');
  let raw=search({accountId:owner}).scope['accounts.tsv'].rawSearch;
  assert.equal(raw.status,'incomplete'); assert.equal(raw.accountIdSubstring,'unknown'); assert.equal(raw.usernameSubstringCaseInsensitive,'unknown');
  fs.unlinkSync('accounts.tsv'); fs.writeFileSync('accounts.tsv','x'.repeat(1024*1024+1));
  raw=search({accountId:owner}).scope['accounts.tsv'].rawSearch;
  assert.equal(raw.status,'incomplete'); assert.equal(raw.accountIdSubstring,'unknown');
}));
test('TSV raw findings remain visible through survey ownership conflict', fixture(async ({put}) => {
  put('accounts/discord:test.json',{accountId:'different',email:'different@example',token:'PRIVATE',servers:['11'],freeServers:0});
  put('servers/11/server.json',{accountId:owner,allowedAccounts:''});
  fs.writeFileSync('accounts.tsv', '\nunknown\tx\ny\tSECRET_EMMONTO_VALUE\n');
  const result=await survey({id:'11',accountName:'discord:test',config:{mode:'provider'},stripe:{},inputs:{}});
  const raw=result.ownershipConflict.evidence.scope['accounts.tsv'].rawSearch;
  assert.equal(raw.status,'complete'); assert.equal(raw.accountIdSubstring,'not_found'); assert.equal(raw.usernameSubstringCaseInsensitive,'found');
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|SECRET_/);
}));


test('a short or changed read reports the raw TSV search as incomplete', fixture(async () => {
  fs.writeFileSync('accounts.tsv','x'.repeat(300));
  const original=fs.readSync;
  try {
    fs.readSync=function(fd,buffer,offset,length,position) {
      const count=original.call(fs,fd,buffer,offset,length,position);
      return length === 301 ? count - 1 : count;
    };
    const result=search({accountId:owner});
    assert.equal(result.scope['accounts.tsv'].status,'incomplete');
    assert.equal(result.scope['accounts.tsv'].rawSearch.status,'incomplete');
    assert.equal(result.scope['accounts.tsv'].rawSearch.accountIdSubstring,'unknown');
    assert.ok(result.scope['accounts.tsv'].reasons.includes('changed_during_read'));
  } finally { fs.readSync=original; }
}));
