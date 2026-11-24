// Coordinate operations that spend the same billing group's server capacity.
// Locks are held only within this Quartz worker and released by the caller.
const active = new Set();
function acquire(accountName, account) {
  const email = typeof account?.email === 'string' ? account.email.toLowerCase() : '';
  const key = email ? `email:${email}` : `account:${accountName}`;
  if (active.has(key)) return null;
  active.add(key);
  let released = false;
  return () => { if (!released) { released = true; active.delete(key); } };
}
function holdResponse(res, release) {
  if (typeof res.once === 'function') {
    res.once('finish', release);
  }
  for (const method of ['json', 'send']) {
    if (typeof res[method] !== 'function') continue;
    const original = res[method];
    res[method] = function (...args) {
      try { return original.apply(this, args); } finally { release(); }
    };
  }
}
module.exports = { acquire, holdResponse };
