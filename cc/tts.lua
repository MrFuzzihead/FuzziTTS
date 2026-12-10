-- tts.lua — speak text through a ComputerCraft speaker via a piper-tts-cc server.
--
-- Options for tts.speak(speaker, text, opts):
--   endpoint, lang, voice, format, speed, sentence_silence, speaker,
--   headers (table), timeout (seconds, fork http.get only),
--   volume (0..3), chunk_size (bytes per HTTP read),
--   play_chunk_samples (samples per playAudio call),
--   play_inter_chunk_sleep (seconds between playAudio calls).

local MAX_SAMPLES = 128 * 1024
local DFPWM_CHUNK = 16 * 1024
local DEFAULT_PLAY_CHUNK = 4096
local DEFAULT_TIMEOUT = 60
local SPEAKER_WAIT = 5
local SUPPORTED = { dfpwm = true, pcm_u8 = true, pcm_s8 = true }

local tts = {
  endpoint = nil,
  -- Per-request timeout in seconds. Only used when http_options is enabled
  -- (the Computercraft-Legacy fork's http.get supports an options table).
  timeout = DEFAULT_TIMEOUT,
  -- The fork's http.get accepts { url, headers, binary, timeout }. Stock
  -- CC:Tweaked accepts only (url, headers, binary). Leave false for stock
  -- compatibility; set true on the fork to get an explicit request timeout.
  http_options = false,
  -- Smaller playAudio buffers smooth playback and reduce per-call table cost.
  play_chunk_samples = DEFAULT_PLAY_CHUNK,
  play_inter_chunk_sleep = nil,
}

local function url_encode(s)
  return (s:gsub("[^%w%-_%.~]", function(c) return string.format("%%%02X", c:byte()) end))
end

local function append(url, k, v)
  return url .. (url:find("?", 1, true) and "&" or "?") .. k .. "=" .. url_encode(v)
end

function tts.url(text, opts)
  opts = opts or {}
  local endpoint = opts.endpoint or tts.endpoint
  assert(type(endpoint) == "string" and endpoint ~= "", "set tts.endpoint or opts.endpoint")
  local format = opts.format or "dfpwm"
  assert(SUPPORTED[format], "unsupported format " .. tostring(format))
  local url = append(endpoint, "text", text)
  url = append(url, "lang", opts.lang or "en")
  url = append(url, "format", format)
  if opts.voice then url = append(url, "voice", opts.voice) end
  if opts.speed then url = append(url, "speed", tostring(opts.speed)) end
  if opts.sentence_silence then
    url = append(url, "sentence_silence", tostring(opts.sentence_silence))
  end
  if opts.speaker then url = append(url, "speaker", tostring(opts.speaker)) end
  return url
end

local function pcm_samples(str, format)
  local out = {}
  if format == "pcm_u8" then
    for i = 1, #str do out[i] = str:byte(i) - 128 end
  else -- pcm_s8
    for i = 1, #str do
      local b = str:byte(i)
      out[i] = b < 128 and b or b - 256
    end
  end
  return out
end

-- Require cc.audio.dfpwm lazily so PCM-only clients work on older builds that
-- do not ship the module.
local dfpwm_module
local function get_dfpwm()
  if not dfpwm_module then
    local ok, module = pcall(require, "cc.audio.dfpwm")
    if not ok then return nil, module end
    dfpwm_module = module
  end
  return dfpwm_module
end

-- The Computercraft-Legacy fork's decoder takes a table of byte values; stock
-- CC:Tweaked takes a string. Try the fork form, then fall back.
local function decode_dfpwm(decoder, chunk)
  local bytes = { string.byte(chunk, 1, #chunk) }
  local ok, samples = pcall(decoder, bytes)
  if ok then return samples end
  local ok2, samples2 = pcall(decoder, chunk)
  if ok2 then return samples2 end
  return nil, samples2
end

-- Wait for the speaker to accept more audio, with a bound so a detached or
-- stuck speaker cannot wedge the program forever.
local function wait_for_speaker()
  local timer = os.startTimer(SPEAKER_WAIT)
  while true do
    local event, param = os.pullEvent()
    if event == "speaker_audio_empty" then
      pcall(os.cancelTimer, timer)
      return true
    elseif event == "timer" and param == timer then
      return false
    elseif event == "terminate" then
      error("Terminated", 0)
    end
  end
end

local function play_audio(speaker, samples, volume)
  while true do
    local ok, accepted = pcall(speaker.playAudio, samples, volume)
    if not ok then return nil, accepted end
    if accepted then return true end
    if not wait_for_speaker() then return nil, "speaker did not consume audio" end
  end
end

local function play_samples(speaker, samples, volume, chunk_size)
  chunk_size = chunk_size or tts.play_chunk_samples
  if not chunk_size or chunk_size <= 0 or #samples <= chunk_size then
    return play_audio(speaker, samples, volume)
  end
  local index = 1
  while index <= #samples do
    local last = math.min(index + chunk_size - 1, #samples)
    local slice = {}
    for i = index, last do slice[#slice + 1] = samples[i] end
    local ok, err = play_audio(speaker, slice, volume)
    if not ok then return nil, err end
    index = last + 1
  end
  return true
end

function tts.stream(speaker, handle, opts)
  opts = opts or {}
  if type(speaker) ~= "table" or type(speaker.playAudio) ~= "function" then
    return nil, "speaker does not support playAudio"
  end
  if type(handle) ~= "table" or type(handle.read) ~= "function" then
    return nil, "invalid HTTP response handle"
  end
  local format = opts.format or "dfpwm"
  if not SUPPORTED[format] then
    return nil, "unsupported format " .. tostring(format)
  end
  local volume = opts.volume
  if volume ~= nil and (type(volume) ~= "number" or volume < 0 or volume > 3) then
    return nil, "volume must be a number between 0 and 3"
  end

  local read_size, decoder
  if format == "dfpwm" then
    local module, err = get_dfpwm()
    if not module then return nil, err end
    read_size = math.max(1, math.min(opts.chunk_size or DFPWM_CHUNK, DFPWM_CHUNK))
    decoder = module.make_decoder()
  else
    read_size = math.max(1, math.min(opts.chunk_size or MAX_SAMPLES, MAX_SAMPLES))
  end

  local total_bytes = 0
  while true do
    local ok_read, chunk = pcall(function() return handle.read(read_size) end)
    if not ok_read then return nil, chunk end
    if not chunk or #chunk == 0 then break end
    total_bytes = total_bytes + #chunk
    local samples
    if format == "dfpwm" then
      local err
      samples, err = decode_dfpwm(decoder, chunk)
      if not samples then return nil, err end
    else
      samples = pcm_samples(chunk, format)
    end
    local ok, err = play_samples(speaker, samples, volume, opts.play_chunk_samples)
    if not ok then return nil, err end
    local sleep_for = opts.play_inter_chunk_sleep or tts.play_inter_chunk_sleep
    if sleep_for and sleep_for > 0 then os.sleep(sleep_for) end
  end

  if total_bytes == 0 then
    return nil, "server returned no audio"
  end
  return true
end

local function read_response_body(response)
  if not response then return nil end
  local ok, body = pcall(function() return response.readAll() end)
  pcall(function() response.close() end)
  if ok and type(body) == "string" and #body > 0 then return body end
  return nil
end

local function http_get(url, opts)
  local headers = opts.headers
  local use_options = opts.http_options
  if use_options == nil then use_options = tts.http_options end
  if use_options then
    -- Computercraft-Legacy extension. Do not wrap this in pcall: http.get
    -- yields, and LuaJ 2.x cannot yield across pcall.
    return http.get({
      url = url,
      headers = headers,
      binary = true,
      timeout = opts.timeout or tts.timeout,
    })
  end
  return http.get(url, headers, true)
end

function tts.speak(speaker, text, opts)
  opts = opts or {}
  if not http then return nil, "HTTP API is disabled" end
  local volume = opts.volume
  if volume ~= nil and (type(volume) ~= "number" or volume < 0 or volume > 3) then
    return nil, "volume must be a number between 0 and 3"
  end

  local ok_url, url = pcall(tts.url, text, opts)
  if not ok_url then return nil, url end

  -- http.get yields, so it must not be called through pcall on LuaJ 2.x.
  local handle, err, response = http_get(url, opts)
  if not handle then
    return nil, read_response_body(response) or err or "request failed"
  end

  local code = 200
  if handle.getResponseCode then
    local ok, value = pcall(handle.getResponseCode)
    if ok and type(value) == "number" then code = value end
  end
  if code >= 400 then
    local body = "request failed"
    local ok, value = pcall(function() return handle.readAll() end)
    if ok and type(value) == "string" and #value > 0 then body = value end
    pcall(function() handle.close() end)
    return nil, ("HTTP %d: %s"):format(code, body)
  end

  -- stream yields on speaker backpressure, so it is also called outside pcall.
  local result, info = tts.stream(speaker, handle, opts)
  pcall(function() handle.close() end)
  if not result then return nil, info end
  return true
end

-- Split text into sentence-sized requests. This is deliberately simple:
-- punctuation followed by whitespace ends a sentence, so abbreviations may
-- split. Good enough for announcements and status messages.
local function split_sentences(text)
  text = tostring(text)
  local sentences = {}
  local start = 1
  while start <= #text do
    local s, e = text:find("[%.!?]+%s+", start)
    if not s then
      local tail = text:sub(start):match("^%s*(.-)%s*$")
      if tail ~= "" then sentences[#sentences + 1] = tail end
      break
    end
    local piece = text:sub(start, e):match("^%s*(.-)%s*$")
    if piece ~= "" then sentences[#sentences + 1] = piece end
    start = e + 1
  end
  return sentences
end

-- Speak sentence by sentence. Each tts.speak queues its clip and returns, so
-- the next HTTP request overlaps the speaker draining the previous sentence.
function tts.speak_sentences(speaker, text, opts)
  local sentences = split_sentences(text)
  if #sentences == 0 then return nil, "missing text" end
  if #sentences == 1 then return tts.speak(speaker, sentences[1], opts) end
  for index = 1, #sentences do
    local ok, err = tts.speak(speaker, sentences[index], opts)
    if not ok then
      return nil, ("sentence %d/%d: %s"):format(index, #sentences, tostring(err))
    end
  end
  return true
end

tts.pcm_samples = pcm_samples
tts.split_sentences = split_sentences

return tts
