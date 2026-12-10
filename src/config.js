import path from "node:path";

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Read an integer environment variable, rejecting non-integers instead of
 * silently producing NaN (the old `Number(process.env.X || fallback)` bug).
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @param {number} fallback
 * @param {{ min?: number, max?: number }} [bounds]
 */
function readInt(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(
      `${name} must be an integer between ${min} and ${max} (got ${JSON.stringify(raw)})`,
    );
  }
  return value;
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @param {boolean} fallback
 */
function readBool(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new ConfigError(`${name} must be a boolean (got ${JSON.stringify(raw)})`);
}

/**
 * Load and validate the service configuration. Throws `ConfigError` with a
 * human-readable message so startup can fail fast instead of 500ing later.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{ cwd?: string }} [options]
 */
export function loadConfig(env = process.env, { cwd = process.cwd() } = {}) {
  const modelDir = path.resolve(cwd, env.PIPER_MODEL_DIR || "./models");
  return {
    // Keep the historical all-interfaces default so existing deployments do not
    // silently stop accepting LAN connections. HOST lets operators lock it down.
    host: env.HOST || "0.0.0.0",
    port: readInt(env, "PORT", 8080, { min: 1, max: 65535 }),
    piperBin: env.PIPER_BIN || "piper",
    ffmpegBin: env.FFMPEG_BIN || "ffmpeg",
    modelDir,
    maxText: readInt(env, "MAX_TEXT", 1000, { min: 1, max: 1_000_000 }),
    maxConcurrency: readInt(env, "MAX_CONCURRENCY", 1, { min: 1, max: 64 }),
    maxQueue: readInt(env, "MAX_QUEUE", 32, { min: 0, max: 100_000 }),
    queueTimeoutMs: readInt(env, "QUEUE_TIMEOUT_MS", 30_000, { min: 1, max: 3_600_000 }),
    synthTimeoutMs: readInt(env, "SYNTH_TIMEOUT_MS", 120_000, { min: 1, max: 3_600_000 }),
    prewarm: readBool(env, "PREWARM", true),
    defaultVoice: env.DEFAULT_VOICE || "en",
    cache: readBool(env, "CACHE", true),
    cacheMaxBytes: readInt(env, "CACHE_MAX_BYTES", 32 * 1024 * 1024, {
      min: 0,
      max: 1024 * 1024 * 1024,
    }),
    cacheMaxEntryBytes: readInt(env, "CACHE_MAX_ENTRY_BYTES", 8 * 1024 * 1024, {
      min: 0,
      max: 1024 * 1024 * 1024,
    }),
    cacheTtlMs: readInt(env, "CACHE_TTL_MS", 3_600_000, { min: 0, max: 86_400_000 }),
    authToken: (env.AUTH_TOKEN || "").trim(),
    trustProxy: readBool(env, "TRUST_PROXY", false),
    rateLimitRpm: readInt(env, "RATE_LIMIT_RPM", 0, { min: 0, max: 100_000 }),
    rateLimitBurst: readInt(env, "RATE_LIMIT_BURST", 10, { min: 1, max: 100_000 }),
    logRequests: readBool(env, "LOG_REQUESTS", true),
  };
}
