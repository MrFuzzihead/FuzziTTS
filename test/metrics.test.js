import test from "node:test";
import assert from "node:assert/strict";
import { Metrics } from "../src/metrics.js";

test("renders counters and gauges", () => {
  const metrics = new Metrics();
  metrics.recordSay({ status: 200, durationMs: 100, cacheStatus: "HIT" });
  metrics.recordSay({ status: 502, durationMs: 300, cacheStatus: "miss" });
  metrics.recordAuthFailure();
  metrics.recordRateLimited();

  const body = metrics.render({
    cache: { enabled: true, entries: 2, bytes: 1234 },
    limiter: { queued: 3 },
    runtime: { activeWorkers: 1, spare: true },
    rateLimit: { buckets: 4 },
    inflight: 1,
    voices: 2,
    uptimeSeconds: 42,
  });

  assert.match(body, /fuzzitts_say_requests_total 2/);
  assert.match(body, /fuzzitts_say_errors_total 1/);
  assert.match(body, /fuzzitts_say_responses_total\{status="200"\} 1/);
  assert.match(body, /fuzzitts_say_responses_total\{status="502"\} 1/);
  assert.match(body, /fuzzitts_say_cache_total\{result="hit"\} 1/);
  assert.match(body, /fuzzitts_say_cache_total\{result="miss"\} 1/);
  assert.match(body, /fuzzitts_say_duration_seconds_sum 0\.4/);
  assert.match(body, /fuzzitts_say_duration_seconds_count 2/);
  assert.match(body, /fuzzitts_auth_failures_total 1/);
  assert.match(body, /fuzzitts_rate_limited_total 1/);
  assert.match(body, /fuzzitts_queue_depth 3/);
  assert.match(body, /fuzzitts_active_workers 1/);
  assert.match(body, /fuzzitts_prewarm_spare 1/);
  assert.match(body, /fuzzitts_cache_enabled 1/);
  assert.match(body, /fuzzitts_cache_entries 2/);
  assert.match(body, /fuzzitts_cache_bytes 1234/);
  assert.match(body, /fuzzitts_inflight 1/);
  assert.match(body, /fuzzitts_voices_available 2/);
  assert.match(body, /fuzzitts_rate_limit_buckets 4/);
  assert.match(body, /fuzzitts_uptime_seconds 42/);
  assert.ok(body.endsWith("\n"));
});
