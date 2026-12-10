/**
 * Error types shared by the HTTP layer and the worker/queue layer.
 *
 * `status` is the HTTP status to use when the error reaches the client.
 * `code` is a stable machine-readable identifier the Lua client can log.
 */
export class AppError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {{ expose?: boolean, cause?: unknown }} [options]
   */
  constructor(status, code, message, { expose = true, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.expose = expose;
  }
}

export class QueueFullError extends AppError {
  /** @param {number} maxQueue */
  constructor(maxQueue) {
    super(503, "queue_full", `server busy: queue is full (max ${maxQueue})`);
  }
}

export class QueueTimeoutError extends AppError {
  /** @param {number} ms */
  constructor(ms) {
    super(503, "queue_timeout", `server busy: no worker available within ${ms}ms`);
  }
}

export class RequestTimeoutError extends AppError {
  /** @param {number} ms */
  constructor(ms) {
    super(504, "request_timeout", `synthesis timed out after ${ms}ms`);
  }
}

export class ClientClosedError extends AppError {
  constructor() {
    super(499, "client_closed", "client closed the connection");
  }
}

export class UpstreamError extends AppError {
  /**
   * @param {string} service
   * @param {string} [detail]
   */
  constructor(service, detail) {
    super(502, "upstream_failed", `${service} failed${detail ? `: ${detail}` : ""}`);
  }
}
