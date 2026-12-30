import { computeFileSha256 } from "./file-checksum";

/** Reads and hashes uploads off the page's thread. */
self.onmessage = async ({ data }: MessageEvent<File[]>) => {
  try {
    const checksums: string[] = [];
    for (const file of data) checksums.push(await computeFileSha256(file));
    postMessage({ checksums });
  } catch {
    postMessage({ failed: true });
  }
};
