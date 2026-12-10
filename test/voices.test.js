import test from "node:test";
import assert from "node:assert/strict";
import { loadVoices, parseModelFile, readVoiceConfig } from "../src/voices.js";
import { makeLogger } from "../test-support/helpers.js";

const voiceFiles = {
  en: "en_US-amy-low.onnx",
  "en/amy": "en_US-amy-low.onnx",
  "en/ryan": "en_US-ryan-high.onnx",
  "en/alba": "en_GB-alba-medium.onnx",
  de: "de_DE-thorsten-medium.onnx",
  fr: "fr_FR-siwis-medium.onnx",
};

function makeRegistry({ missing = [], rates = {} } = {}) {
  const logger = makeLogger();
  const registry = loadVoices({
    modelDir: "/models",
    voiceFiles,
    exists: (filePath) => !missing.some((needle) => filePath.includes(needle)),
    readFile: (configPath) => {
      const rateKey = Object.keys(rates).find((needle) => configPath.includes(needle));
      return JSON.stringify({ audio: { sample_rate: rateKey ? rates[rateKey] : 22050 } });
    },
    readdir: () => [],
    logger,
  });
  return { registry, logger };
}

test("resolves language and region aliases", () => {
  const { registry } = makeRegistry();
  for (const lang of ["en", "EN", "en_US", "en-US", "en_us"]) {
    const result = registry.resolve({ lang });
    assert.equal(result.voice?.id, "en_US-amy-low", `lang=${lang}`);
  }
});

test("resolves language-qualified, region-qualified, and full-id voices", () => {
  const { registry } = makeRegistry();
  assert.equal(registry.resolve({ lang: "en", voice: "amy" }).voice.id, "en_US-amy-low");
  assert.equal(registry.resolve({ lang: "en_US", voice: "amy" }).voice.id, "en_US-amy-low");
  assert.equal(registry.resolve({ lang: "en", voice: "ryan" }).voice.id, "en_US-ryan-high");
  assert.equal(registry.resolve({ lang: "de", voice: "thorsten" }).voice.id, "de_DE-thorsten-medium");
  assert.equal(
    registry.resolve({ lang: "en", voice: "en_US-ryan-high" }).voice.id,
    "en_US-ryan-high",
  );
  assert.equal(
    registry.resolve({ lang: "en", voice: "en-US-ryan-high" }).voice.id,
    "en_US-ryan-high",
  );
});

test("bare voice names work without an explicit language", () => {
  const { registry } = makeRegistry();
  assert.equal(
    registry.resolve({ lang: "en", voice: "amy", langExplicit: false }).voice.id,
    "en_US-amy-low",
  );
  // Without an explicit language constraint, a unique bare name may cross
  // languages (the caller asked for "amy", not "German amy").
  assert.equal(
    registry.resolve({ lang: "de", voice: "amy", langExplicit: false }).voice.id,
    "en_US-amy-low",
  );
});

test("an explicit language prevents cross-language bare-name fallback", () => {
  const { registry } = makeRegistry();
  const result = registry.resolve({ lang: "de", voice: "amy", langExplicit: true });
  assert.equal(result.error?.status, 404);
  assert.match(result.error.message, /unknown voice/);
});

test("unknown languages and prototype keys are 404, not exceptions", () => {
  const { registry } = makeRegistry();
  for (const lang of ["constructor", "__proto__", "xx"]) {
    const result = registry.resolve({ lang });
    assert.equal(result.error?.status, 404, `lang=${lang}`);
  }
  const unknownVoice = registry.resolve({
    lang: "en",
    voice: "doesnotexist",
    langExplicit: true,
  });
  assert.equal(unknownVoice.error?.status, 404);
});

test("missing model files are 503 and excluded from listAvailable", () => {
  const { registry } = makeRegistry({ missing: ["ryan", "fr_FR"] });
  assert.equal(registry.resolve({ lang: "en", voice: "ryan" }).error?.status, 503);
  assert.equal(registry.resolve({ lang: "fr" }).error?.status, 503);
  const ids = registry.listAvailable().map((voice) => voice.id);
  assert.ok(!ids.includes("en_US-ryan-high"));
  assert.ok(!ids.includes("fr_FR-siwis-medium"));
});

test("reads each model's sample rate from its config", () => {
  const { registry } = makeRegistry({ rates: { alba: 16000 } });
  assert.equal(registry.resolve({ lang: "en", voice: "alba" }).voice.sampleRate, 16000);
  assert.equal(registry.resolve({ lang: "en" }).voice.sampleRate, 22050);
});

