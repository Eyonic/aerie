# Aerie production image. Both applications are compiled in disposable build
# stages; the final image contains only the server's production dependencies,
# static web assets, and the tools used at runtime.

# ---- Stage 1: build the web application ------------------------------------
FROM node:24-bookworm AS web-build
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
# The icon test proves that every server emoji has a drawn icon.
COPY server/src/services/steprace/catalog.ts server/src/services/steprace/questgen.ts /app/server/src/services/steprace/
COPY web/ ./
RUN npm run typecheck \
    && npm test \
    && npm run build

# ---- Stage 2: compile the TypeScript server --------------------------------
FROM node:24-bookworm AS server-build
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --no-audit --no-fund
# Contract tests compare the server verifier with the exact canonicalizer and
# public identity shipped in desktop clients. These public files are available
# only in the disposable build stage, never the runtime image.
COPY apps/desktop/release-signature.js apps/desktop/release-key.json /app/apps/desktop/
COPY server/ ./
RUN npm run check \
    && npm test \
    && npm run build \
    && npm prune --omit=dev --no-audit --no-fund

# ---- Stage 3: minimal non-root runtime -------------------------------------
FROM node:24-bookworm-slim AS runtime
# UV_THREADPOOL_SIZE: image encoding must not occupy every thread that file reads
# and DNS lookups need (Node's default is 4).
ENV NODE_ENV=production \
    PORT=8200 \
    UV_THREADPOOL_SIZE=8 \
    PYTHONPATH=/opt/nunif \
    NUNIF_HOME=/data/iw3-cache \
    IW3_DEBUG=1
ARG NUNIF_COMMIT=d23721f1b5f0a4c92c3ee1be013180bf298730c5
ARG VDA_IW3_COMMIT=1758a70d841cef480bf1532e5707f0dab2e1401b
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg tini git python3 python3-venv libgl1 libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data /files /downloads /media \
    && chown node:node /data /files /downloads

# Pinned, MIT-licensed iw3 supplies the production stereo warp. Its VDA-small
# checkpoint is the permissively licensed tier; base/large non-commercial
# checkpoints are deliberately neither downloaded nor selected by Aerie.
RUN python3 -m venv /opt/iw3-venv \
    && git init /opt/nunif \
    && git -C /opt/nunif remote add origin https://github.com/nagadomi/nunif.git \
    && git -C /opt/nunif fetch --depth 1 origin "$NUNIF_COMMIT" \
    && git -C /opt/nunif checkout --detach FETCH_HEAD \
    && git init /opt/Video-Depth-Anything_iw3 \
    && git -C /opt/Video-Depth-Anything_iw3 remote add origin https://github.com/nagadomi/Video-Depth-Anything_iw3.git \
    && git -C /opt/Video-Depth-Anything_iw3 fetch --depth 1 origin "$VDA_IW3_COMMIT" \
    && git -C /opt/Video-Depth-Anything_iw3 checkout --detach FETCH_HEAD \
    && /opt/iw3-venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/iw3-venv/bin/pip install --no-cache-dir -r /opt/nunif/requirements-torch.txt \
    && /opt/iw3-venv/bin/pip install --no-cache-dir 'numpy<2' pillow opencv-python-headless -r /opt/nunif/requirements.txt \
    && /opt/iw3-venv/bin/pip check \
    && test "$(git -C /opt/nunif rev-parse HEAD)" = "$NUNIF_COMMIT" \
    && test "$(git -C /opt/Video-Depth-Anything_iw3 rev-parse HEAD)" = "$VDA_IW3_COMMIT"

WORKDIR /app/server
COPY --from=server-build --chown=node:node /app/server/package.json /app/server/package-lock.json ./
COPY --from=server-build --chown=node:node /app/server/node_modules ./node_modules
COPY --from=server-build --chown=node:node /app/server/dist ./dist
COPY --from=web-build --chown=node:node /app/web/dist /app/web/dist

USER node
EXPOSE 8200
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "const fs=require('node:fs'); for (const p of ['/data','/files','/downloads']) fs.accessSync(p,fs.constants.R_OK|fs.constants.W_OK); fetch('http://127.0.0.1:' + (process.env.PORT || '8200') + '/api/health').then(async r => { const body = await r.json(); if (!r.ok || body.ok !== true) process.exit(1); }).catch(() => process.exit(1));"]

ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["sh", "-c", "node dist/backup-cli.js apply-pending && exec node dist/index.js"]
