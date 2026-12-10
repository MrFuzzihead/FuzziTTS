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
import { DEFAULT_VOICE_FILES } from "../src/voices.js";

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
  const server = await startTestServer({
    modelFiles,
    voiceFiles: { ...DEFAULT_VOICE_FILES, fr: "fr_FR-siwis-medium.onnx" },
  });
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
  assert.equal(info.cache.enabled, true);
  assert.equal(info.inflight, 0);

  const notFound = await fetch(`${server.baseUrl}/nope`);
  assert.equal(notFound.status, 404);
});

test("GET /voices lists installed voices", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());

  const response = await fetch(`${server.baseUrl}/voices`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.voices.some((voice) => voice.id === "en_US-amy-low"));
  assert.ok(body.voices.some((voice) => voice.id === "en_US-ryan-high"));

  const multi = body.voices.find((voice) => voice.id === "en_US-multi-medium");
  assert.ok(multi);
  assert.equal(multi.numSpeakers, 2);
  assert.deepEqual(multi.speakers, [
    { name: "alice", id: 0 },
    { name: "bob", id: 1 },
  ]);
});

test("POST /say accepts JSON and plain text bodies", async (t) => {
  const server = await startTestServer({ env: { MAX_TEXT: "50" } });
  t.after(() => server.close());

  const json = await fetch(`${server.baseUrl}/say`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "A", format: "pcm_u8" }),
  });
  assert.equal(json.status, 200);
  assert.equal((await readBody(json)).readInt16LE(0), amplitudeFor("A"));

  const plain = await fetch(`${server.baseUrl}/say`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "B",
  });
  assert.equal(plain.status, 200);
  assert.equal((await readBody(plain)).readInt16LE(0), amplitudeFor("B"));
});

test("POST body overrides query and reports malformed or oversized bodies", async (t) => {
  const server = await startTestServer({ env: { MAX_TEXT: "10" } });
  t.after(() => server.close());

  const override = await fetch(`${server.baseUrl}/say?text=A`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "B" }),
  });
  assert.equal(override.status, 200);
  assert.equal((await readBody(override)).readInt16LE(0), amplitudeFor("B"));

  const badJson = await fetch(`${server.baseUrl}/say`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not json",
  });
  assert.equal(badJson.status, 400);
  assert.match(await badJson.text(), /invalid JSON/);

  const arrayBody = await fetch(`${server.baseUrl}/say`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(["A"]),
  });
  assert.equal(arrayBody.status, 400);
  assert.match(await arrayBody.text(), /JSON object or plain text/);

  const tooLarge = await fetch(`${server.baseUrl}/say`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "x".repeat(20 * 1024) }),
  });
  assert.equal(tooLarge.status, 413);
  assert.match(await tooLarge.text(), /body too large/);
});

test("serves repeated identical requests from cache", async (t) => {
  let taken = 0;
  const server = await startTestServer({
    env: { PREWARM: "1", MAX_CONCURRENCY: "1" },
    fakeEnv: { FAKE_PIPER_DURATION_MS: "5" },
    onWorkerTaken: () => {
      taken += 1;
    },
  });
  t.after(() => server.close());

  const first = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-cache"), "MISS");
  const firstBody = await readBody(first);

  const second = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(second.status, 200);
  assert.equal(second.headers.get("x-cache"), "HIT");
  assert.equal(second.headers.get("content-length"), String(firstBody.length));
  const secondBody = await readBody(second);

  assert.deepEqual(secondBody, firstBody);
  assert.equal(taken, 1);

  // The format is part of the cache key.
  const otherFormat = await fetch(sayUrl(server, { text: "A", format: "pcm_u8" }));
  assert.equal(otherFormat.status, 200);
  assert.equal(otherFormat.headers.get("x-cache"), "MISS");
  await readBody(otherFormat);
  assert.equal(taken, 2);
});

