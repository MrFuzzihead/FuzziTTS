import { spawn } from "node:child_process";
import { ProcessHandle } from "./process.js";

/**
 * Speaker-ready encodings. All are resampled to 48 kHz mono first.
 * Keep this list in sync with the Lua client's SUPPORTED table.
 */
export const FORMATS = Object.freeze({
  dfpwm: Object.freeze({ args: Object.freeze(["-f", "dfpwm"]) }),
  pcm_u8: Object.freeze({ args: Object.freeze(["-f", "u8", "-acodec", "pcm_u8"]) }),
  pcm_s8: Object.freeze({ args: Object.freeze(["-f", "s8", "-acodec", "pcm_s8"]) }),
});

export const DEFAULT_FORMAT = "dfpwm";

/**
 * @param {{ sampleRate: number, format: string }} options
 */
export function buildFfmpegArgs({ sampleRate, format }) {
  const spec = FORMATS[format];
  if (!spec) throw new Error(`unsupported format: ${format}`);
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-f",
    "s16le",
    "-ar",
    String(sampleRate),
    "-ac",
    "1",
    "-i",
    "pipe:0",
    "-ar",
    "48000",
    "-ac",
    "1",
    ...spec.args,
    "pipe:1",
  ];
}

/**
 * @param {{ bin: string, sampleRate: number, format: string, spawnImpl?: typeof spawn }} options
 */
export function createFfmpeg({ bin, sampleRate, format, spawnImpl = spawn }) {
  const child = spawnImpl(bin, buildFfmpegArgs({ sampleRate, format }), {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return new ProcessHandle(child, { name: "ffmpeg" });
}
