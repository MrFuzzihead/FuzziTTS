import express from "express";
import { pipeline } from "node:stream/promises";
import {
  AppError,
  ClientClosedError,
  RequestTimeoutError,
  UpstreamError,
} from "./errors.js";
import { DEFAULT_FORMAT, FORMATS } from "./transcode.js";

/** Wrap an async route so Express 4 forwards rejections to the error handler. */
function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/** @param {AbortSignal} signal */
function abortReason(signal) {
  return signal.reason instanceof Error ? signal.reason : new ClientClosedError();
}

/**
 * Read the first chunk from a paused-mode stream without losing data.
 *
 * We wait for the first byte before sending `200` so a Piper/ffmpeg failure
 * with no output becomes a real `502` instead of an empty "success".
 *
 * @param {import("node:stream").Readable} stream
 * @param {AbortSignal} signal
 * @returns {Promise<Buffer | null>}
 */
function readFirstChunk(stream, signal) {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  if (stream.errored) return Promise.reject(stream.errored);
  if (stream.readableEnded || stream.destroyed) return Promise.resolve(null);

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("close", onEnd);
      stream.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onData = (chunk) => {
      stream.pause();
      finish(resolve, chunk);
    };
    const onEnd = () => finish(resolve, null);
    const onError = (error) => finish(reject, error);
    const onAbort = () => finish(reject, abortReason(signal));

    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("close", onEnd);
    stream.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

/**
 * Wait for children to settle, but do not let a wedged process hold a queue
 * slot forever after SIGKILL.
 *
 * @param {Array<Promise<unknown> | undefined>} promises
 * @param {number} [ms]
 */
async function settleChildren(promises, ms = 2000) {
  const pending = promises.filter(Boolean);
  if (pending.length === 0) return;
  let timer;
  try {
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {{
 *   config: any,
 *   registry: any,
 *   limiter: import("./limiter.js").Limiter,
 *   takePiper: (voice: any) => import("./process.js").ProcessHandle,
 *   createFfmpeg: (options: { sampleRate: number, format: string }) => import("./process.js").ProcessHandle,
 *   getRuntimeStats?: () => { spare?: boolean } | undefined,
 *   logger?: Console,
 *   now?: () => number,
 * }} options
 */
export function createApp({
  config,
  registry,
  limiter,
  takePiper,
  createFfmpeg,
  getRuntimeStats,
  logger = console,
  now = Date.now,
}) {
  if (!config) throw new Error("config is required");
  if (!registry) throw new Error("registry is required");
  if (!limiter) throw new Error("limiter is required");
  if (typeof takePiper !== "function") throw new Error("takePiper is required");
  if (typeof createFfmpeg !== "function") throw new Error("createFfmpeg is required");

  const app = express();
  app.disable("x-powered-by");

  const readiness = () => {
    const result = registry.resolve({ lang: config.defaultVoice, langExplicit: true });
    if (result.error) return { ok: false, reason: result.error.message };
    return { ok: true, voice: result.voice.id };
  };

  app.get("/healthz", (_req, res) => {
    const state = readiness();
    if (!state.ok) {
      return res.status(503).json({ ok: false, ready: false, reason: state.reason });
    }
    const stats = getRuntimeStats?.();
    // A prewarmed worker that failed to spawn (missing/misconfigured binary) is
    // not ready even though the model files exist.
    if (config.prewarm && stats && !stats.spare) {
      return res.status(503).json({
        ok: false,
        ready: false,
        reason: "prewarmed worker is not available",
        defaultVoice: state.voice,
        spare: false,
      });
    }
    return res.json({
      ok: true,
      ready: true,
      defaultVoice: state.voice,
      voices: registry.available.length,
      concurrency: config.maxConcurrency,
      prewarm: config.prewarm,
      spare: stats?.spare ?? null,
    });
  });

  app.get("/info", (_req, res) => {
    res.json({
      ok: true,
      formats: Object.keys(FORMATS),
      defaultFormat: DEFAULT_FORMAT,
      maxText: config.maxText,
      maxConcurrency: config.maxConcurrency,
      prewarm: config.prewarm,
      defaultVoice: config.defaultVoice,
      voices: registry.listAvailable(),
    });
  });

  app.get("/say", asyncHandler(async (req, res) => {
    const startedAt = now();
    const query = req.query;

    if (query.text !== undefined && typeof query.text !== "string") {
      throw new AppError(400, "bad_text", "text must be a string");
    }
    if (query.lang !== undefined && typeof query.lang !== "string") {
      throw new AppError(400, "bad_lang", "lang must be a string");
    }
    if (query.voice !== undefined && typeof query.voice !== "string") {
      throw new AppError(400, "bad_voice", "voice must be a string");
    }
    if (query.format !== undefined && typeof query.format !== "string") {
      throw new AppError(400, "bad_format", "format must be a string");
    }

    const text = query.text ?? "";
    const lang = query.lang?.trim() ? query.lang : "en";
    const langExplicit = typeof query.lang === "string" && query.lang.trim() !== "";
    const voiceParam = query.voice?.trim() ? query.voice : undefined;
    const format = (query.format ?? DEFAULT_FORMAT).toLowerCase();

    if (!text.trim()) throw new AppError(400, "missing_text", "missing text");
    if (text.length > config.maxText) {
      throw new AppError(
        413,
        "text_too_long",
        `text is ${text.length} characters; maximum is ${config.maxText}`,
      );
    }
    if (!FORMATS[format]) {
      throw new AppError(
        400,
        "bad_format",
        `unsupported format ${JSON.stringify(format)}; expected one of ${Object.keys(FORMATS).join(", ")}`,
      );
    }

    const resolved = registry.resolve({ lang, voice: voiceParam, langExplicit });
    if (resolved.error) {
      const available = registry.availableSummary();
      const suffix = available ? `; available: ${available}` : "";
      throw new AppError(resolved.error.status, resolved.error.code, resolved.error.message + suffix);
    }
    const voice = resolved.voice;

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new RequestTimeoutError(config.synthTimeoutMs)),
      config.synthTimeoutMs,
    );
    timeout.unref?.();
    const onClose = () => {
      if (!res.writableEnded) controller.abort(new ClientClosedError());
    };
    res.on("close", onClose);

    /** @type {import("./process.js").ProcessHandle | null} */
    let worker = null;
    /** @type {import("./process.js").ProcessHandle | null} */
    let ff = null;
    let acquired = false;
    let onAbort = () => {};

    try {
      await limiter.acquire(controller.signal);
      acquired = true;

      try {
        worker = takePiper(voice);
      } catch (error) {
        throw new UpstreamError("piper", error.message);
      }
      try {
        ff = createFfmpeg({ sampleRate: voice.sampleRate, format });
      } catch (error) {
        throw new UpstreamError("ffmpeg", error.message);
      }

      if (!worker.stdout || !worker.stdin) {
        throw new UpstreamError("piper", "stdio unavailable");
      }
      if (!ff.stdout || !ff.stdin) {
        throw new UpstreamError("ffmpeg", "stdio unavailable");
      }

      onAbort = () => {
        worker?.kill();
        ff?.kill();
      };
      controller.signal.addEventListener("abort", onAbort, { once: true });
      if (controller.signal.aborted) onAbort();

      const inputDone = pipeline(worker.stdout, ff.stdin, { signal: controller.signal });
      // Observed below; avoid an unhandled rejection while we wait for output.
      inputDone.catch(() => {});

      worker.synthesize(text);

      let first;
      try {
        first = await readFirstChunk(ff.stdout, controller.signal);
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new UpstreamError("ffmpeg", error.message);
      }
      if (!first || first.length === 0) {
        await Promise.allSettled([inputDone, worker.exitPromise, ff.exitPromise]);
        const reason =
          [worker.summarise(), ff.summarise()].filter(Boolean).join("; ") || "no audio produced";
        throw new UpstreamError("synthesis", reason);
      }

      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
        "x-voice": voice.id,
        "x-format": format,
        "x-sample-rate": String(voice.sampleRate),
        "x-text-length": String(text.length),
      });
      res.write(first);

      // Do not end the response in the pipeline: a non-zero exit code after
      // the last byte must still be able to abort the response instead of
      // looking like a clean, complete short clip.
      const outputDone = pipeline(ff.stdout, res, {
        signal: controller.signal,
        end: false,
      });
      try {
        await Promise.all([inputDone, outputDone]);
      } catch (error) {
        if (controller.signal.aborted) throw abortReason(controller.signal);
        const detail = [worker.summarise(), ff.summarise(), error.message]
          .filter(Boolean)
          .join("; ");
        throw new UpstreamError("pipeline", detail);
      }

      const [piperResult, ffmpegResult] = await Promise.all([
        worker.exitPromise,
        ff.exitPromise,
      ]);
      const failed =
        piperResult.error ||
        piperResult.code !== 0 ||
        ffmpegResult.error ||
        ffmpegResult.code !== 0;
      if (failed) {
        const reason =
          [worker.summarise(), ff.summarise()].filter(Boolean).join("; ") ||
          "process exited unexpectedly";
        throw new UpstreamError("synthesis", reason);
      }

      res.end();

      logger.debug?.(
        `say ok voice=${voice.id} format=${format} chars=${text.length} ms=${now() - startedAt}`,
      );
    } finally {
      clearTimeout(timeout);
      res.off("close", onClose);
      controller.signal.removeEventListener("abort", onAbort);
      if (worker && !worker.exited) worker.kill();
      if (ff && !ff.exited) ff.kill();
      await settleChildren([worker?.exitPromise, ff?.exitPromise]);
      if (acquired) limiter.release();
    }
  }));

  app.use((_req, res) => {
    res.status(404).json({ ok: false, code: "not_found", message: "not found" });
  });

  // Express identifies error middleware by arity; `_next` must stay.
  // eslint-disable-next-line no-unused-vars
  app.use((error, _req, res, _next) => {
    const appError = error instanceof AppError ? error : null;
    const status = appError?.status ?? 500;
    const code = appError?.code ?? "internal_error";
    const message =
      appError && appError.expose !== false ? appError.message : "internal server error";

    if (code === "client_closed" || res.destroyed) {
      logger.debug?.(`say canceled (${code})`);
      return;
    }
    if (status >= 500) {
      logger.error?.(`say failed (${code}): ${error?.stack ?? error}`);
    } else {
      logger.warn?.(`say rejected (${code}): ${message}`);
    }
    if (res.writableEnded) {
      logger.warn?.(`response already ended before error (${code})`);
      return;
    }
    if (res.headersSent) {
      // Partial audio was already sent. Abort the response so the client sees
      // a failure instead of a clean EOF that looks like a short clip.
      res.destroy(error);
      return;
    }
    res.status(status).set("content-type", "text/plain; charset=utf-8").send(message);
  });

  return app;
}
