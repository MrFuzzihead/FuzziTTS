import test from "node:test";
import assert from "node:assert/strict";
import { AudioCache, SingleFlight, cacheKey } from "../src/cache.js";

test("LRU cache evicts the oldest entry and honors TTL", () => {
  let now = 1000;
  const cache = new AudioCache({
    maxBytes: 10,
    maxEntryBytes: 10,
    ttlMs: 100,
    now: () => now,
  });
  assert.equal(cache.enabled, true);
  assert.equal(cache.set("a", Buffer.alloc(4, 1)), true);
  assert.equal(cache.set("b", Buffer.alloc(4, 2)), true);
  assert.equal(cache.get("a").length, 4); // refresh a
  assert.equal(cache.set("c", Buffer.alloc(4, 3)), true); // evicts b
  assert.equal(cache.get("b"), null);
  assert.equal(cache.get("a").length, 4);

  now += 101;
  assert.equal(cache.get("a"), null);
  assert.equal(cache.get("c"), null);
  assert.equal(cache.stats.entries, 0);
});

test("cache rejects entries above the per-entry cap", () => {
  const cache = new AudioCache({ maxBytes: 100, maxEntryBytes: 10 });
  assert.equal(cache.set("big", Buffer.alloc(11)), false);
  assert.equal(cache.set("ok", Buffer.alloc(10)), true);
});

test("cache can be disabled", () => {
  const cache = new AudioCache({ maxBytes: 0 });
  assert.equal(cache.enabled, false);
  assert.equal(cache.set("a", Buffer.alloc(1)), false);
  assert.equal(cache.get("a"), null);
});

test("single-flight resolves every follower with one result", async () => {
  const flight = new SingleFlight();
  const key = cacheKey({ voiceId: "v", format: "dfpwm", text: "hello" });
  const entry = flight.begin(key);
  assert.equal(flight.get(key), entry);

  const first = entry.promise;
  const second = entry.promise;
  const buffer = Buffer.from("audio");
  entry.resolve(buffer);
  assert.equal(await first, buffer);
  assert.equal(await second, buffer);

  flight.end(key, entry);
  assert.equal(flight.get(key), null);
});
