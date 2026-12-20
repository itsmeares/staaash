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
FROM base AS build
WORKDIR /app
COPY --from=install /app /app
COPY . .
RUN pnpm run db:generate && pnpm build && \
    pnpm --filter web deploy --prod --legacy /deploy/web && \
    pnpm --filter worker deploy --prod --legacy /deploy/worker && \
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
WORKDIR /tessdata
COPY scripts/tessdata.sha256 /tmp/tessdata.sha256
RUN for model in $(awk '{print $2}' /tmp/tessdata.sha256); do \
      wget -q -O "$model" "https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/$TESSDATA_COMMIT/$model" || exit 1; \
    done && sha256sum -c /tmp/tessdata.sha256

# ── Runner ────────────────────────────────────────────────────────────────────
FROM node:24.24.0-alpine AS runner
# Poppler reads PDFs and Tesseract reads scans, for search. LibRaw reads
# camera RAW photos for their previews.
RUN apk add --no-cache openssl ffmpeg libraw-tools poppler-utils tesseract-ocr
COPY --link --from=tessdata /tessdata/ /usr/share/tessdata/
WORKDIR /app
ENV NODE_ENV=production
# A smaller young heap keeps the web server and worker about 25 MB lighter
# each after a burst of uploads, with no measurable cost to upload speed.
ENV NODE_OPTIONS=--max-semi-space-size=2

# Prisma CLI for running migrations on startup — version derived from db package.
# npm keeps a copy of every download (about 300 MB) that nothing reads after
# the install, so the same step deletes it.
COPY --from=install /app/packages/db/package.json /tmp/db-pkg.json
RUN npm install -g "prisma@$(node -e "process.stdout.write(JSON.parse(require('fs').readFileSync('/tmp/db-pkg.json','utf8')).devDependencies.prisma)")" --no-fund --no-audit \
    && npm cache clean --force \
    && rm /tmp/db-pkg.json

# Web server and the built app it serves (self-contained via pnpm deploy)
COPY --from=build /deploy/web ./
COPY --link --from=office-editor /office-editor/ ./dist/office-editor/

# Prisma schema + migrations + config
COPY --from=build /app/packages/db/prisma ./prisma
COPY --from=build /app/packages/db/prisma.config.ts ./
COPY --from=build /app/packages/db/src/database-url.ts ./src/

# Worker (self-contained via pnpm deploy)
COPY --from=build /deploy/worker /worker

# prisma.config.ts imports prisma from /app/node_modules.
RUN ln -sf "$(npm root -g)/prisma" /app/node_modules/prisma

EXPOSE 2113
# exec hands the server Docker's stop signal; sh would swallow it.
# A 128 MB starting old heap stops the 100+ full collections per GB uploaded
# and cuts upload CPU by about 40%. NODE_OPTIONS refuses this flag.
CMD ["sh", "-c", "node dist/server/prepare-database.mjs && exec node --initial-old-space-size=128 dist/server/main.mjs"]
