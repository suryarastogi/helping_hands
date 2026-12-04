FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html vite.config.mjs ./
COPY web ./web
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim AS app
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY server ./server
COPY docs/worker-protocol.md ./docs/worker-protocol.md
RUN install -d -o node -g node /data
USER node
ENV HOST=0.0.0.0 PORT=8080 HH_DATABASE=/data/helping-hands.sqlite
EXPOSE 8080
CMD ["node", "server/index.mjs"]

FROM node:24-bookworm-slim AS worker
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git gh && rm -rf /var/lib/apt/lists/*
RUN case "$TARGETARCH" in \
        amd64) arch=x86_64; checksum=c70124894b8e93240f0a591b44b5b1e8b1d29dbdd10e7bb890df186ddaa3ce8e ;; \
        arm64) arch=aarch64; checksum=6b063845922c8825876385ab7ab01bdedc7a6ad711e29da591f8b0497a3196b2 ;; \
        *) exit 1 ;; \
    esac && \
    curl -fsSL "https://github.com/nanocodexyz/nanocode/releases/download/nanocode-cli/nanocode-${arch}-unknown-linux-gnu.ef8a70531bbd.gz" -o /tmp/nanocode.gz && \
    echo "$checksum  /tmp/nanocode.gz" | sha256sum -c - && \
    gzip -dc /tmp/nanocode.gz > /usr/local/bin/nanocode && chmod 755 /usr/local/bin/nanocode && rm /tmp/nanocode.gz
WORKDIR /app
COPY worker ./worker
RUN install -d -o node -g node /data /home/node/.nanocode
USER node
ENV HH_WORKER_STATE=/data/worker
CMD ["node", "worker/nanocode.mjs"]
