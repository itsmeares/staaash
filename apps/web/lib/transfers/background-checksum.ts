/** The SHA-256 of each file, worked out in a background worker. */
export const hashFilesInBackground = (files: File[], signal: AbortSignal) =>
  new Promise<string[]>((resolve, reject) => {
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
    }: MessageEvent<{ checksums: string[] } | { failed: true }>) => {
      finish();
      if ("checksums" in data) resolve(data.checksums);
      else reject(new Error("Could not read the file to check it."));
    };
    worker.onerror = () => {
      finish();
      reject(new Error("Could not read the file to check it."));
    };
    worker.postMessage(files);
  });
