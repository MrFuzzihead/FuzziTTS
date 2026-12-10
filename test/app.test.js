import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TEST_MODELS,
  amplitudeFor,
  readBody,
  sayUrl,
  startTestServer,
  waitFor,
} from "../test-support/helpers.js";

test("sequential requests each get their own audio", async (t) => {
  const server = await startTestServer({ env: { MAX_CONCURRENCY: "1", PREWARM: "1" } });
  t.after(() => server.close());

  for (const text of ["A", "B", "C", "D"]) {
    const response = await fetch(sayUrl(server, { text }));
    assert.equal(response.status, 200, `text=${text}`);
    assert.equal(response.headers.get("x-voice"), "en_US-amy-low");
    const body = await readBody(response);
    assert.ok(body.length > 0);
    assert.equal(body.readInt16LE(0), amplitudeFor(text));
  }
  assert.ok(await waitFor(() => server.runtime.limiter.stats.active === 0));
});

test("concurrent requests are queued and receive their own audio", async (t) => {
  let active = 0;
  let maxActive = 0;
  const server = await startTestServer({
    env: { MAX_CONCURRENCY: "2", MAX_QUEUE: "20" },
    fakeEnv: { FAKE_PIPER_SYNTH_MS: "50", FAKE_PIPER_DURATION_MS: "5" },
    onWorkerTaken: (worker) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      worker.exitPromise.then(() => {
        active -= 1;
      });
    },
  });
  t.after(() => server.close());

  const texts = Array.from({ length: 8 }, (_, index) => String.fromCharCode(65 + index));
  const results = await Promise.all(
    texts.map(async (text) => {
      const response = await fetch(sayUrl(server, { text }));
      const body = await readBody(response);
      return { status: response.status, amplitude: body.readInt16LE(0) };
    }),
  );

  for (let index = 0; index < texts.length; index += 1) {
    assert.equal(results[index].status, 200, `text=${texts[index]}`);
    assert.equal(results[index].amplitude, amplitudeFor(texts[index]), `text=${texts[index]}`);
  }
  assert.ok(maxActive <= 2, `maxActive=${maxActive}`);
  assert.ok(await waitFor(() => server.runtime.limiter.stats.active === 0));
});

test("the first request uses the prewarmed worker", async (t) => {
  const taken = [];
  const server = await startTestServer({
    env: { PREWARM: "1" },
    fakeEnv: { FAKE_PIPER_LOAD_MS: "100", FAKE_PIPER_DURATION_MS: "5" },
    onWorkerTaken: (worker) => taken.push(worker),
  });
  t.after(() => server.close());

  const prewarmed = server.runtime.spare?.spare;
  assert.ok(prewarmed, "expected a prewarmed worker");
  assert.equal(prewarmed.exited, false);

  const response = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(response.status, 200);
  await readBody(response);

  assert.equal(taken[0], prewarmed);
  assert.notEqual(server.runtime.spare?.spare, prewarmed, "a replacement should be loading");
  assert.ok(server.runtime.spare?.spare);
});

test("rejects empty, oversized, and malformed requests", async (t) => {
  const server = await startTestServer({ env: { MAX_TEXT: "10" } });
  t.after(() => server.close());

  assert.equal((await fetch(sayUrl(server, {}))).status, 400);
  assert.equal((await fetch(sayUrl(server, { text: "   " }))).status, 400);

  const tooLong = await fetch(sayUrl(server, { text: "x".repeat(11) }));
  assert.equal(tooLong.status, 413);
  assert.match(await tooLong.text(), /maximum is 10/);

  const badFormat = await fetch(sayUrl(server, { text: "hello", format: "wav" }));
  assert.equal(badFormat.status, 400);
  assert.match(await badFormat.text(), /unsupported format/);
});

test("unknown voices and prototype keys are 404", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());

  const unknown = await fetch(sayUrl(server, { text: "A", voice: "doesnotexist" }));
  assert.equal(unknown.status, 404);
  assert.match(await unknown.text(), /available:/);

  const prototype = await fetch(sayUrl(server, { text: "A", lang: "constructor" }));
  assert.equal(prototype.status, 404);
  assert.match(await prototype.text(), /no voice configured/);
});

test("a configured but missing voice returns 503", async (t) => {
  const modelFiles = { ...DEFAULT_TEST_MODELS };
  delete modelFiles["fr_FR-siwis-medium.onnx"];
  const server = await startTestServer({ modelFiles });
  t.after(() => server.close());

  const response = await fetch(sayUrl(server, { text: "bonjour", lang: "fr" }));
  assert.equal(response.status, 503);
  assert.match(await response.text(), /not installed/);
});

