#!/bin/sh
if [ "$*" = "migrate deploy" ]; then
  exec node /app/dist/server/prepare-database.mjs
fi
echo "Staaash no longer includes Prisma. Only \"prisma migrate deploy\" still works." >&2
exit 1
