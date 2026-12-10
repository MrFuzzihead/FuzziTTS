# FuzziTTS

A self-hosted **text-to-speech bridge** that lets ComputerCraft / CC:Tweaked
speakers talk. It wraps [Piper](https://github.com/rhasspy/piper) (a free,
offline, neural TTS engine) behind a tiny HTTP service that returns audio in a
format the in-game speaker can play directly.

> **TL;DR** — Run the service, whitelist its host in your CC config, then in Lua:
> ```lua
> local tts = require "tts"
> tts.endpoint = "http://localhost:8080/say"
> tts.speak(peripheral.find("speaker"), "Hello from ComputerCraft")
> ```

---

## Why this exists

CC:Tweaked speakers can only ingest **raw 8-bit PCM** (48 kHz, mono) or
**DFPWM** — there is no in-game MP3/Opus/WAV decoder. This service sits between
the in-game computer and Piper to **synthesize → resample → re-encode** into a
speaker-ready stream.

```
┌────────────┐   HTTP GET    ┌──────────────────────────────┐
│ CC computer│ ────────────▶ │  FuzziTTS service            │
│  (Lua)     │   /say?text=  │                              │
│            │               │   piper  → raw s16le PCM     │
│  speaker.  │ ◀──────────── │   ffmpeg → 48 kHz mono       │
│  playAudio │  raw bytes    │           → dfpwm / pcm_*    │
└────────────┘               └──────────────────────────────┘
```

## Repository layout

| Path                 | Purpose                                                            |
|----------------------|--------------------------------------------------------------------|
| `server.js`          | Bootstrap: validated config, HTTP server, graceful shutdown.       |
| `src/`               | Voice registry, Piper worker/queue, ffmpeg transcoder, routes.     |
| `test/`              | Node server tests and Lua client tests (Fengari).                   |
| `test-support/`      | Fake Piper/ffmpeg child processes and shared test helpers.         |
| `.github/workflows/` | CI: Node + Lua tests, plus a Docker image smoke test.               |
| `package.json`       | Node project manifest / dependencies.                              |
| `Dockerfile`         | Container image bundling Node, ffmpeg, Piper, and a default voice. |
| `docker-compose.yml` | One-command build/run with healthcheck and optional model volume.  |
| `cc/tts.lua`         | Installable ComputerCraft client library.                          |
| `cc/speak.lua`       | Optional `speak <text>` CLI program for in-game use.               |
| `PIPER_TTS_CC.md`    | Full design spec, HTTP contract, and reference details.            |

## Quick start

### Docker (easiest)

```bash
docker build -t fuzzitts .
docker run --rm -p 8080:8080 fuzzitts
curl "http://localhost:8080/say?text=hello%20world&format=dfpwm" --output hello.dfpwm
```

### Docker Compose

```bash
docker compose up -d --build      # builds, runs detached, restarts on failure
docker compose logs -f            # follow logs
docker compose down               # stop and remove
```

Compose works out of the box with the voice baked into the image. To manage
voices from the host, uncomment the `volumes:` bind mount in
`docker-compose.yml` (and populate `./models` first — see the comments there).
To publish on a different host port, set `HOST_PORT` (the container always
listens on `8080`), e.g. `HOST_PORT=8085 docker compose up -d`; use that port in
the URLs below. Copy `.env.example` to `.env` to override `MAX_TEXT`,
concurrency/queue limits, timeouts, `PREWARM`, and `DEFAULT_VOICE`.

### Local

```bash
# 1. ffmpeg (>= 5.1 for the native dfpwm encoder)
#    Windows: winget install Gyan.FFmpeg
#    macOS:   brew install ffmpeg
#    Debian:  sudo apt-get install -y ffmpeg

# 2. Piper
pip install piper-tts

# 3. A voice (model + its .onnx.json config) into ./models.
#    Use piper's own downloader — a raw curl from Hugging Face returns an
#    LFS pointer, not the real model, and piper then can't load it.
python -m piper.download_voices en_US-amy-low --download-dir models

# 4. Start
npm install
npm start
```

