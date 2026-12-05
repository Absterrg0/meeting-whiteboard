# The Discord meeting service: Node (bot, API, doc agent) + Python (faster-whisper worker) in one
# image, so one container's mem_limit and cpus cover the whole stack. See docs/discord-voice-plan.md.

FROM node:22-bookworm-slim AS build
RUN npm install -g pnpm@12.26.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# @discordjs/opus downloads a prebuilt binary; these are only needed if it has to compile.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY web ./web
COPY share ./share
COPY scripts/voice-offline-demo.ts scripts/voice-replay.ts scripts/build-share-kit.ts ./scripts/
# The service bundle, and the site kit the publisher copies into the meetings repo (viewer bundle included).
RUN pnpm voice:build && pnpm share:build && pnpm prune --prod

FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/asr && /opt/asr/bin/pip install --no-cache-dir "faster-whisper==1.2.1" "numpy>=1.26"
# git and ssh push the meeting notes (PUBLISH_GIT_REMOTE).
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist-voice ./dist-voice
COPY --from=build /app/dist-share/kit ./dist-share/kit
COPY docker/publish-ssh.conf docker/github_known_hosts ./docker/
COPY package.json ./
COPY asr/meeting_asr ./asr/meeting_asr
COPY config ./config
RUN mkdir -p /data /models && chown node:node /data /models
ENV NODE_ENV=production \
    VOICE_PORT=8790 \
    DATA_DIR=/data \
    ASR_MODEL_DIR=/models \
    HF_HOME=/models/hf \
    ASR_PYTHON=/opt/asr/bin/python \
    ASR_DIR=/app/asr \
    ASR_VOCAB_FILE=/app/config/vocabulary.txt \
    ASR_THREADS=6 \
    OMP_NUM_THREADS=6 \
    MALLOC_ARENA_MAX=2 \
    PUBLISH_SITE_DIR=/app/dist-share/kit \
    PUBLISH_SSH_CONFIG=/app/docker/publish-ssh.conf \
    PUBLISH_REPO_DIR=/data/publish/meetings
USER node
EXPOSE 8790
ENTRYPOINT ["tini", "--"]
CMD ["node", "--max-old-space-size=768", "dist-voice/src/voice/main.mjs"]
