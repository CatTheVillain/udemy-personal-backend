# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS node-base

# This stage supplies Git for patch replay. The compiler uses the separate locked Debian toolchain.
FROM node:22-bookworm@sha256:01b8b70140312dbece7b4b0a802eee55558165fbc2086ca3fd4dce66a5401c38 AS qpdf-inputs
WORKDIR /recipe
COPY scripts/qpdf/build-pinned.sh scripts/qpdf/fetch-inputs.mjs scripts/qpdf/manifest.json \
     scripts/qpdf/overlay-replay.sha256 scripts/qpdf/replay-overlay.sh scripts/qpdf/rebuild-locked.sh \
     scripts/qpdf/runtime-closure.sha256 scripts/qpdf/terminal-prototype.diff \
     scripts/qpdf/toolchain-debs.lock.json scripts/qpdf/toolchain-inventory.tsv ./
RUN node fetch-inputs.mjs
RUN --network=none sh replay-overlay.sh

FROM node-base AS qpdf-build
ARG TARGETARCH
WORKDIR /recipe
COPY scripts/qpdf/build-pinned.sh scripts/qpdf/rebuild-locked.sh scripts/qpdf/toolchain-inventory.tsv ./
COPY --from=qpdf-inputs /checks/toolchain-debs.sha256 ./
COPY --from=qpdf-inputs /input/ /input/
RUN --network=none --mount=type=bind,from=qpdf-inputs,source=/packages,target=/recipe/debs \
    test "$TARGETARCH" = amd64 && mkdir /out && sh rebuild-locked.sh
COPY scripts/qpdf/qpdf-sandbox.c scripts/qpdf/package-runtime.sh scripts/qpdf/manifest.json \
     scripts/qpdf/runtime-closure.sha256 ./
RUN --network=none --mount=type=bind,from=qpdf-inputs,source=/packages,target=/recipe/debs \
    sh package-runtime.sh

FROM node-base AS build

WORKDIR /app

ENV SCARF_ANALYTICS=false

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# npm retains devOptional peer dependencies unless optional packages are omitted too.
RUN npm run build && npm prune --omit=dev --omit=optional --no-audit --no-fund

FROM node-base AS runtime

WORKDIR /app

ENV NODE_ENV=production

COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=qpdf-build /out/qpdf-terminal /out/qpdf-sandbox /usr/local/libexec/media-qpdf/
COPY --from=qpdf-build /out/docs/ /usr/local/share/doc/media-qpdf/
RUN --network=none --mount=type=bind,source=scripts/qpdf/verify-runtime.sh,target=/tmp/verify-qpdf.sh \
    sh /tmp/verify-qpdf.sh

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD ["node", "-e", "const http = require('node:http'); const port = Number(process.env.PORT ?? 3000); const request = http.get({ hostname: '127.0.0.1', port, path: '/api/v1/hello' }, (response) => { response.resume(); process.exit(response.statusCode >= 200 && response.statusCode < 300 ? 0 : 1); }); request.on('error', () => process.exit(1));"]

CMD ["node", "dist/main.js"]
