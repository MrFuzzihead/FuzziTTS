import { randomUUID, timingSafeEqual } from "node:crypto";
import express from "express";
import { pipeline } from "node:stream/promises";
import { AudioCache, SingleFlight, cacheKey } from "./cache.js";
import {
  AppError,
  ClientClosedError,
  RequestTimeoutError,
  UpstreamError,
} from "./errors.js";
import { Metrics } from "./metrics.js";
import { RateLimiter } from "./rate-limit.js";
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

/** Constant-time-ish token comparison; length mismatch is rejected first. */
function tokenMatches(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Accept a short, safe incoming request id; otherwise generate a UUID. */
function normalizeRequestId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(trimmed)) return null;
  return trimmed;
}

/** @returns {number | undefined} */
function optionalNumber(value, name, min, max) {
  if (value === undefined || value === null || value === "") return undefined;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new AppError(
      400,
      `bad_${name}`,
      `${name} must be a number between ${min} and ${max}`,
    );
  }
  return number;
}

/** Resolve a speaker id or a name from the voice's speaker_id_map. */
function resolveSpeakerId(voice, value) {
  if (value === undefined || value === null || value === "") return undefined;
  let id;
  if (typeof value === "number") {
    id = value;
  } else {
    const text = String(value).trim();
    if (/^\d+$/.test(text)) {
      id = Number(text);
    } else if (voice.speakerIdMap && Object.hasOwn(voice.speakerIdMap, text)) {
      id = Number(voice.speakerIdMap[text]);
    } else {
      const names = Object.keys(voice.speakerIdMap || {});
      const suffix = names.length ? `; available: ${names.join(", ")}` : "";
      throw new AppError(400, "bad_speaker", `unknown speaker ${JSON.stringify(text)}${suffix}`);
    }
  }
  const count = voice.numSpeakers || 1;
  if (!Number.isInteger(id) || id < 0 || id >= count) {
    throw new AppError(
      400,
      "bad_speaker",
      `speaker must be an integer between 0 and ${Math.max(0, count - 1)}`,
    );
  }
  return id;
}

/**
 * Merge query parameters with a JSON or text/plain POST body. Body fields win.
 *
 * @param {import("express").Request} req
 */
function sayParams(req) {
  const query = req.query ?? {};
  let body = {};
  if (req.method === "POST") {
    if (typeof req.body === "string") {
      body = { text: req.body };
    } else if (
      req.body &&
      typeof req.body === "object" &&
      !Array.isArray(req.body) &&
      !Buffer.isBuffer(req.body)
    ) {
      body = req.body;
    } else if (req.body !== undefined && req.body !== null) {
      throw new AppError(
        400,
        "bad_body",
        "request body must be a JSON object or plain text",
      );
    }
  }
  const bodyValue = (key) => (body[key] !== undefined ? body[key] : undefined);
  const queryValue = (key) => (query[key] !== undefined ? query[key] : undefined);
  const pick = (key) => bodyValue(key) ?? queryValue(key);
  const pickAny = (...keys) => {
    for (const key of keys) {
      const value = bodyValue(key);
      if (value !== undefined) return value;
    }
    for (const key of keys) {
      const value = queryValue(key);
      if (value !== undefined) return value;
    }
    return undefined;
  };
  return {
    text: pick("text"),
    lang: pick("lang"),
    voice: pick("voice"),
    format: pick("format"),
    speed: pick("speed"),
    sentenceSilence: pickAny("sentenceSilence", "sentence_silence"),
    speaker: pick("speaker"),
  };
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

/** @param {Promise<unknown>} promise @param {AbortSignal} signal */
function raceAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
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
 * Serve a complete buffer from the cache or a single-flight leader.
 *
 * @param {import("express").Response} res
 * @param {Buffer} buffer
 * @param {{ cacheStatus: string, voice: any, format: string, text: string, ttlMs: number }} options
 */
function serveBuffer(res, buffer, { cacheStatus, voice, format, text, ttlMs }) {
  res.locals.cacheStatus = cacheStatus;
  const maxAge = Math.max(0, Math.floor(ttlMs / 1000));
  res.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-length": String(buffer.length),
    "cache-control": `public, max-age=${maxAge}`,
    "x-cache": cacheStatus,
    "x-voice": voice.id,
    "x-format": format,
    "x-sample-rate": String(voice.sampleRate),
    "x-text-length": String(text.length),
  });
  res.end(buffer);
}

