// Authentication requests use the selected node directly; never make a second
// probe or include request bodies/query strings in an error message.
/** @param {string} base */
export function nodeName(base) {
  try {
    const host = new URL(base).hostname;
    const label = host.split('.')[0];
    if (!label) return 'The selected node';
    return label.split('-').map((part, i) => i === 0 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
  } catch (_) { return 'The selected node'; }
}
export class NodeUnavailableError extends Error {
  /** @param {string} base */
  constructor(base) { super(`${nodeName(base)} cannot be reached and may be down`); this.name = 'NodeUnavailableError'; }
}
/** @param {string} base @param {string} path @param {RequestInit} options @param {number} timeoutMs */
export async function nodeAuthRequest(base, path, options, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(base + path, { ...options, signal: controller.signal });
    if ([502, 503, 504].includes(response.status)) throw new NodeUnavailableError(base);
    let data;
    try { data = await response.json(); } catch (_) { throw new NodeUnavailableError(base); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new NodeUnavailableError(base);
    return data;
  } catch (error) {
    if (error instanceof NodeUnavailableError) throw error;
    throw new NodeUnavailableError(base);
  } finally { clearTimeout(timer); }
}

/** @param {any} data @param {(key: string) => string} translate */
export function resetFailureMessage(data, translate) {
  if (typeof data.reason !== 'string') return null;
  if (data.reason.includes('Wrong last 4')) return translate('alert.wrongLast4digits');
  if (data.reason.includes('Wrong creation date')) {
    const remaining = typeof data.attempts === 'number' && Number.isFinite(data.attempts)
      ? Math.max(0, 5 - data.attempts) + translate('alert.attemptsLeft') : '';
    return translate('alert.wrongCreationDate') + remaining;
  }
  if (data.reason.includes('Too many attempts')) return translate('alert.tooManyAttempts');
  return data.reason;
}
