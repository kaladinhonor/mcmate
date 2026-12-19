# mcmate container (experimental). Build from the repository root: docker build -f docker/Dockerfile -t mcmate .
# Run: see docker/compose.yaml and docs/setup.md#docker-experimental. Ignore rules: docker/Dockerfile.dockerignore.
# Voice (STT/TTS) models are not baked into the image and mcmate does not download them: install them yourself
# (docs/setup.md#local-voice-prerequisites; `mcmate doctor` lists what is missing).
FROM node:24-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
# Rebuild the patched Minecraft 26.3 protocol stack from pinned upstream commits (scripts/vendor-stack.lock.json).
RUN npm run vendor:stack && npm install --no-audit --no-fund && npm run build \
 && npm prune --omit=dev --no-audit --no-fund && rm -rf .cache

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app /app
# COPY creates files owned by root and the process runs as the node user, so every folder the program writes to is
# created and handed over here (A32, B11): the PID record and event key (.runtime), your data (/app/data), the bot
# memory database (packages/bot/data), the default log folders, and the voice bridge's cache, recordings, models and
# Python environment. The program files themselves stay read-only.
RUN mkdir -p /app/data/logs /app/.runtime /app/packages/.runtime /app/packages/bot/data \
      /app/packages/supervisor/loglar /app/packages/loglar /app/loglar \
      /app/packages/voice/sesler /app/packages/voice/kayitlar /app/packages/voice/modeller /app/packages/voice/tts/.venv \
 && touch /app/packages/voice/tts/tts.log \
 && chown -R node:node /app/data /app/.runtime /app/packages/.runtime /app/packages/bot/data \
      /app/packages/supervisor/loglar /app/packages/loglar /app/loglar \
      /app/packages/voice/sesler /app/packages/voice/kayitlar /app/packages/voice/modeller /app/packages/voice/tts/.venv \
      /app/packages/voice/tts/tts.log
# Logs go to the data volume so they survive the container (the chowned default folders above are only the fallback
# for a process that does not receive these variables). The session summaries follow the supervisor log:
# /app/data/logs/sessions (tools/paths.cjs); /app/loglar is their fallback folder.
ENV NODE_ENV=production MCMATE_ROOT=/app MCMATE_CONFIG=/app/data/config.json \
    MCMATE_SUPERVISOR_LOG=/app/data/logs/supervisor MCMATE_LOG_DIR=/app/data/logs/mcp
USER node
VOLUME ["/app/data", "/app/packages/bot/data"]
ENTRYPOINT ["node", "tools/cli.mjs"]
CMD ["start"]
