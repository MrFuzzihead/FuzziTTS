import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { ConfigError, loadConfig } from "../src/config.js";

test("loads defaults", () => {
  const config = loadConfig({});
  assert.equal(config.host, "0.0.0.0");
  assert.equal(config.port, 8080);
  assert.equal(config.maxText, 1000);
  assert.equal(config.maxConcurrency, 1);
  assert.equal(config.maxQueue, 32);
  assert.equal(config.prewarm, true);
  assert.equal(config.defaultVoice, "en");
});

test("rejects invalid integers instead of producing NaN", () => {
  const invalid = [
    { MAX_TEXT: "abc" },
    { MAX_TEXT: "0" },
    { MAX_TEXT: "-1" },
    { PORT: "abc" },
    { PORT: "70000" },
    { MAX_CONCURRENCY: "0" },
    { MAX_QUEUE: "-1" },
  ];
  for (const env of invalid) {
    assert.throws(() => loadConfig(env), ConfigError, JSON.stringify(env));
  }
  assert.throws(() => loadConfig({ MAX_TEXT: "1.5" }), ConfigError);
});

test("loads cache defaults and validates cache settings", () => {
  const config = loadConfig({});
  assert.equal(config.cache, true);
  assert.equal(config.cacheMaxBytes, 32 * 1024 * 1024);
  assert.equal(config.cacheMaxEntryBytes, 8 * 1024 * 1024);
  assert.equal(config.cacheTtlMs, 3_600_000);
  assert.equal(loadConfig({ CACHE: "0" }).cache, false);
  assert.throws(() => loadConfig({ CACHE_MAX_BYTES: "abc" }), ConfigError);
  assert.throws(() => loadConfig({ CACHE_MAX_ENTRY_BYTES: "-1" }), ConfigError);
  assert.throws(() => loadConfig({ CACHE_TTL_MS: "1.5" }), ConfigError);
});

test("loads security, rate limit, and logging settings", () => {
  const config = loadConfig({});
  assert.equal(config.authToken, "");
  assert.equal(config.trustProxy, false);
  assert.equal(config.rateLimitRpm, 0);
  assert.equal(config.rateLimitBurst, 10);
  assert.equal(config.logRequests, true);
  assert.equal(loadConfig({ AUTH_TOKEN: " secret " }).authToken, "secret");
  assert.equal(loadConfig({ TRUST_PROXY: "1" }).trustProxy, true);
  assert.equal(loadConfig({ LOG_REQUESTS: "0" }).logRequests, false);
  assert.throws(() => loadConfig({ RATE_LIMIT_RPM: "-1" }), ConfigError);
  assert.throws(() => loadConfig({ RATE_LIMIT_BURST: "0" }), ConfigError);
});

test("parses booleans", () => {
  assert.throws(() => loadConfig({ PREWARM: "maybe" }), ConfigError);
  for (const value of ["0", "false", "off", "no"]) {
    assert.equal(loadConfig({ PREWARM: value }).prewarm, false, value);
  }
  for (const value of ["1", "true", "on", "yes"]) {
    assert.equal(loadConfig({ PREWARM: value }).prewarm, true, value);
  }
});

test("resolves the model directory against cwd", () => {
  const config = loadConfig({ PIPER_MODEL_DIR: "voices" }, { cwd: "/srv/app" });
  assert.equal(config.modelDir, path.resolve("/srv/app", "voices"));
});
