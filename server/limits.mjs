// Small in-memory helpers for the read API: a fixed-window rate limiter and a short cache that shares in-flight work.

// A fixed window per client. allow() returns { allowed, retryAfterSeconds }. The map is bounded: expired windows are
// dropped when it grows, and when it is still full the oldest window is evicted, so a flood of addresses cannot grow it.
export class RateLimiter {
  constructor({ limit, windowMs = 60_000, maxClients = 5000, now = Date.now } = {}) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('limit must be a positive whole number.');
    Object.assign(this, { limit, windowMs, maxClients, now, windows: new Map() });
  }
  allow(client) {
    const at = this.now();
    if (this.windows.size >= this.maxClients && !this.windows.has(client)) {
      for (const [key, window] of this.windows) if (at - window.start >= this.windowMs) this.windows.delete(key);
      if (this.windows.size >= this.maxClients) this.windows.delete(this.windows.keys().next().value);
    }
    let window = this.windows.get(client);
    if (!window || at - window.start >= this.windowMs) { window = { start: at, count: 0 }; this.windows.set(client, window); }
    window.count += 1;
    return { allowed: window.count <= this.limit, retryAfterSeconds: Math.max(1, Math.ceil((window.start + this.windowMs - at) / 1000)) };
  }
}

// Caches one value per key for ttlMs. Concurrent callers for the same key share one in-flight call. A failed call is not
// cached. The cache holds at most `max` keys and evicts the oldest first. ttlMs may be a function of the loaded value.
export class TtlCache {
  constructor({ ttlMs, max = 2000, now = Date.now } = {}) {
    Object.assign(this, { ttlMs, max, now, entries: new Map() });
  }
  async get(key, load, ttlMs = this.ttlMs) {
    const at = this.now();
    const hit = this.entries.get(key);
    if (hit && (hit.pending || at < hit.expires)) return hit.pending ?? hit.value;
    if (this.entries.size >= this.max) this.entries.delete(this.entries.keys().next().value);
    const pending = Promise.resolve().then(load).then(
      value => { this.entries.set(key, { value, expires: this.now() + (typeof ttlMs === 'function' ? ttlMs(value) : ttlMs) }); return value; },
      error => { if (this.entries.get(key)?.pending === pending) this.entries.delete(key); throw error; },
    );
    this.entries.set(key, { pending });
    return pending;
  }
}
