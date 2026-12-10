import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Explicit aliases for the bundled/known voices. The filename is relative to
 * `PIPER_MODEL_DIR`. Derived aliases (language, region, bare name, full id)
 * are added automatically, but these keys define the defaults (for example,
 * `en` -> amy) and preserve the historical API.
 *
 * Download voices from https://huggingface.co/rhasspy/piper-voices
 */
export const DEFAULT_VOICE_FILES = Object.freeze({
  en: "en_US-amy-low.onnx",
  "en/amy": "en_US-amy-low.onnx",
  "en/lessac": "en_US-lessac-medium.onnx",
  "en/ryan": "en_US-ryan-high.onnx",
  de: "de_DE-thorsten-medium.onnx",
  fr: "fr_FR-siwis-medium.onnx",
  es: "es_ES-davefx-medium.onnx",
});

/** @param {unknown} lang */
export function normalizeLang(lang) {
  return String(lang ?? "")
    .trim()
    .toLowerCase()
    .replace(/-/g, "_");
}

/** @param {unknown} key */
export function normalizeKey(key) {
  return normalizeLang(key);
}

/**
 * Parse Piper's `<lang>_<REGION>-<name>-<quality>.onnx` naming convention.
 * Falls back gracefully for nonstandard filenames.
 *
 * @param {string} file
 */
export function parseModelFile(file) {
  const stem = file.replace(/\.onnx$/i, "");
  const parts = stem.split("-");
  let langRegion = null;
  let quality = null;
  let name = stem;
  if (parts.length >= 3) {
    langRegion = parts[0];
    quality = parts[parts.length - 1];
    name = parts.slice(1, -1).join("-");
  }
  const [lang = null, region = null] = langRegion ? langRegion.split("_") : [];
  return {
    id: stem,
    file,
    lang: lang ? lang.toLowerCase() : null,
    region: region ? region.toUpperCase() : null,
    name,
    quality,
  };
}

/**
 * Read the `<model>.onnx.json` file that Piper ships next to each model.
 * The result is cached by the caller (loadVoices), so this is startup-only I/O.
 *
 * @param {string} modelPath
 * @param {{ readFile?: typeof readFileSync }} [options]
 */
export function readVoiceConfig(modelPath, { readFile = readFileSync } = {}) {
  const configPath = `${modelPath}.json`;
  try {
    const raw = readFile(configPath, "utf8");
    const cfg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    const sampleRate = Number(cfg?.audio?.sample_rate);
    const hasSampleRate = Number.isFinite(sampleRate) && sampleRate > 0;
    const numSpeakers = Number(cfg?.num_speakers);
    return {
      configPath,
      sampleRate: hasSampleRate ? sampleRate : 22050,
      sampleRateExplicit: hasSampleRate,
      numSpeakers: Number.isFinite(numSpeakers) && numSpeakers > 0 ? numSpeakers : 1,
      speakerIdMap:
        cfg?.speaker_id_map && typeof cfg.speaker_id_map === "object" ? cfg.speaker_id_map : {},
      espeakVoice: typeof cfg?.espeak?.voice === "string" ? cfg.espeak.voice : null,
      error: null,
    };
  } catch (error) {
    return {
      configPath,
      sampleRate: 22050,
      sampleRateExplicit: false,
      numSpeakers: 1,
      speakerIdMap: {},
      espeakVoice: null,
      error,
    };
  }
}

/**
 * Build the voice registry and resolve user-supplied `lang`/`voice` values.
 *
 * Lookup rules:
 * - A full voice id (`en_US-amy-low`) always wins.
 * - `lang/voice` is preferred over a bare voice name.
 * - A bare name (`amy`) is accepted only when it is unique and the caller did
 *   not explicitly constrain the language. `?lang=de&voice=amy` is a 404, not
 *   a silent cross-language fallback.
 * - An explicit unknown voice is a 404; there is no fallback to the language
 *   default.
 * - A known voice whose model/config is missing is a 503.
 *
 * @param {{
 *   modelDir: string,
 *   voiceFiles?: Record<string, string>,
 *   exists?: (path: string) => boolean,
 *   readFile?: typeof readFileSync,
 *   logger?: Console,
 * }} options
 */
