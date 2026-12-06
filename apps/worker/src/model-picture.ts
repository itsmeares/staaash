import { open, readFile, stat } from "node:fs/promises";

import { GCODE_HEAD_BYTES, readGcodeSummary } from "@staaash/config/gcode";
import { isGcodeFile, resolveViewerKind } from "@staaash/config/media-types";
import {
  read3mfPicture,
  readModelFile,
  type ModelScene,
} from "@staaash/config/model-files";

/** A PNG, JPEG or PPM that FFmpeg turns into the card thumbnail. */
export type CardPicture = { bytes: Uint8Array; type: string };

// The same limit the viewer has; past it the file is not read at all.
const MAX_MODEL_BYTES = 256 * 1024 * 1024;

const PICTURE_WIDTH = 448;
const PICTURE_HEIGHT = 300;
// FFmpeg lays every picture on this, so drawn and saved ones look alike.
export const PICTURE_BACKGROUND = "e9e7e4";

export const hasPrintPicture = (fileName: string) =>
  resolveViewerKind("", fileName) === "model" || isGcodeFile(fileName);

/**
 * The picture a slicer saved in the file, or a drawing of the model when it
 * has none. Null when there is nothing to show, like G-code without one.
 */
export async function readCardPicture(
  filePath: string,
  fileName: string,
): Promise<CardPicture | null> {
  if (isGcodeFile(fileName)) {
    const handle = await open(filePath, "r");
    try {
      const head = Buffer.alloc(GCODE_HEAD_BYTES);
      const { bytesRead } = await handle.read(head, 0, GCODE_HEAD_BYTES, 0);
      return readGcodeSummary(head.toString("latin1", 0, bytesRead), "")
        .picture;
    } finally {
      await handle.close();
    }
  }
  if ((await stat(filePath)).size > MAX_MODEL_BYTES) {
    throw new Error("This model is too big to draw.");
  }
  const bytes = new Uint8Array(await readFile(filePath));
  if (/\.3mf$/i.test(fileName)) {
    const saved = read3mfPicture(bytes);
    if (saved) return saved;
  }
  return {
    bytes: drawModel(readModelFile(fileName, bytes)),
    type: "image/x-portable-pixmap",
  };
}

// --- Drawing ---------------------------------------------------------------

// The viewer's starting view and lights, so the card matches what opens.
const VIEW = normalize([0.62, 0.55, 0.78]);
const KEY = normalize([1.2, 2.4, 1.4]);
const RIM = normalize([-1.5, 1, -1.2]);
const UNCOLORED = "#c9ccd1";
// Drawn at twice the size and averaged down, for smooth edges.
const SCALE = 2;

function normalize([x, y, z]: number[]) {
  const length = Math.hypot(x!, y!, z!);
  return [x! / length, y! / length, z! / length] as const;
}

const toLinear = (channel: number) => {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const toByte = (linear: number) => {
  const c = Math.min(1, Math.max(0, linear));
  return Math.round(
    255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055),
  );
};
const linearColor = (hex: string) =>
  [1, 3, 5].map((i) => toLinear(parseInt(hex.slice(i, i + 2), 16)));

const SKY = linearColor("#ffffff").map((c) => c * 1.5);
const GROUND = linearColor("#5b5a58").map((c) => c * 1.5);
const KEY_LIGHT = linearColor("#fff6ec").map((c) => c * 2.4);
const RIM_LIGHT = linearColor("#dfe8ff").map((c) => c * 0.9);

// three.js's ACES filmic curve, which the viewer draws with.
const acesFit = (v: number) =>
  (v * (v + 0.0245786) - 0.000090537) /
  (v * (0.983729 * v + 0.432951) + 0.238081);
function toneMap(r: number, g: number, b: number) {
  r /= 0.6;
  g /= 0.6;
  b /= 0.6;
  const x = acesFit(0.59719 * r + 0.35458 * g + 0.04823 * b);
  const y = acesFit(0.076 * r + 0.90834 * g + 0.01566 * b);
  const z = acesFit(0.0284 * r + 0.13383 * g + 0.83777 * b);
  return [
    toByte(1.60475 * x - 0.53108 * y - 0.07367 * z),
    toByte(-0.10208 * x + 1.10813 * y - 0.00605 * z),
    toByte(-0.00327 * x - 0.07276 * y + 1.07602 * z),
  ];
}

