import { ClientClosedError, QueueFullError, QueueTimeoutError } from "./errors.js";

/**
 * A FIFO concurrency limiter with a bounded wait queue and a wait timeout.
 *
 * `acquire()` transfers an existing active slot to the next waiter, so the
 * active count never exceeds `concurrency`. Call `release()` exactly once for
 * every successful `acquire()`.
 */
export class Limiter {
  /**
   * @param {{ concurrency?: number, maxQueue?: number, queueTimeoutMs?: number }} [options]
   */
  constructor({ concurrency = 1, maxQueue = 32, queueTimeoutMs = 30_000 } = {}) {
    this.concurrency = concurrency;
    this.maxQueue = maxQueue;
    this.queueTimeoutMs = queueTimeoutMs;
    this.active = 0;
    /** @type {Array<{ resolve: () => void, reject: (error: Error) => void, cleanup: () => void }>} */
    this.waiters = [];
  }

  get stats() {
    return {
      active: this.active,
      queued: this.waiters.length,
      concurrency: this.concurrency,
      maxQueue: this.maxQueue,
    };
  }

  /**
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async acquire(signal) {
    if (signal?.aborted) throw signal.reason ?? new ClientClosedError();
    if (this.active < this.concurrency) {
      this.active += 1;
      return;
    }
    if (this.waiters.length >= this.maxQueue) {
      throw new QueueFullError(this.maxQueue);
    }

    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject, cleanup: () => {} };
      const remove = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
      };
      const timer = setTimeout(() => {
        remove();
        waiter.cleanup();
        reject(new QueueTimeoutError(this.queueTimeoutMs));
      }, this.queueTimeoutMs);
      timer.unref?.();
      const onAbort = () => {
        remove();
        waiter.cleanup();
        reject(signal.reason ?? new ClientClosedError());
      };
      waiter.cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
      // The signal may have aborted between the check above and the listener
      // registration; addEventListener does not fire for an already-aborted
      // signal.
      if (signal?.aborted) onAbort();
    });
  }

  release() {
    const next = this.waiters.shift();
    if (next) {
      // Transfer the slot; `active` already counts it.
      next.cleanup();
      next.resolve();
    } else if (this.active > 0) {
      this.active -= 1;
    }
  }

  /**
   * Reject every waiter and reset the active count. Used during shutdown.
   * @param {Error} [reason]
   */
  cancelAll(reason = new ClientClosedError()) {
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) {
      waiter.cleanup();
      waiter.reject(reason);
    }
    this.active = 0;
  }
}
