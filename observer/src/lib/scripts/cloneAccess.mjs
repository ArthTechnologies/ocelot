// These links carry navigation data, never an account credential.
/** @param {string | null | undefined} value */
export function normalizeNode(value) {
  try {
    if (!value) return null;
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') return null;
    return url.href;
  } catch { return null; }
}
/** @param {string} search @param {(string | null | undefined)[]} trustedNodes */
export function trustedCloneTarget(search, trustedNodes) {
  const params = new URLSearchParams(search);
  const cloneId = params.get('cloneId');
  const userNode = normalizeNode(params.get('userNode'));
  if (!cloneId || !/^\d{1,9}$/.test(cloneId) || !userNode || !trustedNodes.some(node => normalizeNode(node) === userNode)) return null;
  return { cloneId, userNode, path: '/clone-access?' + new URLSearchParams({ cloneId, userNode }) };
}
/** @param {Pick<Storage, "setItem" | "removeItem">} storage @param {{id: string, name: string, software: string, version: string}} server */
export function selectClone(storage, server) {
  storage.setItem('serverID', server.id);
  storage.setItem('serverName', server.name);
  storage.setItem('serverSoftware', server.software);
  storage.setItem('serverVersion', server.version);
  storage.setItem('serverStaffClone', 'true');
  storage.setItem('serverCardRedrict', 'true');
  storage.removeItem('serverSubdomain');
  storage.removeItem('fileAccessKey');
  storage.removeItem('pendingCloneAccess');
  return '/server/' + (10000 + Number(server.id));
}