test("coalesces identical concurrent requests with single-flight", async (t) => {
  let taken = 0;
  const server = await startTestServer({
    env: { PREWARM: "1", MAX_CONCURRENCY: "1" },
    fakeEnv: { FAKE_PIPER_SYNTH_MS: "150", FAKE_PIPER_DURATION_MS: "5" },
    onWorkerTaken: () => {
      taken += 1;
    },
  });
  t.after(() => server.close());

  const [first, second] = await Promise.all([
    fetch(sayUrl(server, { text: "A" })),
    fetch(sayUrl(server, { text: "A" })),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const [firstBody, secondBody] = await Promise.all([readBody(first), readBody(second)]);
  assert.deepEqual(secondBody, firstBody);

  const cacheHeaders = [first.headers.get("x-cache"), second.headers.get("x-cache")];
  assert.ok(cacheHeaders.includes("MISS"));
  assert.ok(cacheHeaders.includes("SHARED") || cacheHeaders.includes("HIT"));
  assert.equal(taken, 1);
});

test("cache can be disabled", async (t) => {
  let taken = 0;
  const server = await startTestServer({
    env: { CACHE: "0", PREWARM: "1" },
    fakeEnv: { FAKE_PIPER_DURATION_MS: "5" },
    onWorkerTaken: () => {
      taken += 1;
    },
  });
  t.after(() => server.close());

  for (let index = 0; index < 2; index += 1) {
    const response = await fetch(sayUrl(server, { text: "A" }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-cache"), "BYPASS");
    await readBody(response);
  }
  assert.equal(taken, 2);
});

test("does not cache responses above the entry cap", async (t) => {
  let taken = 0;
  const server = await startTestServer({
    env: { CACHE_MAX_ENTRY_BYTES: "100", PREWARM: "1" },
    fakeEnv: { FAKE_PIPER_DURATION_MS: "50" },
    onWorkerTaken: () => {
      taken += 1;
    },
  });
  t.after(() => server.close());

  for (let index = 0; index < 2; index += 1) {
    const response = await fetch(sayUrl(server, { text: "A" }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-cache"), "MISS");
    await readBody(response);
  }
  assert.equal(taken, 2);
});

test("optional auth protects routes but leaves health open", async (t) => {
  const server = await startTestServer({
    env: { AUTH_TOKEN: "secret", LOG_REQUESTS: "0" },
  });
  t.after(() => server.close());

  assert.equal((await fetch(sayUrl(server, { text: "A" }))).status, 401);
  assert.equal((await fetch(`${server.baseUrl}/voices`)).status, 401);
  assert.equal((await fetch(`${server.baseUrl}/metrics`)).status, 401);
  assert.equal((await fetch(`${server.baseUrl}/healthz`)).status, 200);

  const bearer = await fetch(sayUrl(server, { text: "A" }), {
    headers: { authorization: "Bearer secret" },
  });
  assert.equal(bearer.status, 200);
  await readBody(bearer);

  const apiKey = await fetch(sayUrl(server, { text: "B" }), {
    headers: { "x-api-key": "secret" },
  });
  assert.equal(apiKey.status, 200);
  await readBody(apiKey);

  const wrong = await fetch(sayUrl(server, { text: "C" }), {
    headers: { authorization: "Bearer nope" },
  });
  assert.equal(wrong.status, 401);

  const metrics = await fetch(`${server.baseUrl}/metrics`, {
    headers: { authorization: "Bearer secret" },
  });
  assert.equal(metrics.status, 200);
  assert.match(await metrics.text(), /fuzzitts_auth_failures_total 4/);
});

test("rate limit returns 429 with Retry-After and refills", { timeout: 10_000 }, async (t) => {
  const server = await startTestServer({
    env: { RATE_LIMIT_RPM: "60", RATE_LIMIT_BURST: "1", LOG_REQUESTS: "0" },
    fakeEnv: { FAKE_PIPER_DURATION_MS: "5" },
  });
  t.after(() => server.close());

  const first = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(first.status, 200);
  await readBody(first);

  const second = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(second.status, 429);
  assert.ok(Number(second.headers.get("retry-after")) >= 1);
  assert.match(await second.text(), /rate limit exceeded/);

  const metrics = await fetch(`${server.baseUrl}/metrics`);
  assert.equal(metrics.status, 200);
  assert.match(await metrics.text(), /fuzzitts_rate_limited_total 1/);

  await new Promise((resolve) => setTimeout(resolve, 1100));
  const third = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(third.status, 200);
  await readBody(third);
});

test("sets and echoes request ids and logs /say completions", async (t) => {
  const server = await startTestServer({ env: { LOG_REQUESTS: "1" } });
  t.after(() => server.close());

  const response = await fetch(sayUrl(server, { text: "A" }), {
    headers: { "x-request-id": "test-123" },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-request-id"), "test-123");
  await readBody(response);

  await new Promise((resolve) => setTimeout(resolve, 20));
  const log = server.logger.entries.find(
    (entry) => entry.level === "info" && /GET \/say 200/.test(entry.message),
  );
  assert.ok(log, JSON.stringify(server.logger.entries));
  assert.match(log.message, /id=test-123/);
  assert.ok(!log.message.includes("text="));

  const invalid = await fetch(`${server.baseUrl}/healthz`, {
    headers: { "x-request-id": "bad id!" },
  });
  const generated = invalid.headers.get("x-request-id");
  assert.notEqual(generated, "bad id!");
  assert.match(generated, /^[0-9a-f-]{36}$/);
});

test("GET /metrics reports counters and gauges", async (t) => {
  const server = await startTestServer({ env: { LOG_REQUESTS: "0" } });
  t.after(() => server.close());

  const before = await (await fetch(`${server.baseUrl}/metrics`)).text();
  assert.match(before, /fuzzitts_say_requests_total 0/);
  assert.match(before, /fuzzitts_cache_enabled 1/);
  assert.match(before, /fuzzitts_uptime_seconds \d+/);

  const say = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(say.status, 200);
  await readBody(say);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const after = await (await fetch(`${server.baseUrl}/metrics`)).text();
  assert.match(after, /fuzzitts_say_requests_total 1/);
  assert.match(after, /fuzzitts_say_responses_total\{status="200"\} 1/);
  assert.match(after, /fuzzitts_say_cache_total\{result="miss"\} 1/);
});

test("applies synthesis parameters to the piper worker", async (t) => {
  const taken = [];
  const server = await startTestServer({
    env: { CACHE: "0", PREWARM: "1", LOG_REQUESTS: "0" },
    onWorkerTaken: (worker) => taken.push(worker),
  });
  t.after(() => server.close());

  async function synth(params) {
    const response = await fetch(sayUrl(server, { text: "A", ...params }));
    const body = await readBody(response);
    return { status: response.status, body, worker: taken[taken.length - 1] };
  }

  const slow = await synth({ speed: "0.5" });
  assert.equal(slow.status, 200);
  assert.match(slow.worker.child.spawnargs.join(" "), /--length-scale 2/);

  const fast = await synth({ speed: "2" });
  assert.equal(fast.status, 200);
  assert.match(fast.worker.child.spawnargs.join(" "), /--length-scale 0\.5/);

  const silence = await synth({ sentence_silence: "0.2" });
  assert.equal(silence.status, 200);
  assert.match(silence.worker.child.spawnargs.join(" "), /--sentence-silence 0\.2/);

  const bob = await synth({ voice: "multi", speaker: "bob" });
  assert.equal(bob.status, 200);
  assert.match(bob.worker.child.spawnargs.join(" "), /--speaker 1/);

  const alice = await synth({ voice: "multi", speaker: "alice" });
  assert.equal(alice.status, 200);
  assert.match(alice.worker.child.spawnargs.join(" "), /--speaker 0/);

  const numeric = await synth({ voice: "multi", speaker: "1" });
  assert.equal(numeric.status, 200);
  assert.match(numeric.worker.child.spawnargs.join(" "), /--speaker 1/);
});

test("rejects invalid synthesis parameters", async (t) => {
  const server = await startTestServer({ env: { CACHE: "0", LOG_REQUESTS: "0" } });
  t.after(() => server.close());

  const cases = [
    { speed: "0.1" },
    { speed: "3" },
    { speed: "abc" },
    { sentence_silence: "-0.1" },
    { sentence_silence: "2.5" },
    { sentence_silence: "abc" },
    { speaker: "1" }, // the default amy voice has one speaker
    { voice: "multi", speaker: "2" },
    { voice: "multi", speaker: "nobody" },
  ];
  for (const params of cases) {
    const response = await fetch(sayUrl(server, { text: "A", ...params }));
    assert.equal(response.status, 400, JSON.stringify(params));
    await response.text();
  }
});

test("synthesis parameters are part of the cache key", async (t) => {
  let taken = 0;
  const server = await startTestServer({
    env: { PREWARM: "1", LOG_REQUESTS: "0" },
    fakeEnv: { FAKE_PIPER_DURATION_MS: "5" },
    onWorkerTaken: () => {
      taken += 1;
    },
  });
  t.after(() => server.close());

  const plain = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(plain.status, 200);
  assert.equal(plain.headers.get("x-cache"), "MISS");
  await readBody(plain);

  const slow = await fetch(sayUrl(server, { text: "A", speed: "0.5" }));
  assert.equal(slow.status, 200);
  assert.equal(slow.headers.get("x-cache"), "MISS");
  await readBody(slow);

  const hit = await fetch(sayUrl(server, { text: "A" }));
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get("x-cache"), "HIT");
  await readBody(hit);

  assert.equal(taken, 2);
});