/** Lambert light from the viewer's sky, key and rim lights. */
function shade(base: number[], nx: number, ny: number, nz: number) {
  const sky = 0.5 * ny + 0.5;
  const key = Math.max(0, nx * KEY[0] + ny * KEY[1] + nz * KEY[2]);
  const rim = Math.max(0, nx * RIM[0] + ny * RIM[1] + nz * RIM[2]);
  const light = [0, 1, 2].map(
    (i) =>
      (GROUND[i]! +
        (SKY[i]! - GROUND[i]!) * sky +
        KEY_LIGHT[i]! * key +
        RIM_LIGHT[i]! * rim) /
      Math.PI,
  );
  return toneMap(
    base[0]! * light[0]!,
    base[1]! * light[1]!,
    base[2]! * light[2]!,
  );
}

/**
 * Plate 1 of the scene, flat shaded from the viewer's starting angle, as a
 * PPM image on the card background. A plain depth-buffer rasterizer: no GPU
 * in the worker, and a million triangles take well under a second.
 */
// Exported for its test. One loop per pixel and triangle reads best inline.
// fallow-ignore-next-line unused-export complexity
export function drawModel(scene: ModelScene) {
  const width = PICTURE_WIDTH * SCALE;
  const height = PICTURE_HEIGHT * SCALE;
  const meshes = scene.meshes.filter((mesh) => mesh.plate === 0);
  const zUp = scene.up === "z";

  // Screen axes for a camera looking back along VIEW, Y up.
  const right = normalize([VIEW[2], 0, -VIEW[0]]);
  const up = [
    VIEW[1] * right[2] - VIEW[2] * right[1],
    VIEW[2] * right[0] - VIEW[0] * right[2],
    VIEW[0] * right[1] - VIEW[1] * right[0],
  ] as const;
  // Slicer Z up becomes the viewer's Y up: (x, y, z) -> (x, z, -y).
  const vertex = (p: Float32Array, i: number, out: number[]) => {
    out[0] = p[i]!;
    out[1] = zUp ? p[i + 2]! : p[i + 1]!;
    out[2] = zUp ? -p[i + 1]! : p[i + 2]!;
  };

  const v = [0, 0, 0];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  // Only corners that faces use: OBJ files can keep stray vertices.
  for (const { positions, indices } of meshes) {
    const count = indices ? indices.length : positions.length / 3;
    for (let k = 0; k < count; k++) {
      vertex(positions, (indices ? indices[k]! : k) * 3, v);
      const sx = v[0]! * right[0] + v[2]! * right[2];
      const sy = v[0]! * up[0] + v[1]! * up[1] + v[2]! * up[2];
      minX = Math.min(minX, sx);
      maxX = Math.max(maxX, sx);
      minY = Math.min(minY, sy);
      maxY = Math.max(maxY, sy);
    }
  }
  const fit = Math.min(
    (width * 0.86) / (maxX - minX || 1),
    (height * 0.86) / (maxY - minY || 1),
  );
  const offsetX = width / 2 - ((minX + maxX) / 2) * fit;
  const offsetY = height / 2 + ((minY + maxY) / 2) * fit;

  const depth = new Float32Array(width * height).fill(-Infinity);
  const color = new Uint8Array(width * height * 3);
  const covered = new Uint8Array(width * height);
  const a = [0, 0, 0];
  const b = [0, 0, 0];
  const c = [0, 0, 0];
  const corners = [a, b, c];
  const sx = [0, 0, 0];
  const sy = [0, 0, 0];
  const sz = [0, 0, 0];

  for (const mesh of meshes) {
    const base = linearColor(mesh.color ?? UNCOLORED);
    const { positions, indices } = mesh;
    const count = indices ? indices.length : positions.length / 3;
    for (let t = 0; t < count; t += 3) {
      for (let k = 0; k < 3; k++) {
        vertex(positions, (indices ? indices[t + k]! : t + k) * 3, corners[k]!);
        const p = corners[k]!;
        sx[k] = offsetX + (p[0]! * right[0] + p[2]! * right[2]) * fit;
        sy[k] = offsetY - (p[0]! * up[0] + p[1]! * up[1] + p[2]! * up[2]) * fit;
        sz[k] = p[0]! * VIEW[0] + p[1]! * VIEW[1] + p[2]! * VIEW[2];
      }
      const area =
        (sx[1]! - sx[0]!) * (sy[2]! - sy[0]!) -
        (sx[2]! - sx[0]!) * (sy[1]! - sy[0]!);
      if (area === 0) continue;
      const x0 = Math.max(0, Math.ceil(Math.min(sx[0]!, sx[1]!, sx[2]!) - 0.5));
      const x1 = Math.min(
        width - 1,
        Math.floor(Math.max(sx[0]!, sx[1]!, sx[2]!) - 0.5),
      );
      const y0 = Math.max(0, Math.ceil(Math.min(sy[0]!, sy[1]!, sy[2]!) - 0.5));
      const y1 = Math.min(
        height - 1,
        Math.floor(Math.max(sy[0]!, sy[1]!, sy[2]!) - 0.5),
      );
      if (x0 > x1 || y0 > y1) continue;

      // Faces as they print, lit on whichever side faces the camera.
      const ux = b[0]! - a[0]!,
        uy = b[1]! - a[1]!,
        uz = b[2]! - a[2]!;
      const wx = c[0]! - a[0]!,
        wy = c[1]! - a[1]!,
        wz = c[2]! - a[2]!;
      let nx = uy * wz - uz * wy;
      let ny = uz * wx - ux * wz;
      let nz = ux * wy - uy * wx;
      const length = Math.hypot(nx, ny, nz);
      if (length === 0) continue;
      const facing = nx * VIEW[0] + ny * VIEW[1] + nz * VIEW[2] < 0 ? -1 : 1;
      nx = (nx / length) * facing;
      ny = (ny / length) * facing;
      nz = (nz / length) * facing;
      const [r, g, bl] = shade(base, nx, ny, nz);

      for (let y = y0; y <= y1; y++) {
        const py = y + 0.5;
        for (let x = x0; x <= x1; x++) {
          const px = x + 0.5;
          const w0 =
            ((sx[1]! - px) * (sy[2]! - py) - (sx[2]! - px) * (sy[1]! - py)) /
            area;
          const w1 =
            ((sx[2]! - px) * (sy[0]! - py) - (sx[0]! - px) * (sy[2]! - py)) /
            area;
          const w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const z = w0 * sz[0]! + w1 * sz[1]! + w2 * sz[2]!;
          const pixel = y * width + x;
          if (z <= depth[pixel]!) continue;
          depth[pixel] = z;
          covered[pixel] = 1;
          color[pixel * 3] = r!;
          color[pixel * 3 + 1] = g!;
          color[pixel * 3 + 2] = bl!;
        }
      }
    }
  }

  const header = `P6\n${PICTURE_WIDTH} ${PICTURE_HEIGHT}\n255\n`;
  const out = new Uint8Array(
    header.length + PICTURE_WIDTH * PICTURE_HEIGHT * 3,
  );
  out.set(new TextEncoder().encode(header));
  const background = [0, 2, 4].map((i) =>
    parseInt(PICTURE_BACKGROUND.slice(i, i + 2), 16),
  );
  let o = header.length;
  for (let y = 0; y < PICTURE_HEIGHT; y++) {
    for (let x = 0; x < PICTURE_WIDTH; x++) {
      for (let ch = 0; ch < 3; ch++) {
        let sum = 0;
        for (let dy = 0; dy < SCALE; dy++) {
          for (let dx = 0; dx < SCALE; dx++) {
            const pixel = (y * SCALE + dy) * width + x * SCALE + dx;
            sum += covered[pixel] ? color[pixel * 3 + ch]! : background[ch]!;
          }
        }
        out[o++] = Math.round(sum / (SCALE * SCALE));
      }
    }
  }
  return out;
}
