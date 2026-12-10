import process from "node:process";

/**
 * Fake ffmpeg for integration tests: pass stdin bytes through to stdout
 * unchanged. Environment flags exercise the failure paths:
 *
 * - FAKE_FFMPEG_FAIL=1 -> exit 1 with no output
 * - FAKE_FFMPEG_NO_OUTPUT=1 -> consume input and exit 0 with no output
 * - FAKE_FFMPEG_FAIL_AFTER_BYTES=N -> emit N bytes, then exit 1
 * - FAKE_FFMPEG_DELAY_MS=N -> delay each chunk
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fail = process.env.FAKE_FFMPEG_FAIL === "1";
const noOutput = process.env.FAKE_FFMPEG_NO_OUTPUT === "1";
const failAfter = Number(process.env.FAKE_FFMPEG_FAIL_AFTER_BYTES || 0);
const delayMs = Number(process.env.FAKE_FFMPEG_DELAY_MS || 0);

if (fail) {
  process.stderr.write("fake ffmpeg: deliberate failure\n");
  process.exit(1);
}

if (noOutput) {
  for await (const _chunk of process.stdin) {
    // Drain the input so the writer does not see EPIPE.
  }
  process.exitCode = 0;
} else {
  let written = 0;
  for await (const chunk of process.stdin) {
    if (delayMs > 0) await sleep(delayMs);
    if (failAfter > 0 && written + chunk.length > failAfter) {
      const take = failAfter - written;
      if (take > 0) process.stdout.write(chunk.subarray(0, take));
      process.stderr.write("fake ffmpeg: deliberate failure after bytes\n");
      process.exit(1);
    }
    written += chunk.length;
    process.stdout.write(chunk);
  }
  process.exitCode = 0;
}
