import { AppError } from "./errors.js";
import { Limiter } from "./limiter.js";
import { createPiper, WarmSpare } from "./piper.js";

/**
 * Owns the queue, the prewarmed default-voice worker, and the set of live
 * workers. `takePiper` is the only function the HTTP layer needs.
 *
 * @param {{
 *   config: any,
 *   registry: any,
 *   logger?: Console,
 *   spawnPiper?: typeof createPiper,
 * }} options
 */
export function createRuntime({ config, registry, logger = console, spawnPiper = createPiper }) {
  const limiter = new Limiter({
    concurrency: config.maxConcurrency,
    maxQueue: config.maxQueue,
    queueTimeoutMs: config.queueTimeoutMs,
  });

  /** @type {Set<import("./process.js").ProcessHandle>} */
  const active = new Set();
  let stopping = false;

  const defaultResult = registry.resolve({ lang: config.defaultVoice, langExplicit: true });
  const defaultVoice = defaultResult.voice ?? null;

  const makeWorker = (voice, params = {}) => {
    const worker = spawnPiper({
      bin: config.piperBin,
      modelPath: voice.modelPath,
      params,
      logger,
    });
    active.add(worker);
    worker.exitPromise.then(() => active.delete(worker));
    return worker;
  };

  const spare =
    config.prewarm && defaultVoice
      ? new WarmSpare({
          create: () => makeWorker(defaultVoice),
          enabled: true,
          logger,
          label: `piper ${defaultVoice.id}`,
        })
      : null;

  const isDefaultParams = (params) =>
    !params ||
    (params.lengthScale === undefined &&
      params.speaker === undefined &&
      params.sentenceSilence === undefined);

  /**
   * @param {any} voice
   * @param {{ lengthScale?: number, speaker?: number, sentenceSilence?: number }} [params]
   * @returns {import("./process.js").ProcessHandle}
   */
  const takePiper = (voice, params) => {
    if (spare && defaultVoice && voice.id === defaultVoice.id && isDefaultParams(params)) {
      return spare.take();
    }
    return makeWorker(voice, params);
  };

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    spare?.stop();
    limiter.cancelAll(new AppError(503, "shutting_down", "server is shutting down"));
    for (const worker of active) worker.kill();
    active.clear();
  };

  const stats = () => ({
    limiter: limiter.stats,
    activeWorkers: active.size,
    spare: Boolean(spare?.spare && !spare.spare.exited),
  });

  return { limiter, takePiper, shutdown, stats, active, spare, defaultVoice };
}
