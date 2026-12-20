/**
 * View endpoints use POST to carry list filters, but they only read the sample
 * drive, so they must not wake live refresh.
 */
export function announcesChange(
  method: string,
  path: string,
  ok: boolean,
): boolean {
  return (
    ok &&
    method !== "GET" &&
    path.startsWith("/api/") &&
    !path.startsWith("/api/views/")
  );
}
