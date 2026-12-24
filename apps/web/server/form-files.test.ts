import { describe, expect, it } from "vite-plus/test";

import { readFormFiles } from "@/lib/transfers/form-files";

/** The form as a browser writes it. */
const encode = async (files: File[]) => {
  const form = new FormData();
  form.append("title", "Not a file");
  for (const file of files) form.append("files", file);
  const response = new Response(form);
  return {
    type: response.headers.get("content-type")!,
    body: await response.blob(),
  };
};

/** The same bytes, read a few at a time. */
const inPieces = (body: Blob, size: number) =>
  Object.assign(body.slice(), {
    stream: () =>
      new ReadableStream<Uint8Array>({
        async start(controller) {
          const all = new Uint8Array(await body.arrayBuffer());
          for (let at = 0; at < all.length; at += size) {
            controller.enqueue(all.slice(at, at + size));
          }
          controller.close();
        },
      }),
  }) as Blob;

describe("files in a form body", () => {
  it("reads every file whole, wherever the body is cut", async () => {
    const files = [
      new File([new Uint8Array([13, 10, 45, 45, 0, 255, 13, 10])], "a.bin", {
        type: "application/octet-stream",
      }),
      new File([], "empty.txt", { type: "text/plain" }),
      new File(["\r\n\r\nline\r\n"], 'Çay "2024".txt', { type: "text/plain" }),
    ];
    const { body, type } = await encode(files);
    for (const size of [1, 7, 64, body.size]) {
      const read = await readFormFiles(inPieces(body, size), type, 0);
      expect(read.map(({ name }) => name)).toEqual(
        files.map(({ name }) => name),
      );
      for (const [index, file] of files.entries()) {
        expect(await read[index]!.bytes()).toEqual(await file.bytes());
        expect(read[index]!.type).toBe(file.type);
      }
    }
  });

  it("leaves out a file whose end never came", async () => {
    const { body, type } = await encode([
      new File(["whole"], "whole.txt"),
      new File(["cut off"], "cut.txt"),
    ]);
    const read = await readFormFiles(body.slice(0, body.size - 60), type, 0);
    expect(read.map(({ name }) => name)).toEqual(["whole.txt"]);
  });
});