/**
 * @param {{
 *   config: any,
 *   registry: any,
 *   limiter: import("./limiter.js").Limiter,
 *   takePiper: (voice: any) => import("./process.js").ProcessHandle,
 *   createFfmpeg: (options: { sampleRate: number, format: string }) => import("./process.js").ProcessHandle,
 *   getRuntimeStats?: () => { spare?: boolean } | undefined,
 *   cache?: import("./cache.js").AudioCache,
 *   singleFlight?: import("./cache.js").SingleFlight,
 *   rateLimiter?: import("./rate-limit.js").RateLimiter,
 *   metrics?: import("./metrics.js").Metrics,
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
  cache,
  singleFlight,
  rateLimiter,
  metrics,
  logger = console,
  now = Date.now,
}) {
  if (!config) throw new Error("config is required");
  if (!registry) throw new Error("registry is required");
  if (!limiter) throw new Error("limiter is required");
  if (typeof takePiper !== "function") throw new Error("takePiper is required");
  if (typeof createFfmpeg !== "function") throw new Error("createFfmpeg is required");

  const cacheEnabled =
    Boolean(config.cache) &&
    config.cacheMaxBytes > 0 &&
    config.cacheMaxEntryBytes > 0 &&
    config.cacheTtlMs > 0;
  const audioCache =
    cache ??
    new AudioCache({
      maxBytes: cacheEnabled ? config.cacheMaxBytes : 0,
      maxEntryBytes: config.cacheMaxEntryBytes,
      ttlMs: config.cacheTtlMs,
      now,
    });
  const inflight = singleFlight ?? new SingleFlight();
  const rate =
    rateLimiter ??
    new RateLimiter({
      rpm: config.rateLimitRpm,
      burst: config.rateLimitBurst,
      now,
    });
  const appMetrics = metrics ?? new Metrics();
  const startedAt = now();
  const authToken = String(config.authToken || "").trim();

  const app = express();
  app.disable("x-powered-by");
  if (config.trustProxy) app.set("trust proxy", true);

  app.locals.audioCache = audioCache;
  app.locals.inflight = inflight;
  app.locals.metrics = appMetrics;
  app.locals.rateLimiter = rate;

  // Request id + completion logging/metrics. This runs before auth and body
  // parsing so rejected requests still get an id and a log line.
  app.use((req, res, next) => {
    const requestId = normalizeRequestId(req.get("x-request-id")) ?? randomUUID();
    req.id = requestId;
    res.setHeader("x-request-id", requestId);
    const started = now();
    let recorded = false;
    const record = (statusOverride) => {
      if (recorded) return;
      recorded = true;
      const status = statusOverride ?? res.statusCode;
      const durationMs = Math.max(0, now() - started);
      if (req.path === "/say") {
        appMetrics.recordSay({
          status,
          durationMs,
          cacheStatus: res.locals.cacheStatus ?? "none",
        });
        if (config.logRequests) {
          logger.info?.(
            `${req.method} /say ${status} ${durationMs}ms id=${requestId} ip=${req.ip ?? "unknown"}`,
          );
        }
      }
    };
    res.on("finish", () => record());
    res.on("close", () => {
      if (!res.writableEnded) record(499);
    });
    next();
  });

  // Optional bearer/API-key auth. /healthz stays open for Docker.
  app.use((req, res, next) => {
    if (!authToken || req.path === "/healthz") return next();
    const authorization = req.get("authorization") || "";
    const bearer = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim() || "";
    const apiKey = (req.get("x-api-key") || "").trim();
    if (tokenMatches(bearer, authToken) || tokenMatches(apiKey, authToken)) return next();
    appMetrics.recordAuthFailure();
    res
      .status(401)
      .set("www-authenticate", 'Bearer realm="fuzzitts"')
      .set("content-type", "text/plain; charset=utf-8")
      .send("unauthorized");
  });

  // Rate limit /say before parsing a body or touching the synthesis queue.
  app.use((req, res, next) => {
    if (req.path !== "/say") return next();
    const result = rate.take(req.ip ?? "unknown");
    if (result.ok) return next();
    appMetrics.recordRateLimited();
    res
      .set("retry-after", String(result.retryAfter))
      .status(429)
      .set("content-type", "text/plain; charset=utf-8")
      .send("rate limit exceeded");
  });

  // Accept JSON or plain text for POST /say, plus the historical GET query.
  // The body limit leaves room for JSON overhead and multi-byte characters;
  // MAX_TEXT is enforced by the route with a 413.
  const bodyLimit = Math.min(
    8 * 1024 * 1024,
    Math.max(16 * 1024, config.maxText * 8 + 4096),
  );
  app.use(express.json({ limit: bodyLimit, strict: false }));
  app.use(express.text({ limit: bodyLimit, type: "text/plain" }));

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

  app.get("/voices", (_req, res) => {
    res.json({ ok: true, voices: registry.listAvailable() });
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
      cache: audioCache.stats,
      inflight: inflight.size,
      auth: Boolean(authToken),
      rateLimit: rate.stats,
    });
  });

  app.get("/metrics", (_req, res) => {
    const runtimeStats = getRuntimeStats?.();
    const body = appMetrics.render({
      cache: audioCache.stats,
      limiter: limiter.stats,
      runtime: runtimeStats,
      rateLimit: rate.stats,
      inflight: inflight.size,
      voices: registry.available.length,
      uptimeSeconds: Math.max(0, Math.floor((now() - startedAt) / 1000)),
    });
    res
      .set("content-type", "text/plain; version=0.0.4; charset=utf-8")
      .send(body);
  });

  const sayHandler = asyncHandler(async (req, res) => {
    const startedAt = now();
    const params = sayParams(req);

    if (params.text !== undefined && typeof params.text !== "string") {
      throw new AppError(400, "bad_text", "text must be a string");
    }
    if (params.lang !== undefined && typeof params.lang !== "string") {
      throw new AppError(400, "bad_lang", "lang must be a string");
    }
    if (params.voice !== undefined && typeof params.voice !== "string") {
      throw new AppError(400, "bad_voice", "voice must be a string");
    }
    if (params.format !== undefined && typeof params.format !== "string") {
      throw new AppError(400, "bad_format", "format must be a string");
    }
    for (const [name, value] of [
      ["speed", params.speed],
      ["sentence_silence", params.sentenceSilence],
      ["speaker", params.speaker],
    ]) {
      if (
        value !== undefined &&
        value !== null &&
        typeof value !== "string" &&
        typeof value !== "number"
      ) {
        throw new AppError(400, `bad_${name}`, `${name} must be a string or number`);
      }
    }

    const text = params.text ?? "";
    const lang = params.lang?.trim() ? params.lang : "en";
    const langExplicit = typeof params.lang === "string" && params.lang.trim() !== "";
    const voiceParam = params.voice?.trim() ? params.voice : undefined;
    const format = (params.format ?? DEFAULT_FORMAT).toLowerCase();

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
      throw new AppError(
        resolved.error.status,
        resolved.error.code,
        resolved.error.message + suffix,
      );
    }
    const voice = resolved.voice;
    const speed = optionalNumber(params.speed, "speed", 0.5, 2.0);
    const sentenceSilence = optionalNumber(
      params.sentenceSilence,
      "sentence_silence",
      0,
      2.0,
    );
    const speaker = resolveSpeakerId(voice, params.speaker);
    // Piper's --length-scale is the inverse of intuitive speed: 2 means twice
    // as fast, which is --length-scale 0.5.
    const lengthScale = speed !== undefined ? 1 / speed : undefined;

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
    /** @type {ReturnType<SingleFlight["begin"]> | null} */
    let entry = null;
    const key = cacheEnabled
      ? cacheKey({
          voiceId: voice.id,
          format,
          text,
          speed: speed ?? null,
          sentenceSilence: sentenceSilence ?? null,
          speaker: speaker ?? null,
        })
      : null;

    try {
      // Cache hits and single-flight followers do not consume a synthesis slot.
      if (key) {
        const cached = audioCache.get(key);
        if (cached) {
          serveBuffer(res, cached, {
            cacheStatus: "HIT",
            voice,
            format,
            text,
            ttlMs: config.cacheTtlMs,
          });
          return;
        }
        const existing = inflight.get(key);
        if (existing) {
          let shared = null;
          try {
            shared = await raceAbort(existing.promise, controller.signal);
          } catch (error) {
            if (controller.signal.aborted) throw abortReason(controller.signal);
            // The leader's client disconnected; that says nothing about this
            // request. Synthesize our own copy instead of hanging.
            if (!(error instanceof ClientClosedError)) throw error;
          }
          if (shared) {
            serveBuffer(res, shared, {
              cacheStatus: "SHARED",
              voice,
              format,
              text,
              ttlMs: config.cacheTtlMs,
            });
            return;
          }
        }
        entry = inflight.begin(key);
      }

      await limiter.acquire(controller.signal);
      acquired = true;

      try {
        worker = takePiper(voice, {
          lengthScale,
          speaker,
          sentenceSilence,
        });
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
          [worker.summarise(), ff.summarise()].filter(Boolean).join("; ") ||
          "no audio produced";
        throw new UpstreamError("synthesis", reason);
      }

      // Capture the complete response for the cache and single-flight followers,
      // up to the configured per-entry cap. If the clip is larger, stop
      // capturing and let followers synthesize their own copy.
      let captured = key ? [first] : null;
      let capturedBytes = key ? first.length : 0;
      if (captured && capturedBytes > config.cacheMaxEntryBytes) {
        captured = null;
        capturedBytes = 0;
      }
      if (captured) {
        const onData = (chunk) => {
          if (!captured) return;
          capturedBytes += chunk.length;
          if (capturedBytes > config.cacheMaxEntryBytes) {
            captured = null;
            capturedBytes = 0;
            return;
          }
          captured.push(chunk);
        };
        ff.stdout.on("data", onData);
      }

      res.locals.cacheStatus = key ? "MISS" : "BYPASS";
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
        "x-cache": res.locals.cacheStatus,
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

      if (entry) {
        let buffer = null;
        if (captured && capturedBytes > 0) {
          buffer = Buffer.concat(captured, capturedBytes);
          if (!audioCache.set(key, buffer)) buffer = null;
        }
        entry.resolve(buffer);
      }
      res.end();

      logger.debug?.(
        `say ok voice=${voice.id} format=${format} chars=${text.length} ` +
          `speed=${speed ?? 1} cache=${key ? "miss" : "off"} ms=${now() - startedAt}`,
      );
    } catch (error) {
      if (entry && !entry.settled) entry.reject(error);
      throw error;
    } finally {
      if (entry) {
        if (!entry.settled) entry.resolve(null);
        inflight.end(key, entry);
      }
      clearTimeout(timeout);
      res.off("close", onClose);
      controller.signal.removeEventListener("abort", onAbort);
      if (worker && !worker.exited) worker.kill();
      if (ff && !ff.exited) ff.kill();
      await settleChildren([worker?.exitPromise, ff?.exitPromise]);
      if (acquired) limiter.release();
    }
  });

  app.get("/say", sayHandler);
  app.post("/say", sayHandler);

  app.use((_req, res) => {
    res.status(404).json({ ok: false, code: "not_found", message: "not found" });
  });

  // Express identifies error middleware by arity; `_next` must stay.
  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, _next) => {
    let status;
    let code;
    let message;

    if (error instanceof AppError) {
      status = error.status;
      code = error.code;
      message = error.expose !== false ? error.message : "internal server error";
    } else if (error?.type === "entity.too.large") {
      status = 413;
      code = "body_too_large";
      message = "request body too large";
    } else if (error?.type === "entity.parse.failed") {
      status = 400;
      code = "bad_json";
      message = "invalid JSON body";
    } else if (error?.type === "encoding.unsupported") {
      status = 415;
      code = "unsupported_encoding";
      message = "unsupported content encoding";
    } else {
      status = 500;
      code = "internal_error";
      message = "internal server error";
    }

    if (code === "client_closed" || res.destroyed) {
      logger.debug?.(`say canceled (${code}) id=${req.id}`);
      return;
    }
    if (status >= 500) {
      logger.error?.(`say failed (${code}) id=${req.id}: ${error?.stack ?? error}`);
    } else {
      logger.warn?.(`say rejected (${code}) id=${req.id}: ${message}`);
    }
    if (res.writableEnded) {
      logger.warn?.(`response already ended before error (${code}) id=${req.id}`);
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
