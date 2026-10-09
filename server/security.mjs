// Serving rules for the HTTP app: bind rules, the Host allowlist, proxy trust, and the response headers.
import net from 'node:net';

export const LOOPBACK_BINDS = ['127.0.0.1', 'localhost', '::1'];
const LOOPBACK_HOST_NAMES = ['127.0.0.1', 'localhost', '[::1]'];
const LOOPBACK_PEERS = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

// Host header without its port. IPv6 literals keep their brackets. The result is lower case.
export function hostName(value) {
  if (!value) return '';
  const text = String(value).toLowerCase();
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    return end === -1 ? text : text.slice(0, end + 1);
  }
  return text.split(':')[0];
}

function parsePublicHosts(value) {
  if (value === undefined || value === '') return [];
  const entries = String(value).split(',').map(entry => entry.trim().toLowerCase()).filter(Boolean);
  for (const entry of entries) {
    // A bare host name or IPv4, optionally with a port. No scheme, path, wildcard, userinfo, or space.
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/.test(entry) && !/^\[[0-9a-f:]+\](?::\d{1,5})?$/.test(entry)) {
      throw new Error('DEADLINE_PUBLIC_HOSTS must be a comma list of host names such as "deadline.example.com", with an optional port. Schemes, paths, and wildcards are not allowed.');
    }
  }
  return entries;
}

// Validates the serving environment. Returns { host, port, remote, publicHosts, trustProxy }.
//
//   HOST                        defaults to 127.0.0.1. A non-loopback HOST is allowed only in public mode with
//                               DEADLINE_ALLOW_REMOTE_BIND=1, and then DEADLINE_PUBLIC_HOSTS is required.
//   DEADLINE_PUBLIC_HOSTS       public mode only. The Host headers the app answers, besides localhost.
//   TRUST_PROXY=1               use X-Forwarded-For and X-Forwarded-Proto, only when the TCP peer is loopback.
export function servingConfig(env, mode) {
  const lab = mode === 'lab';
  const host = env.HOST || '127.0.0.1';
  const port = Number(env.PORT === undefined || env.PORT === '' ? 4317 : env.PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be a whole number from 0 to 65535.');
  const remote = !LOOPBACK_BINDS.includes(host);
  const publicHosts = parsePublicHosts(env.DEADLINE_PUBLIC_HOSTS);
  const trustProxy = env.TRUST_PROXY === '1';
  if (env.TRUST_PROXY !== undefined && env.TRUST_PROXY !== '' && !['0', '1'].includes(env.TRUST_PROXY)) throw new Error('TRUST_PROXY must be 0 or 1.');
  if (lab && publicHosts.length) throw new Error('DEADLINE_PUBLIC_HOSTS applies to public mode only. The lab answers localhost requests only.');
  if (lab && trustProxy) throw new Error('TRUST_PROXY applies to public mode only. The lab is never put behind a proxy.');
  if (remote) {
    if (lab) throw new Error('This local wallet lab binds only to localhost.');
    if (env.DEADLINE_ALLOW_REMOTE_BIND !== '1') throw new Error('HOST is not a loopback address. A public build binds beyond localhost only with DEADLINE_ALLOW_REMOTE_BIND=1.');
    if (!publicHosts.length) throw new Error('DEADLINE_PUBLIC_HOSTS is required when HOST is not a loopback address. List the Host headers the app should answer.');
  }
  return Object.freeze({ host, port, remote, publicHosts: Object.freeze(publicHosts), trustProxy });
}

// Loopback names are always allowed. Listed hosts are allowed in public mode. An entry without a port matches that name on
// any port. An entry with a port matches that Host header exactly. A missing Host header is allowed on a loopback bind only.
export function hostAllowed(headerValue, settings) {
  const header = headerValue ? String(headerValue).toLowerCase() : '';
  if (!header) return !settings.remote;
  const name = hostName(header);
  if (LOOPBACK_HOST_NAMES.includes(name)) return true;
  return settings.publicHosts.some(entry => (/:\d+$/.test(entry) && !entry.endsWith(']') ? entry === header : hostName(entry) === name));
}

const stripMapped = address => (address && address.startsWith('::ffff:') && net.isIPv4(address.slice(7)) ? address.slice(7) : address);
export function peerIsLoopback(remoteAddress) {
  return LOOPBACK_PEERS.includes(remoteAddress ?? '');
}

// An IPv6 client is counted by its /64 prefix, because one subscriber usually holds a whole /64.
function ipv6Prefix(address) {
  const [left, right] = address.split('%')[0].split('::');
  const head = left ? left.split(':') : [];
  const groups = right === undefined ? head : [...head, ...new Array(Math.max(0, 8 - head.length - (right ? right.split(':').length : 0))).fill('0'), ...(right ? right.split(':') : [])];
  if (groups.length !== 8) return address;
  return `${groups.slice(0, 4).map(group => group.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

// The address rate limits count. With TRUST_PROXY=1 and a loopback TCP peer, it is the right-most X-Forwarded-For entry,
// which the trusted proxy added itself; entries to its left can be forged by the client. Otherwise it is the TCP peer.
// IPv6 clients are counted by their /64 prefix.
export function clientAddress(remoteAddress, headers, settings) {
  let address = stripMapped(remoteAddress ?? 'unknown');
  if (settings.trustProxy && peerIsLoopback(remoteAddress)) {
    const forwarded = String(headers['x-forwarded-for'] ?? '').split(',').map(entry => entry.trim()).filter(Boolean);
    const last = stripMapped(forwarded[forwarded.length - 1] ?? '');
    if (net.isIP(last)) address = last;
  }
  if (net.isIPv6(address)) address = ipv6Prefix(address);
  return address;
}

// True when the request reached the proxy over https. The header counts only from a trusted proxy.
export function requestIsHttps(remoteAddress, headers, settings) {
  return settings.trustProxy && peerIsLoopback(remoteAddress) && String(headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase() === 'https';
}

export const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
export const PERMISSIONS_POLICY = 'accelerometer=(), autoplay=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), microphone=(), midi=(), payment=(), usb=()';

// Headers on every response. HSTS goes only on a response to a request that arrived over https.
export function securityHeaders({ https = false } = {}) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': PERMISSIONS_POLICY,
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  if (https) headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  return headers;
}

export const CACHE_CONTROL = Object.freeze({
  api: 'no-store',
  page: 'no-cache',
  // The vendored URLs are not versioned, so an upgraded library at the same URL must reach browsers within a day.
  vendor: 'public, max-age=86400',
});