## HTTP contract

|                     |                                                                 |
|---------------------|-----------------------------------------------------------------|
| `GET /say?text=...` | Synthesize text. Optional `lang`, `voice`, `format`.            |
| `POST /say`         | Synthesize from a JSON object (`{ "text": ... }`) or a `text/plain` body. Query parameters also work; body fields win. |
| `GET /voices`       | JSON list of installed voices, sample rates, and speakers.       |
| `GET /healthz`      | Readiness probe. `200` when the default voice is usable; `503` when it is missing or the prewarmed worker could not start. Never requires auth. |
| `GET /info`         | JSON: supported formats, limits, cache stats, and installed voices. |
| `GET /metrics`      | Prometheus text metrics. Requires auth when `AUTH_TOKEN` is set. |

`format` is one of `dfpwm` (default), `pcm_u8`, or `pcm_s8`. All output is
48 kHz mono. Responses include `X-Voice`, `X-Format`, `X-Sample-Rate`,
`X-Text-Length`, and `X-Cache` (`MISS`, `HIT`, `SHARED`, or `BYPASS`).

Optional synthesis parameters work in the query string or the JSON body:
`speed` (`0.5`–`2.0`; values above `1` are faster and are passed to Piper as
`length_scale = 1/speed`), `sentence_silence` (`0`–`2` seconds), and `speaker`
(an id or a name listed by `GET /voices`). JSON accepts `sentenceSilence` as
well. The resolved parameters are part of the cache key.

```bash
# POST accepts JSON with the same parameters as the query string.
curl -X POST http://localhost:8080/say \
  -H 'content-type: application/json' \
  -d '{"text":"hello","voice":"ryan"}' --output hello.dfpwm

# Plain text is also accepted.
curl -X POST http://localhost:8080/say \
  -H 'content-type: text/plain' \
  --data 'hello' --output hello.dfpwm

# Slow it down slightly and use a named speaker on a multi-speaker voice.
curl "http://localhost:8080/say?text=hello&speed=0.9&sentence_silence=0.15&speaker=bob" \
  --output hello.dfpwm
```

Completed responses are cached by `(voice, format, text)`. Identical requests
already in flight share one synthesis (`X-Cache: SHARED`); later identical
requests are served from memory (`X-Cache: HIT`). Set `CACHE=0` to disable.

`MAX_TEXT` is enforced, not silently truncated: an oversized request gets
`413 text too long`. Other failures use a short plain-text body and a status
code the client can act on:

| Status | Meaning |
|--------|---------|
| `400`  | Missing/blank text, bad format, bad parameter, malformed JSON. |
| `401`  | Missing or invalid `AUTH_TOKEN` credentials. |
| `404`  | Unknown language or voice. |
| `413`  | Text exceeds `MAX_TEXT`, or the request body is too large. |
| `429`  | Per-IP rate limit exceeded; honor `Retry-After`. |
| `502`  | Piper or ffmpeg failed before/while producing audio. |
| `503`  | Voice not installed, queue full, queue timeout, or shutting down. |
| `504`  | Synthesis exceeded `SYNTH_TIMEOUT_MS`. |

Voice lookup accepts a full id (`en_US-amy-low`), `lang/voice` (`en/ryan`),
`lang_REGION/voice` (`en_US/amy`), a language or region (`en`, `en_US`), or a
unique bare name (`amy`). An explicit `lang` prevents a cross-language
fallback: `?lang=de&voice=amy` is a `404`, not English audio. Installed voices
are discovered from the model directory at startup; `GET /voices` lists them.

### Security and observability

- `AUTH_TOKEN` enables bearer/`X-Api-Key` auth for every route except
  `/healthz`. `GET /healthz` stays open so Docker healthchecks work.
