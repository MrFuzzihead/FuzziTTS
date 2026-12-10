/**
 * A byte-bounded LRU cache for completed audio responses.
 *
 * Entries are keyed by voice/format/text; the value is the complete encoded
 * audio. The cache is deliberately small and simple: TTL + total-byte cap +
 * per-entry cap. It is safe to use from a single Node process only.
 */
export class AudioCache {
  /**
   * @param {{ maxBytes?: number, maxEntryBytes?: number, ttlMs?: number, now?: () => number }} [options]
   */
  constructor({
    maxBytes = 32 * 1024 * 1024,
    maxEntryBytes = 8 * 1024 * 1024,
    ttlMs = 3_600_000,
    now = Date.now,
  } = {}) {
    this.maxBytes = Math.max(0, maxBytes);
    this.maxEntryBytes = Math.max(0, maxEntryBytes);
    this.ttlMs = Math.max(0, ttlMs);
    this.now = now;
    /** @type {Map<string, { buffer: Buffer, expiresAt: number }>} */
    this.entries = new Map();
    this.bytes = 0;
    this.hits = 0;
    this.misses = 0;
  }

  get enabled() {
    return this.maxBytes > 0 && this.maxEntryBytes > 0 && this.ttlMs > 0;
  }

  /** @param {string} key */
  get(key) {
    if (!this.enabled) return null;
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return null;
    }
    if (entry.expiresAt <= this.now()) {
      this.#remove(key, entry);
      this.misses += 1;
      return null;
    }
    // Refresh recency.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry.buffer;
  }

  /**
   * @param {string} key
   * @param {Buffer} buffer
   */
  set(key, buffer) {
    if (!this.enabled || !buffer || buffer.length === 0) return false;
    if (buffer.length > this.maxEntryBytes || buffer.length > this.maxBytes) return false;
    const existing = this.entries.get(key);
    if (existing) this.#remove(key, existing);
    this.entries.set(key, { buffer, expiresAt: this.now() + this.ttlMs });
    this.bytes += buffer.length;
    this.#evict();
    return true;
  }

  clear() {
    this.entries.clear();
    this.bytes = 0;
  }

  get stats() {
    return {
      enabled: this.enabled,
      entries: this.entries.size,
      bytes: this.bytes,
      hits: this.hits,
      misses: this.misses,
      maxBytes: this.maxBytes,
      maxEntryBytes: this.maxEntryBytes,
      ttlMs: this.ttlMs,
    };
  }

  #remove(key, entry) {
    this.entries.delete(key);
    this.bytes -= entry.buffer.length;
  }

  #evict() {
    while (this.bytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.#remove(oldest[0], oldest[1]);
    }
  }
}

/**
 * Coalesces identical in-flight syntheses.
 *
 * The first caller becomes the leader and creates an entry. Followers await the
 * same promise. The leader resolves with the full audio buffer when it fits the
 * cache, or with `null` when the response is not shareable (too large or
 * caching disabled); a follower that receives `null` synthesizes its own copy.
 */
export class SingleFlight {
  constructor() {
    /** @type {Map<string, { promise: Promise<Buffer | null>, resolve: (value: Buffer | null) => void, reject: (error: Error) => void, settled: boolean }>} */
    this.entries = new Map();
  }

  get size() {
    return this.entries.size;
  }

  /** @param {string} key */
  get(key) {
    return this.entries.get(key) ?? null;
  }

  /** @param {string} key */
  begin(key) {
    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    // If every follower times out before the leader finishes, the rejection is
    // still observed by this handler.
    promise.catch(() => {});
    const entry = {
      promise,
      settled: false,
      resolve: (value) => {
        if (entry.settled) return;
        entry.settled = true;
        resolvePromise(value);
      },
      reject: (error) => {
        if (entry.settled) return;
        entry.settled = true;
        rejectPromise(error);
      },
    };
    this.entries.set(key, entry);
    return entry;
  }

  /** @param {string} key */
  end(key, entry) {
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }

  clear() {
    this.entries.clear();
  }
}

/** @param {{ voiceId: string, format: string, text: string, speed?: number | null, sentenceSilence?: number | null, speaker?: number | null }} parts */
export function cacheKey({ voiceId, format, text, speed = null, sentenceSilence = null, speaker = null }) {
  return JSON.stringify([voiceId, format, text, speed, sentenceSilence, speaker]);
}
