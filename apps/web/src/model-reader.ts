import { ModelTooBigError, readModelFile } from "@staaash/config/model-files";

/** Reads STL, 3MF and OBJ off the page's thread, so it stays responsive. */
self.onmessage = ({
  data,
}: MessageEvent<{ name: string; bytes: ArrayBuffer }>) => {
  try {
    const scene = readModelFile(data.name, new Uint8Array(data.bytes));
    // Colored parts of one 3MF object share their corners.
    const buffers = new Set<ArrayBuffer>();
    for (const mesh of scene.meshes) {
      buffers.add(mesh.positions.buffer as ArrayBuffer);
      if (mesh.indices) buffers.add(mesh.indices.buffer as ArrayBuffer);
    }
    postMessage({ scene }, { transfer: [...buffers] });
  } catch (error) {
    postMessage({
      failed: error instanceof ModelTooBigError ? "too-big" : "unreadable",
    });
  }
};
