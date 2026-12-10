-- Run from the repo root: fengari test/lua/tts_test.lua
-- Fengari is a Lua 5.3 VM in JavaScript; the client itself is Lua 5.1/5.3
-- compatible and CC's APIs are stubbed below.

local tests = {}
local function test(name, fn)
  tests[#tests + 1] = { name = name, fn = fn }
end

local function eq(actual, expected, message)
  if actual ~= expected then
    error((message or "values differ") .. ": expected " .. tostring(expected) .. ", got " .. tostring(actual), 2)
  end
end

local function contains(value, needle, message)
  if not tostring(value):find(needle, 1, true) then
    error((message or "substring missing") .. ": " .. tostring(needle) .. " not in " .. tostring(value), 2)
  end
end

local state = {
  calls = {},
  samples = {},
  chunk_sizes = {},
  play_attempts = 0,
  play_failures = 0,
  dfpwm_mode = "table",
  next_chunks = { "abc" },
  next_code = 200,
  next_error_body = "",
  next_error = nil,
  next_response = nil,
  closed = false,
  volume = nil,
  dfpwm_fail = false,
}

local function make_handle(chunks, code, body)
  local index = 0
  return {
    read = function(_size)
      index = index + 1
      return chunks[index]
    end,
    close = function()
      state.closed = true
    end,
    getResponseCode = function()
      return code or 200
    end,
    readAll = function()
      return body or ""
    end,
  }
end

local function http_get(first, headers, binary)
  local url
  local opts
  if type(first) == "table" then
    url = first.url
    opts = first
  else
    url = first
    opts = { headers = headers, binary = binary }
  end

  state.calls[#state.calls + 1] = { url = url, opts = opts }
  if state.next_error then
    return nil, state.next_error, state.next_response
  end
  return make_handle(state.next_chunks, state.next_code, state.next_error_body)
end

local http_stub = { get = http_get }

package.preload["cc.audio.dfpwm"] = function()
  return {
    make_decoder = function()
      return function(input)
        if state.dfpwm_fail then error("decoder boom") end
        if state.dfpwm_mode == "table" then
          if type(input) ~= "table" then
            error("bad argument #1 (table expected, got " .. type(input) .. ")", 2)
          end
        else
          if type(input) ~= "string" then
            error("bad argument #1 (string expected, got " .. type(input) .. ")", 2)
          end
        end
        return { 10, 20, 30 }
      end
    end,
  }
end

local function make_speaker()
  return {
    playAudio = function(samples, volume)
      state.play_attempts = state.play_attempts + 1
      if state.play_failures > 0 then
        state.play_failures = state.play_failures - 1
        return false
      end
      state.chunk_sizes[#state.chunk_sizes + 1] = #samples
      for index = 1, #samples do
        state.samples[#state.samples + 1] = samples[index]
      end
      if volume ~= nil then state.volume = volume end
      return true
    end,
  }
end

local default_pull_event = function()
  return "speaker_audio_empty"
end

os.startTimer = function(_seconds)
  return 1
end
os.cancelTimer = function(_timer)
end
os.pullEvent = default_pull_event
_G.http = http_stub

local tts = dofile("cc/tts.lua")

local function reset()
  state.calls = {}
  state.samples = {}
  state.chunk_sizes = {}
  state.play_attempts = 0
  state.play_failures = 0
  state.dfpwm_mode = "table"
  state.next_chunks = { "abc" }
  state.next_code = 200
  state.next_error_body = ""
  state.next_error = nil
  state.next_response = nil
  state.closed = false
  state.volume = nil
  state.dfpwm_fail = false
  _G.http = http_stub
  os.pullEvent = default_pull_event
  tts.endpoint = "http://test/say"
  tts.timeout = 60
  tts.http_options = false
  tts.play_chunk_samples = 4096
  tts.play_inter_chunk_sleep = nil
end

test("builds and encodes a request URL", function()
  local url = tts.url("hello world", {
    endpoint = "http://x/say",
    lang = "en",
    voice = "a b",
    format = "dfpwm",
    speed = 0.5,
    sentence_silence = 0.2,
    speaker = "bob",
  })
  contains(url, "text=hello%20world")
  contains(url, "lang=en")
  contains(url, "format=dfpwm")
  contains(url, "voice=a%20b")
  contains(url, "speed=0.5")
  contains(url, "sentence_silence=0.2")
  contains(url, "speaker=bob")
end)

test("converts pcm_u8 and pcm_s8 samples", function()
  local u = tts.pcm_samples(string.char(0, 128, 255), "pcm_u8")
  eq(u[1], -128)
  eq(u[2], 0)
  eq(u[3], 127)

  local s = tts.pcm_samples(string.char(0, 128, 255), "pcm_s8")
  eq(s[1], 0)
  eq(s[2], -128)
  eq(s[3], -1)
end)

test("speaks dfpwm with the fork decoder", function()
  local ok, err = tts.speak(make_speaker(), "hi")
  eq(ok, true)
  eq(err, nil)
  eq(#state.samples, 3)
  eq(state.samples[1], 10)
  eq(#state.calls, 1)
  contains(state.calls[1].url, "text=hi")
  eq(state.calls[1].opts.binary, true)
  eq(state.closed, true)
end)

test("falls back to the stock string decoder", function()
  state.dfpwm_mode = "string"
  local ok = tts.speak(make_speaker(), "hi")
  eq(ok, true)
  eq(state.samples[1], 10)
end)

test("speaks pcm_u8", function()
  state.next_chunks = { string.char(0, 128, 255) }
  local ok = tts.speak(make_speaker(), "hi", { format = "pcm_u8", volume = 2 })
  eq(ok, true)
  eq(state.samples[1], -128)
  eq(state.samples[2], 0)
  eq(state.samples[3], 127)
  eq(state.volume, 2)
  contains(state.calls[1].url, "format=pcm_u8")
end)

test("speaks pcm_s8", function()
  state.next_chunks = { string.char(0, 128, 255) }
  local ok = tts.speak(make_speaker(), "hi", { format = "pcm_s8" })
  eq(ok, true)
  eq(state.samples[1], 0)
  eq(state.samples[2], -128)
  eq(state.samples[3], -1)
end)

test("passes headers and timeout through the fork options table", function()
  tts.http_options = true
  local ok = tts.speak(make_speaker(), "hi", {
    headers = { ["X-Api-Key"] = "secret" },
    timeout = 7,
  })
  eq(ok, true)
  local call = state.calls[1]
  eq(call.opts.timeout, 7)
  eq(call.opts.headers["X-Api-Key"], "secret")
end)

test("uses positional http.get by default for stock CC", function()
  local ok = tts.speak(make_speaker(), "hi", {
    headers = { ["X-Api-Key"] = "secret" },
  })
  eq(ok, true)
  eq(#state.calls, 1)
  local call = state.calls[1]
  eq(call.url, "http://test/say?text=hi&lang=en&format=dfpwm")
  eq(call.opts.headers["X-Api-Key"], "secret")
  eq(call.opts.binary, true)
  eq(call.opts.timeout, nil)
end)

test("returns the error body on fork non-2xx", function()
  state.next_error = "404 Not Found"
  state.next_response = {
    readAll = function()
      return "no voice for xx; available: en_US-amy-low"
    end,
    close = function()
      state.closed = true
    end,
  }
  local ok, err = tts.speak(make_speaker(), "hi")
  eq(ok, nil)
  contains(err, "no voice for xx")
  eq(state.closed, true)
end)

test("returns HTTP status and body on stock non-2xx", function()
  state.next_code = 404
  state.next_error_body = "no voice for xx"
  local ok, err = tts.speak(make_speaker(), "hi")
  eq(ok, nil)
  contains(err, "HTTP 404")
  contains(err, "no voice for xx")
  eq(state.closed, true)
end)

test("rejects a zero-byte response", function()
  state.next_chunks = {}
  local ok, err = tts.speak(make_speaker(), "hi")
  eq(ok, nil)
  contains(err, "no audio")
end)

test("rejects an invalid volume before requesting", function()
  local ok, err = tts.speak(make_speaker(), "hi", { volume = 4 })
  eq(ok, nil)
  contains(err, "volume")
  eq(#state.calls, 0)
end)

test("splits large sample buffers into playAudio chunks", function()
  tts.play_chunk_samples = 2
  local ok = tts.speak(make_speaker(), "hi")
  eq(ok, true)
  eq(#state.chunk_sizes, 2)
  eq(state.chunk_sizes[1], 2)
  eq(state.chunk_sizes[2], 1)
end)

test("waits for speaker_audio_empty and retries", function()
  state.play_failures = 1
  local ok = tts.speak(make_speaker(), "hi")
  eq(ok, true)
  eq(state.play_attempts, 2)
  eq(#state.chunk_sizes, 1)
end)

test("times out when the speaker never drains", function()
  state.play_failures = 5
  os.pullEvent = function()
    return "timer", 1
  end
  local ok, err = tts.speak(make_speaker(), "hi")
  eq(ok, nil)
  contains(err, "did not consume")
end)

test("rejects an unsupported format", function()
  local ok, err = tts.speak(make_speaker(), "hi", { format = "wav" })
  eq(ok, nil)
  contains(err, "unsupported format")
  eq(#state.calls, 0)
end)

test("rejects a missing endpoint", function()
  tts.endpoint = nil
  local ok, err = tts.speak(make_speaker(), "hi")
  eq(ok, nil)
  contains(err, "set tts.endpoint")
end)

test("rejects an invalid speaker or response handle", function()
  local ok, err = tts.stream({}, make_handle({ "abc" }), { format = "dfpwm" })
  eq(ok, nil)
  contains(err, "playAudio")

  local ok2, err2 = tts.stream(make_speaker(), {}, { format = "dfpwm" })
  eq(ok2, nil)
  contains(err2, "handle")
end)

test("returns a speaker error instead of crashing", function()
  local speaker = {
    playAudio = function()
      error("speaker boom")
    end,
  }
  local ok, err = tts.speak(speaker, "hi")
  eq(ok, nil)
  contains(err, "speaker boom")
end)

test("reports a decoder error", function()
  state.dfpwm_fail = true
  local ok, err = tts.speak(make_speaker(), "hi")
  eq(ok, nil)
  contains(err, "decoder boom")
end)

test("rejects when HTTP is disabled", function()
  _G.http = nil
  local ok, err = tts.speak(make_speaker(), "hi")
  eq(ok, nil)
  contains(err, "HTTP API is disabled")
end)

test("splits text into sentences", function()
  local sentences = tts.split_sentences("Hello world. How are you? Fine!")
  eq(#sentences, 3)
  eq(sentences[1], "Hello world.")
  eq(sentences[2], "How are you?")
  eq(sentences[3], "Fine!")

  eq(#tts.split_sentences("   "), 0)
  eq(#tts.split_sentences("Hello"), 1)

  local two = tts.split_sentences("Hi!  Bye?")
  eq(#two, 2)
  eq(two[1], "Hi!")
  eq(two[2], "Bye?")
end)

test("speaks sentences as separate requests", function()
  local ok = tts.speak_sentences(make_speaker(), "Hi. Bye.")
  eq(ok, true)
  eq(#state.calls, 2)
  contains(state.calls[1].url, "text=Hi.")
  contains(state.calls[2].url, "text=Bye.")
  eq(#state.samples, 6)
end)

test("a single sentence uses one request", function()
  local ok = tts.speak_sentences(make_speaker(), "Hello")
  eq(ok, true)
  eq(#state.calls, 1)
  eq(#state.samples, 3)
end)

test("returns a sentence-indexed playback error", function()
  local calls = 0
  local speaker = {
    playAudio = function()
      calls = calls + 1
      if calls == 2 then error("second boom") end
      return true
    end,
  }
  local ok, err = tts.speak_sentences(speaker, "Hi. Bye.")
  eq(ok, nil)
  contains(err, "sentence 2/2")
  contains(err, "second boom")
end)

local failed = 0
for _, item in ipairs(tests) do
  reset()
  local ok, err = pcall(item.fn)
  if ok then
    print("ok - " .. item.name)
  else
    failed = failed + 1
    print("not ok - " .. item.name .. ": " .. tostring(err))
  end
end

if failed > 0 then
  error(("%d Lua test(s) failed"):format(failed))
end
print(("%d Lua tests passed"):format(#tests))
