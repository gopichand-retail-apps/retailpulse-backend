const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '[::1]']);
const HOST_HEADER_PATTERN = /^(\[[\da-f:]+\]|[a-z\d.-]+)(?::\d{1,5})?$/i;
const CONFIGURED_HOST_PATTERN = /^(\[[\da-f:]+\]|[a-z\d](?:[a-z\d.-]*[a-z\d])?)$/i;

/**
 * Parses RETAILPULSE_ALLOWED_HOSTS, a comma list of extra host names (no ports, no wildcards).
 * An empty value adds nothing; an invalid entry fails startup so a typo never widens access silently.
 */
export function parseAllowedHosts(value) {
  if (value === undefined || value.trim() === '') return [];
  return value.split(',').map((entry) => {
    const host = entry.trim().toLowerCase();
    if (!CONFIGURED_HOST_PATTERN.test(host)) {
      throw new Error('RETAILPULSE_ALLOWED_HOSTS must be a comma list of host names without ports or wildcards.');
    }
    return host;
  });
}

/**
 * DNS-rebinding guard for an API with no sign-in on the loopback interface: a browser that resolves a hostile
 * name to 127.0.0.1 still sends that name in the Host header.
 */
export function createHostGuard(extraHosts = []) {
  const allowed = new Set([...LOOPBACK_HOSTS, ...extraHosts]);
  return (hostHeader) => {
    const match = typeof hostHeader === 'string' ? HOST_HEADER_PATTERN.exec(hostHeader) : null;
    return match !== null && allowed.has(match[1].toLowerCase());
  };
}
