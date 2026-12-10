-- Usage: speak "Hello world"
--
-- Optional settings:
--   tts.endpoint   server URL (default http://localhost:8080/say)
--   tts.format     dfpwm (default), pcm_u8, or pcm_s8
--   tts.lang       language key (default en)
--   tts.voice      voice id within the language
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
  volume = settings.get("tts.volume"),
  timeout = settings.get("tts.timeout"),
  http_options = settings.get("tts.httpOptions"),
}
local apiKey = settings.get("tts.apiKey")
if apiKey and apiKey ~= "" then
  opts.headers = { ["X-Api-Key"] = apiKey }
end

local ok, err = tts.speak(speaker, text, opts)
if not ok then printError("TTS failed: " .. tostring(err)) end
