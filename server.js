import { pathToFileURL } from "node:url";
import { loadConfig } from "./src/config.js";
import { loadVoices } from "./src/voices.js";
import { createRuntime } from "./src/runtime.js";
import { createApp } from "./src/app.js";
import { createPiper } from "./src/piper.js";
import { createFfmpeg } from "./src/transcode.js";

/**
 * Boot the HTTP service. Exported so tests and other entry points can start it
 * with a custom environment/logger.
 *
 * @param {{ env?: Record<string, string | undefined>, logger?: Console }} [options]
 */
export function startServer({ env = process.env, logger = console } = {}) {
  const config = loadConfig(env);
  const registry = loadVoices({ modelDir: config.modelDir, logger });

  const defaultResult = registry.resolve({ lang: config.defaultVoice, langExplicit: true });
  if (defaultResult.error) {
    throw new Error(
      `default voice ${JSON.stringify(config.defaultVoice)} is unavailable: ${defaultResult.error.message}`,
    );
  }

  const runtime = createRuntime({ config, registry, logger, spawnPiper: createPiper });
  const app = createApp({
    config,
    registry,
    limiter: runtime.limiter,
    takePiper: runtime.takePiper,
    getRuntimeStats: runtime.stats,
    createFfmpeg: ({ sampleRate, format }) =>
      createFfmpeg({ bin: config.ffmpegBin, sampleRate, format }),
    logger,
  });

  const server = app.listen(config.port, config.host, () => {
    logger.info?.(`piper-tts-cc listening on ${config.host}:${config.port}`);
    logger.info?.(`voices available: ${registry.availableSummary() || "(none)"}`);
    logger.info?.(
      `default voice: ${defaultResult.voice.id}; concurrency=${config.maxConcurrency} ` +
        `queue=${config.maxQueue} prewarm=${config.prewarm} maxText=${config.maxText}`,
    );
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info?.(`received ${signal}; shutting down`);
    runtime.shutdown();
    app.locals.rateLimiter?.dispose?.();
    server.close((error) => {
      if (error) logger.error?.(`server close failed: ${error.message}`);
      process.exit(error ? 1 : 0);
    });
    // Keep-alive connections would otherwise delay close() indefinitely.
    server.closeIdleConnections?.();
    // Last-resort bound; exit even if a child refuses to die.
    const timer = setTimeout(() => process.exit(1), 10_000);
    timer.unref?.();
  };

  server.on("error", (error) => {
    logger.error?.(`server error: ${error.message}`);
    runtime.shutdown();
    if (server.listening) {
      server.close(() => process.exit(1));
    } else {
      process.exit(1);
    }
  });

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));

  return { server, runtime, config, registry };
}

const isEntryPoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  try {
    startServer();
  } catch (error) {
    console.error(`fatal: ${error.message}`);
    process.exit(1);
  }
}
