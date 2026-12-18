import { computeFileSha256 } from "./file-checksum";

/** Reads and hashes an upload off the page's thread, so sending never waits on it. */
self.onmessage = ({ data }: MessageEvent<File>) => {
  computeFileSha256(data).then(
    (checksum) => postMessage({ checksum }),
    () => postMessage({ failed: true }),
  );
};
