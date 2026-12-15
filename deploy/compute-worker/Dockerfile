FROM --platform=linux/amd64 node:24.22.2-bookworm-slim AS node-amd64

FROM node-amd64 AS build
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/foundation/package.json packages/foundation/
COPY contracts/compute/package.json contracts/compute/
COPY compute/package.json compute/
COPY deploy/service-a/package.json deploy/service-a/
RUN corepack enable && pnpm install --frozen-lockfile --ignore-scripts

COPY tsconfig*.json ./
COPY src/ src/
COPY scripts/service/ scripts/service/
COPY packages/foundation/tsconfig*.json packages/foundation/
COPY packages/foundation/src/ packages/foundation/src/
COPY contracts/compute/tsconfig*.json contracts/compute/
COPY contracts/compute/src/ contracts/compute/src/
COPY compute/tsconfig*.json compute/README.md compute/
COPY compute/src/ compute/src/
COPY compute/fonts/ compute/fonts/
RUN pnpm build && \
    PNPM_CONFIG_INJECT_WORKSPACE_PACKAGES=true pnpm --filter @mio/compute-worker --prod deploy --ignore-scripts /out

FROM node-amd64 AS runtime
ARG FFMPEG_URL=https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz
ARG FFMPEG_SHA256=3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl xz-utils && \
    curl --fail --location --silent --show-error "$FFMPEG_URL" -o /tmp/ffmpeg.tar.xz && \
    echo "$FFMPEG_SHA256  /tmp/ffmpeg.tar.xz" | sha256sum -c - && \
    tar -xJf /tmp/ffmpeg.tar.xz -C /usr/local/bin --strip-components=2 --wildcards '*/bin/ffmpeg' '*/bin/ffprobe' && \
    apt-get purge -y --auto-remove curl xz-utils && \
    rm -rf /tmp/ffmpeg.tar.xz /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /out/ ./
USER node
RUN node dist/main.js check
ENTRYPOINT ["node", "dist/main.js"]
CMD ["start"]
