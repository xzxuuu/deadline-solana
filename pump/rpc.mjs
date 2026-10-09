// This client deliberately exposes Solana reads only. It cannot broadcast transactions.
// simulateTransaction is excluded too: observation needs no simulation, and its
// availability would be a write-path capability the observer does not use.
const READ_METHODS = new Set(['getGenesisHash','getVersion','getHealth','getSlot','getBlockTime','getBlock','getBlocks','getSignaturesForAddress','getTransaction','getAccountInfo','getMultipleAccounts','getMinimumBalanceForRentExemption','getBalance','getTokenAccountBalance','getTokenSupply']);
export const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export function publicRpcLabel(input) {
  const url = new URL(input); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; url.pathname = '/'; return url.toString();
}
function tooLarge(limit) { const error = new Error(`RPC response exceeds ${limit} bytes.`); error.code = 'RPC_RESPONSE_TOO_LARGE'; return error; }
// Enforce the ceiling while reading, before JSON parsing. A response with no stream
// has no unread bytes to cap, so it is parsed directly.
async function readBoundedJson(response, limit) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > limit) throw tooLarge(limit);
  if (!response.body?.getReader) return response.json();
  const reader = response.body.getReader(); const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) { await reader.cancel().catch(() => {}); throw tooLarge(limit); }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export class ReadOnlyRpc {
  constructor(url, { fetchImpl = fetch, timeoutMs = 15000, maxRetries = 3, minIntervalMs = 1100, maxResponseBytes = MAX_RESPONSE_BYTES, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('RPC URL must use HTTP or HTTPS.');
    if (parsed.protocol !== 'https:' && !['localhost','127.0.0.1','[::1]'].includes(parsed.hostname)) throw new Error('Remote RPC must use HTTPS.');
    this.url = url; this.label = publicRpcLabel(url); this.fetch = fetchImpl; this.timeoutMs = timeoutMs; this.maxRetries = maxRetries; this.minIntervalMs = minIntervalMs; this.maxResponseBytes = maxResponseBytes; this.sleep = sleep; this.lastRequestAt = 0; this.id = 0; this.tail = Promise.resolve(); this.metrics = { requests: 0, retries: 0, errors: 0 };
  }
  call(method, params = []) {
    if (!READ_METHODS.has(method)) return Promise.reject(new Error(`RPC method ${method} is disabled in observation mode.`));
    const run = this.tail.then(() => this.request(method, params)); this.tail = run.catch(() => {}); return run;
  }
  async request(method, params) {
    if (!READ_METHODS.has(method)) throw new Error(`RPC method ${method} is disabled in observation mode.`);
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const delay = Math.max(0, this.lastRequestAt + this.minIntervalMs - Date.now());
      if (delay) await this.sleep(delay);
      this.lastRequestAt = Date.now(); this.metrics.requests++;
      const id = ++this.id;
      try {
        const response = await this.fetch(this.url, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({jsonrpc:'2.0',id,method,params}), signal:AbortSignal.timeout(this.timeoutMs) });
        if (!response.ok) {
          const error = new Error(`RPC ${method}: HTTP ${response.status}.`); error.retryable = response.status === 429 || response.status >= 500;
          if(response.status===429)error.retryDelayMs=Math.max(11000,Number(response.headers?.get?.('retry-after')||0)*1000||0);throw error;
        }
        const body = await readBoundedJson(response, this.maxResponseBytes);
        // A reply to another request, or no JSON-RPC object, cannot be attributed to this call.
        if (!body || typeof body !== 'object' || body.id !== id) { const error = new Error(`RPC ${method} response does not match request ${id}.`); error.code = 'RPC_ID_MISMATCH'; throw error; }
        if (body.error) { const error = new Error(`RPC ${method}: ${body.error.message || 'request failed'} (${body.error.code}).`); error.code = body.error.code; error.retryable = [-32005,-32004,-32007,-32009].includes(body.error.code); throw error; }
        if (!Object.hasOwn(body, 'result')) throw new Error(`RPC ${method} returned no result.`);
        return body.result;
      } catch (error) {
        const retryable = error.retryable || ['TimeoutError','AbortError','TypeError'].includes(error.name);
        if (attempt === this.maxRetries || !retryable) { this.metrics.errors++; throw error; }
        this.metrics.retries++; await this.sleep(error.retryDelayMs?Math.min(30000,error.retryDelayMs*2**attempt):Math.min(8000,500*2**attempt));
      }
    }
  }
  async verifyMainnet() {
    const genesis = await this.call('getGenesisHash');
    if (genesis !== MAINNET_GENESIS) throw new Error('Observation RPC is not Solana mainnet. Local trading uses a separate adapter.');
    return genesis;
  }
}
