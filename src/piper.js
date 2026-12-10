import { spawn } from "node:child_process";
import { ProcessHandle } from "./process.js";

/**
 * Build the Piper CLI arguments for one utterance.
 *
 * `--output-raw` is deliberate: it streams raw s16le PCM as each sentence is
 * synthesized, and Piper exits when stdin reaches EOF. That EOF is the only
 * per-utterance boundary the CLI exposes, which is why each worker handles
 * exactly one request.
 *
 * @param {{ modelPath: string, lengthScale?: number, speaker?: number, sentenceSilence?: number }} options
 */
export function buildPiperArgs({ modelPath, lengthScale, speaker, sentenceSilence }) {
  const args = ["--model", modelPath, "--output-raw"];
  if (lengthScale !== undefined && lengthScale !== null) {
    args.push("--length-scale", String(lengthScale));
  }
  if (speaker !== undefined && speaker !== null) args.push("--speaker", String(speaker));
  if (sentenceSilence !== undefined && sentenceSilence !== null) {
    args.push("--sentence-silence", String(sentenceSilence));
  }
  return args;
}

/** A ProcessHandle with the Piper-specific `synthesize` helper. */
export class PiperWorker extends ProcessHandle {
  /**
   * Queue one utterance and close stdin. Piper reads the line after the model
   * has loaded, so the text can be written immediately after spawn.
   *
   * @param {string} text
   */
  synthesize(text) {
    const stdin = this.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return;
    try {
      stdin.end(`${text}\n`);
    } catch {
      // The exit code and stderr are reported by the request path.
    }
  }
}

/**
 * Spawn one Piper worker for one utterance.
 *
 * @param {{ bin: string, modelPath: string, params?: object, spawnImpl?: typeof spawn }} options
 */
export function createPiper({ bin, modelPath, params = {}, spawnImpl = spawn }) {
  const child = spawnImpl(bin, buildPiperArgs({ modelPath, ...params }), {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return new PiperWorker(child, { name: "piper" });
}

/**
 * A single pre-spawned Piper worker for the default voice.
 *
 * Piper loads the ONNX model before it reads stdin, so a worker that is spawned
 * and left idle becomes warm. Once taken, a replacement is spawned immediately;
 * it loads while the taken worker is streaming the current response.
 */
export class WarmSpare {
  /**
   * @param {{ create: () => ProcessHandle, enabled?: boolean, logger?: Console, label?: string }} options
   */
  constructor({ create, enabled = true, logger = console, label = "piper" }) {
    this.create = create;
    this.enabled = enabled;
    this.logger = logger;
    this.label = label;
    /** @type {ProcessHandle | null} */
    this.spare = null;
    this.stopping = false;
    if (this.enabled) this.replenish();
  }

  replenish() {
    if (!this.enabled || this.stopping || this.spare) return;
    let worker;
    try {
      worker = this.create();
    } catch (error) {
      this.logger.warn?.(`${this.label}: could not spawn prewarmed worker: ${error.message}`);
      return;
    }
    this.spare = worker;
    worker.exitPromise.then((result) => {
      if (this.spare !== worker) return;
      this.spare = null;
      if (!this.stopping && (result.code !== 0 || result.error)) {
        this.logger.warn?.(
          `${this.label}: prewarmed worker exited unexpectedly (${worker.summarise() || result.error?.message || "unknown"})`,
        );
      }
    });
  }

  /** Take the warm worker, if any, and start loading its replacement. */
  take() {
    if (!this.enabled) return this.create();
    const worker = this.spare;
    this.spare = null;
    const usable = worker && !worker.exited ? worker : this.create();
    this.replenish();
    return usable;
  }

  stop() {
    this.stopping = true;
    this.enabled = false;
    const worker = this.spare;
    this.spare = null;
    worker?.kill();
  }
}
