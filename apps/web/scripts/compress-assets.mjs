// Writes a gzip copy next to each built script and style, so the server sends
// the small one without compressing anything per request.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

const assets = path.resolve(import.meta.dirname, "../dist/client/assets");

for (const name of readdirSync(assets)) {
  if (!/\.(js|css)$/.test(name)) continue;
  const file = path.join(assets, name);
  const content = readFileSync(file);
  // Below 1 KB the gzip headers eat most of the gain.
  if (content.length >= 1024)
    writeFileSync(`${file}.gz`, gzipSync(content, { level: 9 }));
}
