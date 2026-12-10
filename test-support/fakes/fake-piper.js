import process from "node:process";
import { amplitudeFor } from "./amplitude.js";

/**
 * Fake Piper for integration tests.
 *
 * Mirrors the parts of the real CLI the server depends on:
 * - it loads the model before reading stdin (simulated by FAKE_PIPER_LOAD_MS),
 * - it reads newline-delimited text from stdin,
 * - it writes raw s16le PCM to stdout,
 * - it exits when stdin reaches EOF.
 *
 * The sample value is derived from the first character of each line so tests
 * can tell two concurrent responses apart.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const args = process.argv.slice(2);
const modelIndex = args.indexOf("--model");
const model = modelIndex >= 0 ? args[modelIndex + 1] : null;

const loadMs = Number(process.env.FAKE_PIPER_LOAD_MS || 0);
const synthMs = Number(process.env.FAKE_PIPER_SYNTH_MS || 0);
const durationMs = Number(process.env.FAKE_PIPER_DURATION_MS || 50);
const sampleRate = Number(process.env.FAKE_PIPER_SAMPLE_RATE || 22050);
const fail = process.env.FAKE_PIPER_FAIL === "1";
const noOutput = process.env.FAKE_PIPER_NO_OUTPUT === "1";

if (!model) {
  process.stderr.write("fake piper: missing --model\n");
  process.exit(2);
}

// Real Piper loads the ONNX model before it touches stdin. The prewarmed spare
// relies on this behavior.
await sleep(loadMs);

if (fail) {
  process.stderr.write("fake piper: deliberate failure\n");
  process.exit(1);
}

let input = "";
for await (const chunk of process.stdin) input += chunk;

if (noOutput) {
  process.exitCode = 0;
} else {
  const lines = input.split(/\r?\n/).filter((line) => line.length > 0);
  for (const line of lines) {
    await sleep(synthMs);
    const amplitude = amplitudeFor(line);
    const samples = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
    const buffer = Buffer.alloc(samples * 2);
    for (let index = 0; index < samples; index += 1) {
      buffer.writeInt16LE(amplitude, index * 2);
    }
    process.stdout.write(buffer);
  }
  process.exitCode = 0;
}