test("health is 200 when ready and 503 when the default voice is missing", async (t) => {
  const ready = await startTestServer();
  t.after(() => ready.close());
  const healthy = await fetch(`${ready.baseUrl}/healthz`);
  assert.equal(healthy.status, 200);
  const healthyBody = await healthy.json();
  assert.equal(healthyBody.ok, true);
  assert.equal(healthyBody.ready, true);
  assert.equal(healthyBody.defaultVoice, "en_US-amy-low");

  const missing = await startTestServer({ modelFiles: {} });
  t.after(() => missing.close());
  const unhealthy = await fetch(`${missing.baseUrl}/healthz`);
  assert.equal(unhealthy.status, 503);
  assert.equal((await unhealthy.json()).ok, false);
});

test("piper failure returns 502 with a useful message", async (t) => {
  const server = await startTestServer({ fakeEnv: { FAKE_PIPER_FAIL: "1" } });
  t.after(() => server.close());

  const response = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(response.status, 502);
  assert.match(await response.text(), /synthesis failed/);
});

test("ffmpeg failure returns 502", async (t) => {
  const server = await startTestServer({ fakeEnv: { FAKE_FFMPEG_FAIL: "1" } });
  t.after(() => server.close());

  const response = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(response.status, 502);
  assert.match(await response.text(), /failed/);
});

test("no audio output is a 502, not an empty 200", async (t) => {
  const server = await startTestServer({ fakeEnv: { FAKE_PIPER_NO_OUTPUT: "1" } });
  t.after(() => server.close());

  const response = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(response.status, 502);
  assert.match(await response.text(), /no audio/);
});

test("a mid-stream ffmpeg failure aborts the response", async (t) => {
  const server = await startTestServer({
    fakeEnv: { FAKE_FFMPEG_FAIL_AFTER_BYTES: "100", FAKE_PIPER_DURATION_MS: "50" },
  });
  t.after(() => server.close());

  const response = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(response.status, 200);
  await assert.rejects(response.arrayBuffer());
});

test("a full queue returns 503", async (t) => {
  const server = await startTestServer({
    env: { MAX_CONCURRENCY: "1", MAX_QUEUE: "0" },
    fakeEnv: { FAKE_PIPER_SYNTH_MS: "300", FAKE_PIPER_DURATION_MS: "5" },
  });
  t.after(() => server.close());

  const first = fetch(sayUrl(server, { text: "A" }));
  assert.ok(await waitFor(() => server.runtime.limiter.stats.active === 1));

  const second = await fetch(sayUrl(server, { text: "B" }));
  assert.equal(second.status, 503);
  assert.match(await second.text(), /queue is full/);

  const firstResponse = await first;
  assert.equal(firstResponse.status, 200);
  await readBody(firstResponse);
});

test("a queued request times out with 503", async (t) => {
  const server = await startTestServer({
    env: { MAX_CONCURRENCY: "1", MAX_QUEUE: "2", QUEUE_TIMEOUT_MS: "100" },
    fakeEnv: { FAKE_PIPER_SYNTH_MS: "400", FAKE_PIPER_DURATION_MS: "5" },
  });
  t.after(() => server.close());

  const first = fetch(sayUrl(server, { text: "A" }));
  assert.ok(await waitFor(() => server.runtime.limiter.stats.active === 1));

  const second = await fetch(sayUrl(server, { text: "B" }));
  assert.equal(second.status, 503);
  assert.match(await second.text(), /no worker available/);

  await readBody(await first);
});

test("a synthesis timeout returns 504 and releases the slot", async (t) => {
  const server = await startTestServer({
    env: { SYNTH_TIMEOUT_MS: "100", MAX_CONCURRENCY: "1" },
    fakeEnv: { FAKE_PIPER_SYNTH_MS: "500", FAKE_PIPER_DURATION_MS: "5" },
  });
  t.after(() => server.close());

  const response = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(response.status, 504);
  assert.match(await response.text(), /timed out/);
  assert.ok(await waitFor(() => server.runtime.limiter.stats.active === 0));
});

test("a client disconnect releases the queue slot", async (t) => {
  const server = await startTestServer({
    env: { MAX_CONCURRENCY: "1" },
    fakeEnv: { FAKE_PIPER_SYNTH_MS: "500", FAKE_PIPER_DURATION_MS: "5" },
  });
  t.after(() => server.close());

  const controller = new AbortController();
  const request = fetch(sayUrl(server, { text: "A" }), { signal: controller.signal });
  assert.ok(await waitFor(() => server.runtime.limiter.stats.active === 1));
  controller.abort();
  await assert.rejects(request);
  assert.ok(
    await waitFor(() => server.runtime.limiter.stats.active === 0, { timeout: 5000 }),
    "slot should be released after the client disconnects",
  );

  const next = await fetch(sayUrl(server, { text: "B" }));
  assert.equal(next.status, 200);
  await readBody(next);
});

test("info lists formats and voices; unknown routes are 404", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());

  const info = await (await fetch(`${server.baseUrl}/info`)).json();
  assert.deepEqual(info.formats.sort(), ["dfpwm", "pcm_s8", "pcm_u8"]);
  assert.ok(info.voices.some((voice) => voice.id === "en_US-amy-low"));

  const notFound = await fetch(`${server.baseUrl}/nope`);
  assert.equal(notFound.status, 404);
});
