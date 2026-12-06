import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { drawModel, readCardPicture } from "./model-picture.js";

const cube = () => {
  const p = [
    [0, 0, 0],
    [10, 0, 0],
    [10, 10, 0],
    [0, 10, 0],
    [0, 0, 10],
    [10, 0, 10],
    [10, 10, 10],
    [0, 10, 10],
  ];
  const faces = [
    [0, 2, 1],
    [0, 3, 2],
    [4, 5, 6],
    [4, 6, 7],
    [0, 1, 5],
    [0, 5, 4],
    [1, 2, 6],
    [1, 6, 5],
    [2, 3, 7],
    [2, 7, 6],
    [3, 0, 4],
    [3, 4, 7],
  ];
  return {
    meshes: [
      {
        positions: new Float32Array(p.flat()),
        indices: new Uint32Array(faces.flat()),
        color: "#ff6a13",
        plate: 0,
      },
      // Plate 2 is left out of the picture.
      {
        positions: new Float32Array([100, 0, 0, 200, 0, 0, 100, 100, 0]),
        indices: null,
        color: null,
        plate: 1,
      },
    ],
    plates: ["Plate 1", "Plate 2"],
    unit: "mm" as const,
    up: "z" as const,
  };
};

const pixel = (ppm: Uint8Array, x: number, y: number) => {
  const offset = "P6\n448 300\n255\n".length + (y * 448 + x) * 3;
  return Array.from(ppm.subarray(offset, offset + 3));
};

describe("drawModel", () => {
  it("draws plate 1 centred and lit on the card background", () => {
    const ppm = drawModel(cube());

    expect(new TextDecoder().decode(ppm.slice(0, 15))).toBe(
      "P6\n448 300\n255\n",
    );
    expect(ppm.length).toBe(15 + 448 * 300 * 3);
    expect(pixel(ppm, 2, 2)).toEqual([0xe9, 0xe7, 0xe4]);
    // The cube fills the middle in its own orange, not grey.
    const [r, g, b] = pixel(ppm, 224, 150);
    expect(r).toBeGreaterThan(g! + 40);
    expect(g).toBeGreaterThan(b!);
  });

  it("frames the faces, not stray corners no face uses", () => {
    const scene = cube();
    const positions = new Float32Array([
      ...scene.meshes[0]!.positions,
      1e6,
      1e6,
      0,
    ]);
    scene.meshes[0]!.positions = positions;

    const [r, g, b] = pixel(drawModel(scene), 224, 150);
    expect(r).toBeGreaterThan(g! + 40);
    expect(g).toBeGreaterThan(b!);
  });
});

describe("readCardPicture", () => {
  let dir: string | null = null;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it("returns null for G-code without a saved picture", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "staaash-card-picture-"));
    const file = path.join(dir, "part.gcode");
    await writeFile(file, ";FLAVOR:Marlin\nG28\n");

    await expect(
      readCardPicture(file, "files/u/part.gcode"),
    ).resolves.toBeNull();
  });
});
