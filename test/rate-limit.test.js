import test from "node:test";
import assert from "node:assert/strict";
import { RateLimiter } from "../src/rate-limit.js";

test("a disabled limiter allows everything", () => {
  const limiter = new RateLimiter({ rpm: 0 });
  assert.equal(limiter.enabled, false);
  for (let index = 0; index < 100; index += 1) {
    assert.equal(limiter.take("1.2.3.4").ok, true);
  }
  limiter.dispose();
});

test("the token bucket enforces burst and refills over time", () => {
  let now = 1000;
  const limiter = new RateLimiter({
    rpm: 60,
    burst: 2,
    now: () => now,
    cleanupIntervalMs: 999_999,
  });
  assert.equal(limiter.take("a").ok, true);
  assert.equal(limiter.take("a").ok, true);
  const limited = limiter.take("a");
  assert.equal(limited.ok, false);
  assert.equal(limited.retryAfter, 1);
  assert.equal(limiter.take("b").ok, true);

  now += 1000;
  assert.equal(limiter.take("a").ok, true);
  assert.equal(limiter.stats.allowed, 4);
  assert.equal(limiter.stats.limited, 1);
  limiter.dispose();
});

test("idle buckets are cleaned up", () => {
  let now = 1000;
  const limiter = new RateLimiter({
    rpm: 60,
    burst: 1,
    now: () => now,
    cleanupIntervalMs: 999_999,
    ttlMs: 1000,
  });
  limiter.take("a");
  assert.equal(limiter.stats.buckets, 1);
  now += 1001;
  limiter.cleanup(now);
  assert.equal(limiter.stats.buckets, 0);
  limiter.dispose();
});
