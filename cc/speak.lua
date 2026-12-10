-- Usage: speak "Hello world"
--
-- Optional settings:
--   tts.endpoint   server URL (default http://localhost:8080/say)
--   tts.format     dfpwm (default), pcm_u8, or pcm_s8
--   tts.lang       language key (default en)
--   tts.voice      voice id within the language
--   tts.speed      speech speed, 0.5..2 (>1 faster)
--   tts.sentenceSilence  seconds of silence between sentences, 0..2
--   tts.speaker    speaker id or name for multi-speaker voices
--   tts.pipeline   split into sentence-sized requests (default true)
--   tts.volume     speaker volume, 0..3
--   tts.timeout    request timeout in seconds (with tts.httpOptions)
--   tts.httpOptions  true on the Computercraft-Legacy fork to use its
--                    options-table http.get; false for stock CC:Tweaked
--   tts.apiKey     sent as X-Api-Key when the server has AUTH_TOKEN set

local tts = require "tts"

local endpoint = settings.get("tts.endpoint")
if not endpoint or endpoint == "" then endpoint = "http://localhost:8080/say" end
tts.endpoint = endpoint

local text = table.concat({ ... }, " ")
if text == "" then print("Usage: speak <text>") return end

local speaker = peripheral.find("speaker")
if not speaker then printError("No speaker attached") return end

local opts = {
  format = settings.get("tts.format") or "dfpwm",
  lang = settings.get("tts.lang") or "en",
  voice = settings.get("tts.voice"),
  speed = settings.get("tts.speed"),
  sentence_silence = settings.get("tts.sentenceSilence")
    or settings.get("tts.sentence_silence"),
  speaker = settings.get("tts.speaker"),
  volume = settings.get("tts.volume"),
  timeout = settings.get("tts.timeout"),
  http_options = settings.get("tts.httpOptions"),
}
local apiKey = settings.get("tts.apiKey")
if apiKey and apiKey ~= "" then
  opts.headers = { ["X-Api-Key"] = apiKey }
end

local pipeline = settings.get("tts.pipeline")
if pipeline == nil then pipeline = true end

local ok, err
if pipeline then
  ok, err = tts.speak_sentences(speaker, text, opts)
else
  ok, err = tts.speak(speaker, text, opts)
end
if not ok then printError("TTS failed: " .. tostring(err)) end
