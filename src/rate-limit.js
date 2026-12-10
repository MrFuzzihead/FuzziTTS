/**
 * Per-IP token bucket rate limiter.
 *
 * `rpm` is the sustained refill rate (requests per minute); `burst` is the
 * bucket capacity. `rpm = 0` disables limiting entirely. Buckets are cleaned
 * up after 10 minutes of inactivity (the interval is unref'd so it never keeps
 * the process alive).
 */
export class RateLimiter {
  /**
   * @param {{
   *   rpm?: number,
   *   burst?: number,
   *   now?: () => number,
   *   cleanupIntervalMs?: number,
   *   ttlMs?: number,
   * }} [options]
   */
  constructor({
    rpm = 0,
    burst = 10,
    now = Date.now,
    cleanupIntervalMs = 60_000,
    ttlMs = 10 * 60_000,
  } = {}) {
    this.rpm = Math.max(0, rpm);
    this.burst = Math.max(1, burst);
    this.now = now;
    this.cleanupIntervalMs = cleanupIntervalMs;
    this.ttlMs = ttlMs;
    this.refillPerSec = this.rpm > 0 ? this.rpm / 60 : 0;
    this.enabled = this.rpm > 0;
    /** @type {Map<string, { tokens: number, last: number, lastSeen: number }>} */
    this.buckets = new Map();
    this.allowed = 0;
    this.limited = 0;
    this.timer = null;
    if (this.enabled) {
      this.timer = setInterval(() => this.cleanup(), cleanupIntervalMs);
      this.timer.unref?.();
    }
  }

  /**
   * @param {string} ip
   * @param {number} [now]
   * @returns {{ ok: true } | { ok: false, retryAfter: number }}
   */
  take(ip, now = this.now()) {
    if (!this.enabled) return { ok: true };

    let bucket = this.buckets.get(ip);
    if (!bucket) {
      bucket = { tokens: this.burst, last: now, lastSeen: now };
      this.buckets.set(ip, bucket);
    } else {
      const elapsedSeconds = Math.max(0, (now - bucket.last) / 1000);
      bucket.tokens = Math.min(this.burst, bucket.tokens + elapsedSeconds * this.refillPerSec);
      bucket.last = now;
      bucket.lastSeen = now;
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.allowed += 1;
      return { ok: true };
    }

    this.limited += 1;
    return {
      ok: false,
      retryAfter: Math.max(1, Math.ceil((1 - bucket.tokens) / this.refillPerSec)),
    };
  }

  /** @param {number} [now] */
  cleanup(now = this.now()) {
    for (const [ip, bucket] of this.buckets) {
      if (now - bucket.lastSeen > this.ttlMs) this.buckets.delete(ip);
    }
  }

  dispose() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  get stats() {
    return {
      enabled: this.enabled,
      rpm: this.rpm,
      burst: this.burst,
      buckets: this.buckets.size,
      allowed: this.allowed,
      limited: this.limited,
    };
  }
}
