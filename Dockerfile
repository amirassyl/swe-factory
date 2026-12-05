# Scramble needs a long-running server, the Codex CLI, Chromium and disk,
# so it runs as one container rather than serverless functions.
FROM mcr.microsoft.com/playwright:v1.65.2-noble

RUN apt-get update && apt-get install -y --no-install-recommends git \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @openai/codex@0.174.0

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .

# Runs and the Codex login live on a mounted volume at /data.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    RUNS_DIR=/data/runs \
    CODEX_HOME=/data/codex \
    FACTORY_CHROMIUM_SANDBOX=0
RUN git config --global user.name Scramble && git config --global user.email scramble@localhost

EXPOSE 3000
CMD ["node", "--import", "tsx", "src/server.ts"]
