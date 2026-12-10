import { spawn as nodeSpawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { DEFAULT_VOICE_FILES, loadVoices } from "../src/voices.js";
import { createRuntime } from "../src/runtime.js";
import { createApp } from "../src/app.js";
import { PiperWorker, buildPiperArgs } from "../src/piper.js";
import { ProcessHandle } from "../src/process.js";
import { amplitudeFor } from "./fakes/amplitude.js";

const piperScript = fileURLToPath(new URL("./fakes/fake-piper.js", import.meta.url));
const ffmpegScript = fileURLToPath(new URL("./fakes/fake-ffmpeg.js", import.meta.url));

export { amplitudeFor };

export const DEFAULT_TEST_MODELS = Object.freeze({
  "en_US-amy-low.onnx": { audio: { sample_rate: 22050 } },
  "en_US-lessac-medium.onnx": { audio: { sample_rate: 22050 } },
  "en_US-ryan-high.onnx": { audio: { sample_rate: 22050 } },
  "de_DE-thorsten-medium.onnx": { audio: { sample_rate: 22050 } },
  "fr_FR-siwis-medium.onnx": { audio: { sample_rate: 22050 } },
  "es_ES-davefx-medium.onnx": { audio: { sample_rate: 22050 } },
  "en_US-multi-medium.onnx": {
    audio: { sample_rate: 22050 },
    num_speakers: 2,
    speaker_id_map: { alice: 0, bob: 1 },
  },
});

/**
 * Create a temporary model directory. A config value of `null` writes the
 * model file but not its `.onnx.json`, which exercises the unreadable-config
 * path; omit the file entirely to exercise "not installed".
 *
 * @param {Record<string, any | null>} modelFiles
 */
export function makeModelDir(modelFiles = DEFAULT_TEST_MODELS) {
  const dir = mkdtempSync(path.join(tmpdir(), "fuzzitts-test-"));
  for (const [file, config] of Object.entries(modelFiles)) {
    writeFileSync(path.join(dir, file), Buffer.from("fake-onnx"));
    if (config !== null) {
      writeFileSync(path.join(dir, `${file}.json`), JSON.stringify(config));
    }
  }
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function makeLogger() {
  /** @type {Array<{ level: string, message: string }>} */
  const entries = [];
  const level = (name) => (message) => entries.push({ level: name, message: String(message) });
  return {
    entries,
    debug: level("debug"),
    info: level("info"),
    warn: level("warn"),
    error: level("error"),
  };
}

/**
 * Start the Express app against the fake Piper/ffmpeg scripts on an ephemeral
 * port. The fake child processes are plain Node scripts launched with
 * `process.execPath`, so this works on Windows and POSIX without executable
 * bits or `.cmd` wrappers.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   voiceFiles?: Record<string, string>,
 *   modelFiles?: Record<string, any | null>,
 *   configOverrides?: Record<string, any>,
 *   fakeEnv?: Record<string, string | undefined>,
 *   onWorkerTaken?: (worker: ProcessHandle, voice: any) => void,
 *   logger?: ReturnType<typeof makeLogger>,
 * }} [options]
 */
export async function startTestServer({
  env = {},
  voiceFiles = DEFAULT_VOICE_FILES,
  modelFiles = DEFAULT_TEST_MODELS,
  configOverrides = {},
  fakeEnv = {},
  onWorkerTaken,
  logger = makeLogger(),
} = {}) {
  const { dir, cleanup } = makeModelDir(modelFiles);
  const config = {
    ...loadConfig({ ...env }, { cwd: dir }),
    modelDir: dir,
    ...configOverrides,
  };
  const registry = loadVoices({ modelDir: dir, voiceFiles, logger });
  const childEnv = { ...process.env, ...fakeEnv };

  const spawnPiper = ({ modelPath, params = {} }) => {
    const args = buildPiperArgs({ modelPath, ...params });
    const child = nodeSpawn(process.execPath, [piperScript, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
      windowsHide: true,
    });
    return new PiperWorker(child, { name: "fake-piper" });
  };

  const createFfmpeg = ({ sampleRate, format }) => {
    const child = nodeSpawn(
      process.execPath,
      [ffmpegScript, "-f", format, "-ar", String(sampleRate)],
      { stdio: ["pipe", "pipe", "pipe"], env: childEnv, windowsHide: true },
    );
    return new ProcessHandle(child, { name: "fake-ffmpeg" });
  };

  const runtime = createRuntime({ config, registry, logger, spawnPiper });
  const takePiper = (voice, params) => {
    const worker = runtime.takePiper(voice, params);
    onWorkerTaken?.(worker, voice, params);
    return worker;
  };

  const app = createApp({
    config,
    registry,
    limiter: runtime.limiter,
    takePiper,
    getRuntimeStats: runtime.stats,
    createFfmpeg,
    logger,
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();

  let closed = false;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    server,
    app,
    runtime,
    config,
    registry,
    logger,
    modelDir: dir,
    async close() {
      if (closed) return;
      closed = true;
      runtime.shutdown();
      app.locals.rateLimiter?.dispose?.();
      const done = new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await done;
      cleanup();
    },
  };
}

/** @param {{ baseUrl: string }} server */
export function sayUrl(server, params = {}) {
  const url = new URL("/say", server.baseUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  return url;
}

export async function readBody(response) {
  return Buffer.from(await response.arrayBuffer());
}

export async function waitFor(predicate, { timeout = 3000, interval = 10 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return false;
}