export function loadVoices({
  modelDir,
  voiceFiles = DEFAULT_VOICE_FILES,
  exists = existsSync,
  readFile = readFileSync,
  logger = console,
} = {}) {
  if (!modelDir) throw new Error("modelDir is required");

  /** @type {Map<string, any>} */
  const byKey = new Map();
  /** @type {Map<string, any>} */
  const byModel = new Map();
  /** @type {Map<string, any>} */
  const byName = new Map();
  /** @type {Map<string, any>} */
  const byFile = new Map();
  /** @type {any[]} */
  const voices = [];
  const explicitKeys = new Set(Object.keys(voiceFiles).map(normalizeKey));

  const addAlias = (key, voice, { override = false } = {}) => {
    const normalized = normalizeKey(key);
    if (!normalized || !voice) return;
    if (!override && byKey.has(normalized)) return;
    byKey.set(normalized, voice);
  };

  const getVoice = (file) => {
    if (byFile.has(file)) return byFile.get(file);

    const meta = parseModelFile(file);
    const modelPath = path.resolve(modelDir, file);
    const modelExists = Boolean(exists(modelPath));
    const config = readVoiceConfig(modelPath, { readFile });
    const available = modelExists && !config.error;

    const voice = {
      ...meta,
      modelPath,
      available,
      sampleRate: config.sampleRate,
      sampleRateExplicit: config.sampleRateExplicit,
      numSpeakers: config.numSpeakers,
      speakerIdMap: config.speakerIdMap,
      espeakVoice: config.espeakVoice,
      configPath: config.configPath,
      configError: config.error ?? null,
      unavailableReason: available
        ? null
        : !modelExists
          ? `model file not found: ${modelPath}`
          : `model config unreadable: ${config.configPath}`,
    };

    byFile.set(file, voice);
    voices.push(voice);
    byModel.set(normalizeKey(voice.id), voice);

    const nameKey = normalizeKey(voice.name);
    if (nameKey) {
      const existing = byName.get(nameKey);
      if (!existing) byName.set(nameKey, voice);
      else if (existing !== voice) byName.set(nameKey, { ambiguous: true });
    }

    // Derived aliases are lowest priority; the explicit map below overrides
    // them (for example, `en` -> amy even if another en voice loads first).
    addAlias(voice.id, voice);
    if (voice.lang) {
      addAlias(voice.lang, voice);
      if (voice.name) addAlias(`${voice.lang}/${voice.name}`, voice);
    }
    if (voice.lang && voice.region) {
      addAlias(`${voice.lang}_${voice.region}`, voice);
      if (voice.name) addAlias(`${voice.lang}_${voice.region}/${voice.name}`, voice);
    }

    return voice;
  };

  for (const file of Object.values(voiceFiles)) getVoice(file);

  // Explicit aliases are authoritative.
  for (const [key, file] of Object.entries(voiceFiles)) {
    addAlias(key, byFile.get(file), { override: true });
  }

  // Bare names only if unique.
  for (const [nameKey, value] of byName) {
    if (value?.ambiguous) continue;
    addAlias(nameKey, value);
  }
  // Remove derived bare-name aliases that turned out to be ambiguous, unless
  // the operator explicitly configured that key.
  for (const [nameKey, value] of byName) {
    if (value?.ambiguous && !explicitKeys.has(normalizeKey(nameKey))) {
      byKey.delete(normalizeKey(nameKey));
    }
  }

  for (const voice of voices) {
    if (!voice.available) {
      logger.warn?.(`voice unavailable: ${voice.id} (${voice.unavailableReason})`);
    } else if (!voice.sampleRateExplicit) {
      logger.warn?.(
        `voice config has no audio.sample_rate: ${voice.id}; assuming ${voice.sampleRate} Hz`,
      );
    }
  }

  const availableVoices = voices.filter((voice) => voice.available);
  const availableSummary = () => availableVoices.map((voice) => voice.id).join(", ");

  /**
   * @param {{ lang?: string, voice?: string, langExplicit?: boolean }} [request]
   */
  const resolve = ({ lang = "en", voice: voiceParam, langExplicit = false } = {}) => {
    const normalizedLang = normalizeLang(lang) || "en";
    const shortLang = normalizedLang.split("_")[0];
    const voiceName =
      voiceParam === undefined || voiceParam === null ? "" : String(voiceParam).trim();
    let match = null;

    if (voiceName) {
      const voiceKey = normalizeKey(voiceName);
      // A full model id is unambiguous and may cross the language boundary.
      if (byModel.has(voiceKey)) match = byModel.get(voiceKey);
      // Then the language-qualified aliases.
      if (!match) match = byKey.get(`${normalizedLang}/${voiceKey}`) ?? null;
      if (!match) match = byKey.get(`${shortLang}/${voiceKey}`) ?? null;
      // A bare name is only safe when the caller did not constrain the language.
      if (!match && !langExplicit) {
        const bare = byName.get(voiceKey);
        if (bare && !bare.ambiguous) match = bare;
      }
      if (!match) {
        return {
          error: {
            status: 404,
            code: "unknown_voice",
            message: `unknown voice ${JSON.stringify(voiceName)} for language ${JSON.stringify(lang)}`,
          },
        };
      }
    } else {
      match = byKey.get(normalizedLang) ?? byKey.get(shortLang) ?? null;
      if (!match) {
        return {
          error: {
            status: 404,
            code: "unknown_language",
            message: `no voice configured for language ${JSON.stringify(lang)}`,
          },
        };
      }
    }

    if (!match.available) {
      return {
        error: {
          status: 503,
          code: "voice_unavailable",
          message: `voice ${match.id} is not installed on this server (${match.unavailableReason})`,
        },
      };
    }
    return { voice: match };
  };

  return {
    modelDir,
    voices,
    available: availableVoices,
    availableSummary,
    resolve,
    listAvailable: () =>
      availableVoices.map((voice) => ({
        id: voice.id,
        lang: voice.lang,
        region: voice.region,
        name: voice.name,
        quality: voice.quality,
        sampleRate: voice.sampleRate,
        numSpeakers: voice.numSpeakers,
      })),
    get: (id) => byModel.get(normalizeKey(id).replace(/\.onnx$/, "")) ?? null,
    byKey,
    byModel,
    byName,
  };
}
