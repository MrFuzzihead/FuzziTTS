FROM node:22-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates python3 python3-pip \
 && pip3 install --no-cache-dir --break-system-packages piper-tts==1.9.0 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Default voice (model + config). Use piper's own downloader so the files land
# with the exact names/format piper expects (a raw curl from HF returns an LFS
# pointer, not the real model, which makes piper fail with "Unable to find voice").
# Add more voices by appending their names here, e.g.
# `... en_US-amy-low en_US-ryan-high`; the service discovers installed voices
# at startup. The default `en` alias is pinned in src/voices.js.
RUN mkdir -p models \
 && python3 -m piper.download_voices en_US-amy-low --download-dir /app/models

COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY server.js ./

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    PIPER_MODEL_DIR=/app/models

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