- `RATE_LIMIT_RPM` and `RATE_LIMIT_BURST` enable a per-IP token bucket for
  `/say`; rejected requests get `429` with `Retry-After`. `0` disables it.
  Sentence pipelining sends one `/say` request per sentence, so size the limit
  accordingly.
- `TRUST_PROXY=1` uses `X-Forwarded-For` for `req.ip`; only enable it behind a
  trusted reverse proxy.
- `GET /metrics` returns Prometheus text: request/status/cache counters,
  duration summary, queue depth, worker/cache gauges, and auth/rate-limit
  counters.
- Every response carries `X-Request-Id` (an incoming valid id is echoed).
  With `LOG_REQUESTS=1`, each `/say` completion logs method, status, duration,
  request id, and client IP — never the text.

See [`PIPER_TTS_CC.md`](./PIPER_TTS_CC.md) for the design details and
troubleshooting.

## In-game setup

> The mod already ships `cc.audio.tts`; prefer it on current installs.
> `cc/tts.lua` is a standalone fallback for older computers.
>
> If you enable `AUTH_TOKEN`, the client must send `Authorization: Bearer` or
> `X-Api-Key`. The standalone `cc/tts.lua` accepts `opts.headers` (and
> `speak.lua` reads `tts.apiKey`); the mod's `cc.audio.tts` needs its own
> header option if you use it directly. The mod module also still uses
> `pcall` around yielding HTTP/playback calls, which LuaJ 2.x cannot do.

1. **Whitelist the host** in the mod config `http_whitelist` (e.g. `localhost`).
2. Install the client onto a computer:
   ```
   wget <raw-url>/cc/tts.lua tts.lua
   ```
3. Speak:
   ```lua
   local tts = require "tts"
   tts.endpoint = "http://localhost:8080/say"
   local speaker = peripheral.find("speaker")
   assert(tts.speak(speaker, "Reactor temperature nominal", { voice = "ryan" }))
   ```

## Client settings

The in-game `speak` program reads these from the ComputerCraft `settings` API.
All are optional.

```lua
settings.set("tts.endpoint", "http://localhost:8080/say")
settings.set("tts.apiKey", "optional-token")   -- sent as X-Api-Key
settings.set("tts.format", "dfpwm")            -- dfpwm, pcm_u8, pcm_s8
settings.set("tts.lang", "en")
settings.set("tts.voice", "ryan")
settings.set("tts.speed", 1.0)              -- 0.5..2; >1 faster
settings.set("tts.sentenceSilence", 0.15)   -- 0..2 seconds
settings.set("tts.speaker", "bob")          -- id or name
settings.set("tts.pipeline", true)          -- one request per sentence
settings.set("tts.volume", 2)
-- Computercraft-Legacy fork only: opt into the options-table timeout.
-- settings.set("tts.httpOptions", true)
settings.set("tts.timeout", 60)
settings.save()
```

The client library also supports `opts.headers`, `opts.timeout`,
`opts.http_options`, `opts.speed`, `opts.sentence_silence`, `opts.speaker`,
`opts.volume`, `opts.chunk_size`, `opts.play_chunk_samples`, and
`opts.play_inter_chunk_sleep`. It splits
decoded audio into `play_chunk_samples` (default 4096) slices to smooth
playback, handles both the fork's table-based and stock CC:Tweaked's
string-based DFPWM decoders, and surfaces HTTP error bodies instead of playing
them as audio.

`opts.timeout` is honored only when `http_options`/`tts.httpOptions` is enabled.
The Computercraft-Legacy fork's `http.get` accepts an options table; stock
CC:Tweaked uses its configured `http_timeout` (30 s by default). The client
deliberately avoids `pcall` around `http.get` and playback because LuaJ 2.x
cannot yield across `pcall`.

## Configuration

