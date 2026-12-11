// The app page trusts every script on the drive's origin, so stored bytes must
// never load as code through <script src> or a worker. With nosniff, browsers
// refuse to run anything labelled text/plain. The list is the WHATWG one.
const JAVASCRIPT =
  /^\s*(?:(?:application|text)\/(?:x-)?(?:ecma|java)script|text\/(?:javascript1\.[0-5]|jscript|livescript))\s*(?:;|$)/i;

/** The Content-Type to send for a stored file's bytes. */
export const servedMimeType = (mimeType: string) =>
  JAVASCRIPT.test(mimeType)
    ? "text/plain; charset=utf-8"
    : mimeType || "application/octet-stream";
