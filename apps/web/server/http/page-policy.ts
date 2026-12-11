import { createHash } from "node:crypto";

const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g;

/**
 * Code slipped into the app page through a file name or note cannot run: the
 * browser runs only the drive's own script files, wasm for upload checksums,
 * and the page's inline scripts as they were built. No form-action: Chromium
 * and WebKit apply it to the redirect after the single sign-on form posts.
 */
export const pageContentSecurityPolicy = (html: string) => {
  const hashes = [...html.matchAll(INLINE_SCRIPT)].map(
    ([, script]) =>
      `'sha256-${createHash("sha256").update(script!).digest("base64")}'`,
  );
  return [
    ["script-src 'self' 'wasm-unsafe-eval'", ...hashes].join(" "),
    "object-src 'self'",
    "base-uri 'self'",
  ].join("; ");
};
