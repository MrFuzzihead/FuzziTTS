/**
 * A small wrapper around a child process that:
 *
 * - captures a bounded tail of stderr for diagnostics,
 * - never lets a spawn error become an unhandled `'error'` event,
 * - exposes a single `exitPromise` that resolves after stdio has closed,
 * - swallows EPIPE from `stdin` (the child may die before we finish writing).
 */
export class ProcessHandle {
  /**
   * @param {import("node:child_process").ChildProcess} child
   * @param {{ name?: string, maxStderr?: number }} [options]
   */
  constructor(child, { name = "process", maxStderr = 4000 } = {}) {
    this.child = child;
    this.name = name;
    this.stderr = "";
    this.spawnError = null;
    this.exited = false;
    this.exitCode = null;
    this.signal = null;

    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-maxStderr);
    });

    // These can emit after the peer exits. Without listeners they become
    // unhandled errors and take the whole service down.
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});

    this.exitPromise = new Promise((resolve) => {
      child.on("error", (error) => {
        // A spawn failure (ENOENT, EINVAL) emits 'error' and then 'close'.
        // Record it, but wait for 'close' so stdout is fully drained.
        this.spawnError = error;
      });
      child.on("close", (code, signal) => {
        if (this.exited) return;
        this.exited = true;
        this.exitCode = code;
        this.signal = signal;
        resolve({ code, signal, error: this.spawnError, stderr: this.stderr });
      });
    });
  }

  get stdin() {
    return this.child.stdin;
  }

  get stdout() {
    return this.child.stdout;
  }

  get stderrStream() {
    return this.child.stderr;
  }

  /** @param {NodeJS.Signals} [signal] */
  kill(signal = "SIGKILL") {
    if (this.exited) return;
    try {
      this.child.kill(signal);
    } catch {
      // Already gone; nothing to do.
    }
  }

  /** A short, single-line reason suitable for logs and error responses. */
  summarise() {
    if (this.spawnError) return this.spawnError.message;
    const parts = [];
    if (this.exitCode !== null && this.exitCode !== 0) parts.push(`exit ${this.exitCode}`);
    if (this.signal) parts.push(`signal ${this.signal}`);
    const tail = this.stderr
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-3)
      .join(" | ");
    if (tail) parts.push(tail);
    return parts.join(": ");
  }
}
