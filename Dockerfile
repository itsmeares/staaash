FROM node:24.24.0-alpine AS base
RUN corepack enable

# ── Install dependencies ──────────────────────────────────────────────────────
FROM base AS install
WORKDIR /app
# The image has no git, so the prepare script cannot install commit hooks.
ENV VP_GIT_HOOKS=0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json ./apps/web/
COPY apps/worker/package.json ./apps/worker/
COPY packages/config/package.json ./packages/config/
COPY packages/db/package.json ./packages/db/
COPY packages/ui/package.json ./packages/ui/
RUN corepack install && pnpm install --frozen-lockfile

# ── Build ─────────────────────────────────────────────────────────────────────
FROM install AS build
COPY . .
RUN pnpm build

# Two stages, so Docker packs both apps at the same time.
FROM build AS deploy-web
RUN pnpm --filter web deploy --prod --legacy /deploy/web

FROM build AS deploy-worker
RUN pnpm --filter worker deploy --prod --legacy /deploy/worker && \
    cp -r apps/worker/dist /deploy/worker/dist

# ── Office editor ─────────────────────────────────────────────────────────────
# The browser office editor: one pinned commit's editor files with Staaash's
# patches. Its own stage, so other code changes reuse it.
FROM install AS office-editor
RUN apk add --no-cache git
COPY scripts/office-editor ./scripts/office-editor
RUN node scripts/office-editor/prepare.mjs /office-editor

# ── OCR languages ─────────────────────────────────────────────────────────────
# Tesseract's fast models for the languages in packages/config/src/ocr.ts,
# pinned to one commit and checked against scripts/tessdata.sha256.
FROM node:24.24.0-alpine AS tessdata
ARG TESSDATA_COMMIT=87416418657359cb625c412a48b6e1d6d41c29bd
RUN apk add --no-cache git
WORKDIR /tessdata
COPY scripts/tessdata.sha256 /tmp/tessdata.sha256
# One git fetch, because raw.githubusercontent.com often answers 503.
RUN git init -q && \
    git sparse-checkout set --no-cone $(awk '{print "/" $2}' /tmp/tessdata.sha256) && \
    git fetch -q --depth 1 --filter=blob:none https://github.com/tesseract-ocr/tessdata_fast.git "$TESSDATA_COMMIT" && \
    git checkout -q FETCH_HEAD && \
    rm -rf .git && \
    sha256sum -c /tmp/tessdata.sha256

# ── Runner ────────────────────────────────────────────────────────────────────
FROM node:24.24.0-alpine AS runner
# Poppler reads PDFs and Tesseract reads scans, for search. LibRaw reads
# camera RAW photos for their previews. The PostgreSQL tools write and read the
# database part of a backup, and must not be older than the database. The newest
# one also handles the older versions; runPostgresTool names them to the owner.
RUN apk add --no-cache ffmpeg libraw-tools poppler-utils postgresql19-client tesseract-ocr
COPY --link --from=tessdata /tessdata/ /usr/share/tessdata/
WORKDIR /app
ENV NODE_ENV=production
# A smaller young heap keeps the web server and worker about 25 MB lighter
# each after a burst of uploads, with no measurable cost to upload speed.
ENV NODE_OPTIONS=--max-semi-space-size=2

# Web server and the built app it serves (self-contained via pnpm deploy)
COPY --from=deploy-web /deploy/web ./
COPY --link --from=office-editor /office-editor/ ./dist/office-editor/

# The v2.0.0 compose file updates the database with `prisma migrate deploy`.
# Remove this command in v3.
COPY --chmod=755 scripts/prisma-command.sh /usr/local/bin/prisma

# Worker (self-contained via pnpm deploy)
COPY --from=deploy-worker /deploy/worker /worker

EXPOSE 2113
# exec hands the server Docker's stop signal; sh would swallow it.
# A 128 MB starting old heap stops the 100+ full collections per GB uploaded
# and cuts upload CPU by about 40%. NODE_OPTIONS refuses this flag.
CMD ["sh", "-c", "node dist/server/prepare-database.mjs && exec node --initial-old-space-size=128 dist/server/main.mjs"]