| Env var                 | Default    | Meaning |
|-------------------------|------------|---------|
| `HOST`              | `0.0.0.0`  | Bind address. Use `127.0.0.1` to restrict to the host. |
| `PORT`              | `8080`     | HTTP listen port. |
| `PIPER_BIN`         | `piper`    | Piper executable. |
| `FFMPEG_BIN`        | `ffmpeg`   | ffmpeg executable. |
| `PIPER_MODEL_DIR`   | `./models` | Where `.onnx` models and their `.onnx.json` configs live. |
| `MAX_TEXT`          | `1000`     | Max characters per request; longer gets `413`. |
| `MAX_CONCURRENCY`   | `1`        | Utterances synthesized in parallel. Each holds a model in RAM. |
| `MAX_QUEUE`         | `32`       | Waiting requests before `503`. |
| `QUEUE_TIMEOUT_MS`  | `30000`    | Max wait in the queue. |
| `SYNTH_TIMEOUT_MS`  | `120000`   | Total request deadline (queue + synth + streaming). |
| `PREWARM`           | `1`        | Keep a warm default-voice worker. Set `0` to save RAM. |
| `DEFAULT_VOICE`     | `en`       | Voice alias prewarmed and checked by `/healthz`. |
| `CACHE`             | `1`        | Cache completed responses by voice/format/text. |
| `CACHE_MAX_BYTES`   | `33554432` | Total cache size in bytes. |
| `CACHE_MAX_ENTRY_BYTES` | `8388608` | Largest clip that will be cached; larger clips still stream. |
| `CACHE_TTL_MS`      | `3600000`  | Cache entry lifetime. |
| `AUTH_TOKEN`        | *(empty)*  | Enables bearer/`X-Api-Key` auth except on `/healthz`. |
| `TRUST_PROXY`       | `0`        | Use `X-Forwarded-For` for `req.ip` behind a trusted proxy. |
| `RATE_LIMIT_RPM`    | `0`        | Per-IP `/say` refill rate; `0` disables rate limiting. |
| `RATE_LIMIT_BURST`  | `10`       | Per-IP bucket capacity when rate limiting is enabled. |
| `LOG_REQUESTS`      | `1`        | Log one line per `/say` completion. |

Each installed voice needs both `<voice>.onnx` and `<voice>.onnx.json`. The
service reads the sample rate from the config, discovers models in
`PIPER_MODEL_DIR` at startup, and marks a voice unavailable if either file is
missing. The default `en` alias is pinned in `DEFAULT_VOICE_FILES`
(`src/voices.js`); if that voice is missing, the registry falls back to another
installed voice for the same language/region. The registry derives
`lang/name`, region, full-id, and unique bare-name aliases from the filename.

> `PREWARM=1` keeps one extra model loaded so the first request skips the
> model-load wait. On a memory-constrained host, set `PREWARM=0`.

## Development

```bash
npm install
npm test          # Node server tests + Lua client tests
npm run test:node
npm run test:lua  # uses Fengari; no system Lua needed
```

CI runs `npm test` on Node 22 (`.github/workflows/test.yml`) and a Docker
image build + `/healthz` smoke test (`.github/workflows/docker.yml`).

The Node suite uses fake `piper`/`ffmpeg` child processes, so it does not need
voice models or ffmpeg installed. It covers sequential and concurrent requests,
voice resolution and discovery, `GET`/`POST` input handling, cache hits and
single-flight coalescing, validation, rate limiting/auth, metrics, request ids,
queue/timeout behavior, aborts, health, and a small sequential/concurrent
performance check.

The Lua suite runs `cc/tts.lua` under Fengari (a Lua VM in JavaScript, installed
as a dev dependency) with stubs for `http`, `speaker`, and `cc.audio.dfpwm`.
It covers URL encoding, PCM conversion, fork/stock DFPWM decoders, headers and
timeouts, HTTP error bodies, zero-byte responses, volume validation, chunked
playback, sentence splitting/playback, backpressure, and HTTP being disabled.

## License

MIT — see [`LICENSE`](./LICENSE). Note that Piper voice models carry their own
licenses (mostly permissive, some non-commercial); check each model card on
Hugging Face before redistributing.

