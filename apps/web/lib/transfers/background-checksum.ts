/** The file's SHA-256, worked out in a background worker while the page sends it. */
export const hashFileInBackground = (file: File, signal: AbortSignal) =>
  new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Upload cancelled", "AbortError"));
      return;
    }
    const worker = new Worker(
      new URL("./checksum-worker.ts", import.meta.url),
      {
        type: "module",
      },
    );
    const finish = () => {
      worker.terminate();
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      finish();
      reject(new DOMException("Upload cancelled", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = ({
      data,
    }: MessageEvent<{ checksum: string } | { failed: true }>) => {
      finish();
      if ("checksum" in data) resolve(data.checksum);
      else reject(new Error("Could not read the file to check it."));
    };
    worker.onerror = () => {
      finish();
      reject(new Error("Could not read the file to check it."));
    };
    worker.postMessage(file);
  });