test("an unreadable config marks the voice unavailable", () => {
  const logger = makeLogger();
  const registry = loadVoices({
    modelDir: "/models",
    voiceFiles,
    exists: () => true,
    readFile: (configPath) => {
      if (configPath.includes("amy")) throw new Error("boom");
      return JSON.stringify({ audio: { sample_rate: 22050 } });
    },
    readdir: () => [],
    logger,
  });
  const result = registry.resolve({ lang: "en", voice: "amy", langExplicit: true });
  assert.equal(result.error?.status, 503);
  assert.match(result.error.message, /config unreadable/);
});

test("discovers additional voices from the model directory", () => {
  const logger = makeLogger();
  const registry = loadVoices({
    modelDir: "/models",
    voiceFiles: { en: "en_US-amy-low.onnx" },
    exists: () => true,
    readFile: (configPath) =>
      JSON.stringify({
        audio: { sample_rate: configPath.includes("alba") ? 16000 : 22050 },
      }),
    readdir: () => [
      "en_US-amy-low.onnx",
      "en_US-ryan-high.onnx",
      "en_GB-alba-medium.onnx",
      "it_IT-paola-medium.onnx",
      "notes.txt",
      "en_US-amy-low.onnx.json",
    ],
    logger,
  });
  assert.equal(registry.resolve({ lang: "en", voice: "ryan" }).voice.id, "en_US-ryan-high");
  assert.equal(registry.resolve({ lang: "en_GB" }).voice.id, "en_GB-alba-medium");
  assert.equal(registry.resolve({ lang: "en", voice: "alba" }).voice.sampleRate, 16000);
  assert.equal(registry.resolve({ lang: "it" }).voice.id, "it_IT-paola-medium");
  assert.equal(registry.resolve({ lang: "en" }).voice.id, "en_US-amy-low");
});

test("falls back to another installed voice when the default is missing", () => {
  const logger = makeLogger();
  const registry = loadVoices({
    modelDir: "/models",
    voiceFiles: { en: "en_US-amy-low.onnx", "en/amy": "en_US-amy-low.onnx" },
    exists: (filePath) => !filePath.includes("amy"),
    readFile: () => JSON.stringify({ audio: { sample_rate: 22050 } }),
    readdir: () => ["en_US-ryan-high.onnx"],
    logger,
  });
  const fallback = registry.resolve({ lang: "en" });
  assert.equal(fallback.voice?.id, "en_US-ryan-high");
  assert.equal(registry.resolve({ lang: "en_US" }).voice?.id, "en_US-ryan-high");
  assert.ok(
    logger.entries.some(
      (entry) => entry.level === "warn" && /default voice en is unavailable/.test(entry.message),
    ),
  );
  const explicit = registry.resolve({ lang: "en", voice: "amy", langExplicit: true });
  assert.equal(explicit.error?.status, 503);
});

test("falls back for a discovered-only language default", () => {
  const logger = makeLogger();
  const registry = loadVoices({
    modelDir: "/models",
    voiceFiles: {},
    exists: (filePath) => !filePath.includes("aaaa"),
    readFile: () => JSON.stringify({ audio: { sample_rate: 22050 } }),
    readdir: () => ["it_IT-aaaa-medium.onnx", "it_IT-bbbb-medium.onnx"],
    logger,
  });
  assert.equal(registry.resolve({ lang: "it" }).voice.id, "it_IT-bbbb-medium");
});

test("a missing model directory is handled gracefully", () => {
  const logger = makeLogger();
  const registry = loadVoices({
    modelDir: "/nope",
    voiceFiles: { en: "en_US-amy-low.onnx" },
    exists: () => false,
    readFile: () => {
      throw new Error("nope");
    },
    readdir: () => {
      const error = new Error("not found");
      error.code = "ENOENT";
      throw error;
    },
    logger,
  });
  assert.equal(registry.resolve({ lang: "en" }).error?.status, 503);
  assert.ok(logger.entries.some((entry) => /voice directory not found/.test(entry.message)));
});

test("parseModelFile handles standard and nonstandard names", () => {
  assert.deepEqual(parseModelFile("en_US-amy-low.onnx"), {
    id: "en_US-amy-low",
    file: "en_US-amy-low.onnx",
    lang: "en",
    region: "US",
    name: "amy",
    quality: "low",
  });
  assert.deepEqual(parseModelFile("fr_FR-siwis-medium.onnx"), {
    id: "fr_FR-siwis-medium",
    file: "fr_FR-siwis-medium.onnx",
    lang: "fr",
    region: "FR",
    name: "siwis",
    quality: "medium",
  });
  const custom = parseModelFile("custom.onnx");
  assert.equal(custom.id, "custom");
  assert.equal(custom.name, "custom");
  assert.equal(custom.lang, null);
});

test("readVoiceConfig falls back when the config is missing", () => {
  const config = readVoiceConfig("/models/missing.onnx", {
    readFile: () => {
      throw new Error("nope");
    },
  });
  assert.equal(config.sampleRate, 22050);
  assert.ok(config.error);
});
