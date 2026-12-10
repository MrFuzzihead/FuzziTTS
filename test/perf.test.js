import test from "node:test";
import assert from "node:assert/strict";
import {
  amplitudeFor,
  readBody,
  sayUrl,
  startTestServer,
  waitFor,
} from "../test-support/helpers.js";

test("30 sequential requests complete without leaks", { timeout: 60_000 }, async (t) => {
  const server = await startTestServer({
    env: { MAX_CONCURRENCY: "1", PREWARM: "1" },
    fakeEnv: { FAKE_PIPER_DURATION_MS: "5" },
  });
  t.after(() => server.close());

  const started = performance.now();
  for (let index = 0; index < 30; index += 1) {
    const text = String.fromCharCode(65 + (index % 26));
    const response = await fetch(sayUrl(server, { text }));
    assert.equal(response.status, 200, `iteration=${index}`);
    const body = await readBody(response);
    assert.equal(body.readInt16LE(0), amplitudeFor(text), `iteration=${index}`);
  }
  const elapsed = performance.now() - started;

  assert.ok(elapsed < 30_000, `30 requests took ${elapsed.toFixed(0)}ms`);
  assert.ok(await waitFor(() => server.runtime.limiter.stats.active === 0));
  assert.ok(
    await waitFor(() => server.runtime.active.size <= 1, { timeout: 5000 }),
    `expected at most the spare worker to remain, saw ${server.runtime.active.size}`,
  );
});

test("concurrency cap holds under load", { timeout: 60_000 }, async (t) => {
  let active = 0;
  let maxActive = 0;
  const server = await startTestServer({
    env: { MAX_CONCURRENCY: "4", MAX_QUEUE: "50", PREWARM: "1" },
    fakeEnv: { FAKE_PIPER_SYNTH_MS: "25", FAKE_PIPER_DURATION_MS: "5" },
    onWorkerTaken: (worker) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      worker.exitPromise.then(() => {
        active -= 1;
      });
    },
  });
  t.after(() => server.close());

  const texts = Array.from({ length: 16 }, (_, index) => String.fromCharCode(65 + index));
  const started = performance.now();
  const results = await Promise.all(
    texts.map(async (text) => {
      const response = await fetch(sayUrl(server, { text }));
      const body = await readBody(response);
      return { status: response.status, amplitude: body.readInt16LE(0) };
    }),
  );
  const elapsed = performance.now() - started;

  for (let index = 0; index < texts.length; index += 1) {
    assert.equal(results[index].status, 200, `text=${texts[index]}`);
    assert.equal(results[index].amplitude, amplitudeFor(texts[index]), `text=${texts[index]}`);
  }
  assert.ok(maxActive <= 4, `maxActive=${maxActive}`);
  assert.ok(elapsed < 30_000, `16 concurrent requests took ${elapsed.toFixed(0)}ms`);
  assert.ok(await waitFor(() => server.runtime.limiter.stats.active === 0));
});
