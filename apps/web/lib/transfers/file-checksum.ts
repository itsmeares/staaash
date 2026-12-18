import { createSHA256 } from "hash-wasm";

const CHECKSUM_CHUNK_SIZE = 10 * 1024 * 1024;

export async function computeFileSha256(file: File): Promise<string> {
  const hasher = await createSHA256();
  hasher.init();
  for (let offset = 0; offset < file.size; offset += CHECKSUM_CHUNK_SIZE) {
    const chunk = file.slice(offset, offset + CHECKSUM_CHUNK_SIZE);
    hasher.update(new Uint8Array(await chunk.arrayBuffer()));
  }
  return hasher.digest("hex");
}
