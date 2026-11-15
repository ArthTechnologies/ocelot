// Bounded metadata-only search. Never traverses worlds or returns record contents.
const fs = require('fs');
const path = require('path');
const MAX_FILES = 4000, MAX_BYTES = 8 * 1024 * 1024, MAX_FILE = 1024 * 1024, MAX_MATCHES = 100;

function decodeAccountId(id) {
  if (typeof id !== 'string' || !/^acc_[A-Za-z0-9_-]+$/.test(id)) return null;
  try {
    const encoded = id.slice(4), raw = Buffer.from(encoded, 'base64url');
    if (raw.toString('base64url') !== encoded) return null;
    const text = raw.toString('utf8');
    if (Buffer.from(text, 'utf8').compare(raw) !== 0) return null;
    const separator = text.indexOf('*');
    if (separator < 1) return null;
    const stem = text.slice(separator + 1);
    const match = /^(email|google|discord):([^\x00-\x1f]{1,256})$/i.exec(stem);
    if (!match) return null;
    return { node: text.slice(0, separator), provider: match[1].toLowerCase(), usernamePrefix: match[2] };
  } catch (_) { return null; }
}

function search({ accountId, username } = {}) {
  if (accountId !== undefined && (typeof accountId !== 'string' || !accountId || accountId.length > 256)) throw new TypeError('Invalid account ID');
  if (username !== undefined && (typeof username !== 'string' || !username || username.length > 256)) throw new TypeError('Invalid username');
  if (!accountId && !username) throw new TypeError('Supply an account ID or username');
  const decoded = accountId ? decodeAccountId(accountId) : null;
  const needle = String(username || decoded?.usernamePrefix || '').replace(/^(email|discord|google):/i, '').toLowerCase();
  const matches = [], scope = {}, notes = [];
  let fileCount = 0, bytes = 0, limited = false, exactAccount = false, exactIdentifier = false;
  let tsvAccountAmbiguous = false;
  const exactAccountRecords = new Set();
  const mark = (loc, reason) => { scope[loc].status = 'incomplete'; if (!scope[loc].reasons.includes(reason)) scope[loc].reasons.push(reason); };
  function hit(loc, record, field, kind, candidate) {
    if (kind === 'exact_account_id' || kind === 'exact_identifier_cell') exactIdentifier = true;
    if ((loc === 'accounts' || loc === 'accounts.tsv') && field === 'accountId' && kind === 'exact_account_id') { exactAccount = true; exactAccountRecords.add(loc + ':' + record); }
    if (matches.length >= MAX_MATCHES) { limited = true; mark(loc, 'match_limit'); return; }
    const item = { source: loc, record, field, kind };
    if (candidate !== undefined) item.candidate = candidate;
    matches.push(item);
  }
  function usernameMatch(value) {
    if (!needle || typeof value !== 'string') return null;
    const v = value.toLowerCase();
    // Decoded IDs are generated from at most seven characters: always label
    // these as possible prefixes, even when the record's name is exactly that.
    if (!username) return v.startsWith(needle) ? 'decoded_prefix_candidate' : null;
    return v === needle ? 'exact_username' : v.includes(needle) ? 'partial_username' : null;
  }
  function inspectName(loc, record, field, value) {
    if (typeof value !== 'string') return;
    const bare = value.replace(/\.json$/, '').replace(/^(email|discord|google):/i, '');
    const kind = usernameMatch(bare);
    if (kind) hit(loc, record, field, kind);
  }
  function inspectId(loc, record, field, value) {
    if (value == null) return;
    if (typeof value !== 'string') { mark(loc, 'invalid_identifier'); return; }
    if (accountId && value === accountId) hit(loc, record, field, 'exact_account_id');
  }
  function read(file, loc) {
    if (fileCount >= MAX_FILES) { limited = true; mark(loc, 'file_limit'); return null; }
    fileCount++;
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) { mark(loc, 'not_regular_file'); return null; }
      if (stat.size > MAX_FILE || bytes + stat.size > MAX_BYTES) { limited = true; mark(loc, stat.size > MAX_FILE ? 'file_too_large' : 'byte_limit'); return null; }
      const buffer = Buffer.alloc(stat.size + 1), n = fs.readSync(fd, buffer, 0, buffer.length, 0);
      bytes += n;
      const after = fs.fstatSync(fd);
      if (n !== stat.size || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs) { mark(loc, 'changed_during_read'); return null; }
      return buffer.subarray(0,n).toString('utf8');
    } catch (e) { if (e.code !== 'ENOENT') mark(loc, 'unreadable_or_unsafe'); else mark(loc, 'changed_during_read'); return null; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  function json(file, loc) {
    const raw = read(file, loc); if (raw === null) return null;
    try { const data = JSON.parse(raw); if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error(); return data; }
    catch (_) { mark(loc, 'invalid_json'); return null; }
  }
  function folder(loc, dir, visit) {
    scope[loc] = { status: 'complete', reasons: [] };
    let d;
    try {
      const stat = fs.lstatSync(dir); if (!stat.isDirectory() || stat.isSymbolicLink()) { mark(loc, 'unreadable_or_unsafe'); return; }
      d = fs.opendirSync(dir);
      let entry, count = 0;
      while ((entry = d.readSync())) {
        if (++count > MAX_FILES || fileCount >= MAX_FILES || bytes >= MAX_BYTES) { limited = true; mark(loc, 'scan_limit'); break; }
        visit(entry);
      }
    } catch (e) { if (!d && e.code === 'ENOENT') scope[loc].status = 'absent'; else mark(loc, 'unreadable_or_unsafe'); }
    finally { if (d) d.closeSync(); }
  }
  function single(loc, file, cb) {
    scope[loc] = { status: 'complete', reasons: [] };
    try { fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') { scope[loc].status = 'absent'; return; } mark(loc, 'unreadable_or_unsafe'); return; }
    const raw = read(file, loc); if (raw !== null) cb(raw);
  }
  folder('accounts', 'accounts', entry => {
    if (!entry.name.endsWith('.json')) return;
    if (!entry.isFile()) { mark('accounts', 'unreadable_or_unsafe'); return; }
    const stem = entry.name.slice(0, -5), data = json(path.join('accounts',entry.name), 'accounts');
    if (!data) return;
    inspectId('accounts', stem, 'accountId', data.accountId);
    inspectName('accounts', stem, 'account', stem);
    inspectName('accounts', stem, 'email', data.email);
  });
  function serverData(loc, record, file) {
    const data = json(file, loc); if (!data) return;
    inspectId(loc, record, 'accountId', data.accountId);
    if (data.allowedAccounts != null) {
      const allowed = typeof data.allowedAccounts === 'string' ? data.allowedAccounts.split(',') : data.allowedAccounts;
      if (!Array.isArray(allowed)) mark(loc, 'invalid_allowed_accounts');
      else for (const value of allowed) {
        if (typeof value !== 'string') mark(loc, 'invalid_allowed_accounts');
        else inspectId(loc, record, 'allowedAccounts', value);
      }
    }
  }
  folder('servers', 'servers', entry => {
    if (!/^\d{1,9}$/.test(entry.name)) return;
    if (!entry.isDirectory()) { mark('servers', 'unreadable_or_unsafe'); return; }
    const file = path.join('servers', entry.name, 'server.json');
    try { fs.lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') mark('servers','unreadable_or_unsafe'); return; }
    serverData('servers', entry.name, file);
  });
  folder('trashbin', 'trashbin', entry => {
    const match = /^(\d{1,9})-(.+)$/.exec(entry.name); if (!match) return;
    if (!entry.isDirectory()) { mark('trashbin', 'unreadable_or_unsafe'); return; }
    inspectId('trashbin', entry.name, 'archive_owner', match[2]);
    inspectName('trashbin', entry.name, 'archive_owner', match[2]);
    const file = path.join('trashbin', entry.name, 'server.json');
    try { fs.lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') mark('trashbin','unreadable_or_unsafe'); return; }
    serverData('trashbin', entry.name, file);
  });
  single('subscriptions', 'logs/subscriptions.json', raw => {
    let entries; try { entries = JSON.parse(raw); if (!Array.isArray(entries)) throw Error(); } catch (_) { mark('subscriptions','invalid_json'); return; }
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') { mark('subscriptions','invalid_record'); continue; }
      const record = /^\d{1,9}$/.test(String(entry.serverId)) ? String(entry.serverId) : '(unknown server)';
      inspectId('subscriptions', record, 'accountId', entry.accountId);
      inspectId('subscriptions', record, 'owner', entry.owner);
      inspectName('subscriptions', record, 'owner', entry.owner);
      inspectName('subscriptions', record, 'email', entry.email);
    }
  });
  single('servers.tsv', 'servers.tsv', raw => {
    const lines = raw.split(/\r?\n/), header = lines.shift().split('\t');
    const idColumn = header.indexOf('id'), ownerColumn = header.indexOf('owner'), allowedColumn = header.indexOf('allowedAccounts');
    if (idColumn < 0 || ownerColumn < 0 || allowedColumn < 0) { mark('servers.tsv', 'invalid_header'); return; }
    for (const line of lines) {
      if (!line) continue;
      const cols = line.split('\t');
      if (cols.length <= Math.max(idColumn, ownerColumn, allowedColumn)) { mark('servers.tsv','invalid_record'); continue; }
      inspectId('servers.tsv', cols[idColumn], 'accountId', cols[ownerColumn]);
      for (const value of cols[allowedColumn].split(',')) inspectId('servers.tsv', cols[idColumn], 'allowedAccounts', value);
    }
  });
  if (exactAccount) scope['accounts.tsv'] = { status: 'skipped', reasons: ['exact_account_already_found'] };
  else single('accounts.tsv', 'accounts.tsv', raw => {
    const lines = raw.split(/\r?\n/);
    const firstNonempty = lines.findIndex(line => line.length > 0);
    const columns = (firstNonempty < 0 ? '' : lines[firstNonempty]).split('\t').map(x => x.trim().toLowerCase());
    const rawId = accountId ? lines.some(line => line.includes(accountId)) : null;
    const rawIdInsensitive = accountId ? lines.some(line => line.toLowerCase().includes(accountId.toLowerCase())) : null;
    const rawUsername = needle ? lines.some(line => line.toLowerCase().includes(needle)) : null;
    scope['accounts.tsv'].rawSearch = { status: 'complete',
      accountIdSubstring: accountId ? (rawId ? 'found' : 'not_found') : 'not_requested',
      accountIdSubstringCaseInsensitive: accountId ? (rawIdInsensitive ? 'found' : 'not_found') : 'not_requested',
      usernameSubstringCaseInsensitive: needle ? (rawUsername ? 'found' : 'not_found') : 'not_requested' };
    const interpretation = scope['accounts.tsv'].interpretation = { status: 'complete', reasons: [] };
    const uncertain = reason => { interpretation.status = 'incomplete'; if (!interpretation.reasons.includes(reason)) interpretation.reasons.push(reason); };

    // The current producer uses id, username, billingEmail, servers, ...;
    // named fields may also be reordered. Duplicate names are not reliable.
    const unique = name => columns.indexOf(name) === columns.lastIndexOf(name) ? columns.indexOf(name) : -1;
    const idColumn = unique('id') >= 0 ? unique('id') : unique('accountid');
    const usernameColumn = unique('username');
    const serversColumn = unique('servers');
    const hasHeader = idColumn >= 0 || usernameColumn >= 0 || serversColumn >= 0;
    const credibleName = value => typeof value === 'string' && /^(?:email|google|discord):[A-Za-z0-9_.@+\-]{1,254}$/i.test(value);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]; if (!line) continue;
      const cells = line.split('\t');
      const record = `line ${index + 1}`;
      // Match every cell, including otherwise unrecognised fields, without
      // returning the matching cell: it may be a password, token or salt.
      const exact = !!accountId && cells.some(cell => cell === accountId);
      const substring = !!accountId && cells.some(cell => cell !== accountId && cell.includes(accountId));
      const caseVariant = !!accountId && !exact && !substring && line.toLowerCase().includes(accountId.toLowerCase());
      const rawNameMention = !!needle && line.toLowerCase().includes(needle);
      if (substring) hit('accounts.tsv', record, 'id_mention', 'id_substring_mention');
      if (caseVariant) hit('accounts.tsv', record, 'id_mention', 'id_case_variant_mention');
      if (rawNameMention) hit('accounts.tsv', record, 'username_mention', 'username_substring_mention');
      if (hasHeader && index === firstNonempty) {
        if (exact) { hit('accounts.tsv', record, 'id_mention', 'exact_identifier_cell'); uncertain('unclassified_id_mention'); tsvAccountAmbiguous = true; }
        continue;
      }
      // Headerless rows matching the current writer's complete positional
      // structure can be interpreted cautiously. Other layouts remain
      // searchable for ID mentions, but their columns are not identified.
      const canonical = !hasHeader && cells.length >= 11 && /^acc_[A-Za-z0-9_-]+$/.test(cells[0]) && credibleName(cells[1]);
      const rowIdColumn = hasHeader ? idColumn : canonical ? 0 : -1;
      const rowNameColumn = hasHeader ? usernameColumn : canonical ? 1 : -1;
      const rowServersColumn = hasHeader ? serversColumn : canonical ? 3 : -1;
      if (!hasHeader && !canonical) uncertain('unrecognized_columns');
      if (hasHeader && (idColumn < 0 || usernameColumn < 0)) uncertain('unrecognized_columns');
      if (hasHeader && cells.length <= Math.max(idColumn, usernameColumn, serversColumn)) uncertain('invalid_record');
      if (exact) {
        if (rowIdColumn >= 0 && cells[rowIdColumn] === accountId) hit('accounts.tsv', record, 'accountId', 'exact_account_id');
        else { hit('accounts.tsv', record, 'id_mention', 'exact_identifier_cell'); uncertain('unclassified_id_mention'); tsvAccountAmbiguous = true; }
      }
      if ((substring || caseVariant) && rowIdColumn < 0) tsvAccountAmbiguous = true;
      const name = rowNameColumn >= 0 ? cells[rowNameColumn] : null;
      let nameKind = null;
      if (credibleName(name)) {
        const bare = name.replace(/^(email|discord|google):/i, '');
        nameKind = usernameMatch(bare);
        if (nameKind || exact || substring) hit('accounts.tsv', record, 'account', nameKind || 'related_username_candidate', name);
      } else if (name && rowNameColumn >= 0) uncertain('unrecognized_username');
      // Only a recognised servers column is interpreted; numbers in other
      // fields may be free-slot counts, timestamps, tokens or passwords.
      if ((exact || substring || nameKind) && rowServersColumn >= 0 && cells[rowServersColumn]) {
        const slots = cells[rowServersColumn].split(',');
        if (slots.every(slot => /^\d{1,9}(?::freed)?$/.test(slot))) {
          for (const slot of slots) {
            hit('accounts.tsv', record, 'server_slot', 'possible_server_slot', slot);
            if (matches.length >= MAX_MATCHES) { limited = true; mark('accounts.tsv', 'match_limit'); break; }
          }
        } else uncertain('unrecognized_servers');
      }
    }
  });
  if (!scope['accounts.tsv'].rawSearch) {
    const status = scope['accounts.tsv'].status;
    scope['accounts.tsv'].rawSearch = { status, accountIdSubstring: accountId ? 'unknown' : 'not_requested',
      accountIdSubstringCaseInsensitive: accountId ? 'unknown' : 'not_requested',
      usernameSubstringCaseInsensitive: needle ? 'unknown' : 'not_requested' };
  }
  const complete = !limited && Object.values(scope).every(x => x.status !== 'incomplete' && x.status !== 'skipped');
  if (decoded) notes.push('The encoded username can be truncated to seven characters; decoded-prefix matches are candidates and account IDs can collide.');
  return { decoded, matches, scope, complete, exactIdentifierFound: accountId ? (exactIdentifier ? true : complete ? false : null) : null,
    exactAccountRecord: accountId ? (exactAccount ? 'found' : complete && !tsvAccountAmbiguous ? 'not_found' : 'unknown') : 'not_requested',
    exactAccountRecordsMatched: exactAccountRecords.size, notes };
}
// Slot search reads only account and archive metadata, never world files.
// A reference is evidence, not proof of ownership. Limits apply across sources.
function searchSlot(id) {
  if (typeof id !== 'string' || !/^\d{1,9}$/.test(id)) throw new TypeError('Invalid slot');
  const matches = [], scope = {}, MAX_ENTRIES = 4000;
  let count = 0, bytes = 0;
  function incomplete(source, reason) {
    scope[source].status = 'incomplete';
    if (!scope[source].reasons.includes(reason)) scope[source].reasons.push(reason);
  }
  function read(file, source) {
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_FILE || bytes + st.size > MAX_BYTES) { incomplete(source, 'unsafe_or_limit'); return null; }
      const buf = Buffer.alloc(st.size + 1), n = fs.readSync(fd, buf, 0, buf.length, 0), after = fs.fstatSync(fd);
      bytes += n;
      if (n !== st.size || after.size !== st.size || after.mtimeMs !== st.mtimeMs) { incomplete(source, 'changed_during_read'); return null; }
      const data = JSON.parse(buf.subarray(0,n).toString('utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('invalid');
      return data;
    } catch (e) { incomplete(source, 'unreadable_or_invalid'); return null; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  function directory(source, visit) {
    scope[source] = { status: 'complete', reasons: [] };
    let dir;
    try {
      const st = fs.lstatSync(source);
      if (!st.isDirectory() || st.isSymbolicLink()) { incomplete(source, 'unsafe_directory'); return; }
      dir = fs.opendirSync(source); let entry;
      while ((entry = dir.readSync())) {
        if (++count > MAX_ENTRIES) { incomplete(source, 'entry_limit'); break; }
        visit(entry);
      }
    } catch (e) { if (!dir && e.code === 'ENOENT') scope[source].status = 'absent'; else incomplete(source, 'unreadable'); }
    finally { if (dir) dir.closeSync(); }
  }
  scope.slot = { status:'complete', reasons:[] };
  let ownerId = null;
  try {
    const dir = path.join('servers',id), stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) incomplete('slot','unsafe_directory');
    else {
      const file = path.join(dir,'server.json');
      try {
        fs.lstatSync(file);
        const data = read(file,'slot');
        if (data) {
          ownerId = typeof data.accountId === 'string' && data.accountId ? data.accountId : null;
          matches.push({ source:'slot', ownerAccountId:ownerId });
        }
      } catch (e) { if (e.code === 'ENOENT') scope.slot.status='metadata_absent'; else incomplete('slot','unreadable'); }
    }
  } catch (e) { if (e.code === 'ENOENT') scope.slot.status='absent'; else incomplete('slot','unreadable'); }
  directory('accounts', entry => {
    if (!entry.name.endsWith('.json')) return;
    if (!entry.isFile()) { incomplete('accounts', 'unsafe_entry'); return; }
    const data = read(path.join('accounts', entry.name), 'accounts');
    if (!data) return;
    if (!Array.isArray(data.servers)) { if (data.servers != null) incomplete('accounts', 'invalid_servers'); return; }
    const refs = data.servers.filter(value => String(value) === id || String(value) === id + ':freed');
    if (refs.length) matches.push({ source:'accounts', account:entry.name.slice(0,-5), accountId:typeof data.accountId === 'string' ? data.accountId : null, reference: String(refs[0]) });
  });
  directory('trashbin', entry => {
    if (!entry.name.startsWith(id + '-')) return;
    if (!entry.isDirectory()) { incomplete('trashbin', 'unsafe_entry'); return; }
    const record = { source:'trashbin', archive:entry.name, ownerAccountId:null };
    const file = path.join('trashbin', entry.name, 'server.json');
    try { fs.lstatSync(file); const data = read(file, 'trashbin'); if (data && typeof data.accountId === 'string') record.ownerAccountId = data.accountId; record.metadata = data ? 'present' : 'unreadable'; if (!ownerId && record.ownerAccountId) ownerId = record.ownerAccountId; }
    catch (e) { if (e.code === 'ENOENT') record.metadata = 'absent'; else incomplete('trashbin', 'unreadable'); }
    matches.push(record);
  });
  let ownerIdentifierSearch = null;
  if (ownerId) { try { ownerIdentifierSearch = search({ accountId:ownerId }); } catch (_) { ownerIdentifierSearch = { complete:false, error:'Owner identifier search unavailable.' }; } }
  return { slotId:id, matches, scope, ownerIdentifierSearchId:ownerId, ownerIdentifierSearch, complete:Object.values(scope).every(x => x.status !== 'incomplete'), notes:['Account slot references and archive names are evidence, not proof of ownership. Slot discovery searches only account JSON and matching archive metadata. Only the live owner or the first archive owner identifier is searched; its search has its own scope and completeness.'] };
}

module.exports = { decodeAccountId, search, searchSlot };
