import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { test } from "@playwright/test";
import { fontFaces, saveWebp, servePage } from "./demo";

const releases = "../site/src/content/releases";

/**
 * Prints the version like an old newspaper: ink dots that grow until they melt
 * together inside the number. Runs in the page.
 */
const print = async (version: string) => {
  await document.fonts.load('800 580px "Cabinet Grotesk"');
  const canvas = document.querySelector("canvas")!;
  const { width, height } = canvas;
  const paper = [0xd5, 0xac, 0x76];
  const ink = [0x17, 0x12, 0x0c];
  const dotSpacing = 28;

  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  const smooth = (value: number) => clamp(value) ** 2 * (3 - 2 * clamp(value));

  /** How much of each pixel the number covers, from 0 to 1. */
  const cover = (blur: number) => {
    const layer = new OffscreenCanvas(width, height).getContext("2d")!;
    layer.font = '800 1160px "Cabinet Grotesk"';
    layer.filter = blur ? `blur(${blur}px)` : "none";
    const box = layer.measureText(version);
    layer.fillText(
      version,
      (width + box.actualBoundingBoxLeft - box.actualBoundingBoxRight) / 2,
      (height + box.actualBoundingBoxAscent - box.actualBoundingBoxDescent) / 2,
    );
    const { data } = layer.getImageData(0, 0, width, height);
    return (pixel: number) => data[pixel * 4 + 3]! / 255;
  };
  const number = cover(0);
  // Tells how close the edge is, where dots shrink so the outline stays clean.
  const nearNumber = cover(10);

  const context = canvas.getContext("2d")!;
  const picture = context.createImageData(width, height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x;
      const near = nearNumber(pixel);
      const down = y / height;

      const background =
        0.025 + 0.125 * smooth((x / width) * 0.55 + down * 0.75 - 0.12);
      const outside =
        background - (background + 0.06) * smooth((near - 0.04) / 0.36);
      const fill = 0.95 - 0.27 * smooth(down * 1.25 - 0.12);
      const inside = fill + (1.06 - fill) * (1 - smooth((near - 0.5) / 0.42));

      // A dot grid turned 45 degrees: 0 in the middle of a dot, 1 between dots.
      const turn = (Math.PI * Math.SQRT2) / dotSpacing;
      const screen =
        0.5 - 0.25 * (Math.cos(turn * (x + y)) + Math.cos(turn * (y - x)));
      const dots = (tone: number) =>
        clamp(((tone - screen) * dotSpacing) / (1.1 * Math.PI) + 0.5);

      const share = number(pixel);
      const inked = dots(outside) * (1 - share) + dots(inside) * share;
      for (let color = 0; color < 3; color++)
        picture.data[pixel * 4 + color] =
          paper[color]! + (ink[color]! - paper[color]!) * inked;
      picture.data[pixel * 4 + 3] = 255;
    }
  context.putImageData(picture, 0, 0);
};

test.use({ viewport: { width: 1280, height: 480 }, deviceScaleFactor: 2 });

for (const version of readdirSync(releases)) {
  const file = `${releases}/${version}/images/banner.webp`;
  test(`${version} release banner`, async ({ page }) => {
    // A published banner stays as people first saw it.
    test.skip(existsSync(file), "This release has its banner.");
    await servePage(
      page,
      `<!doctype html><style>${fontFaces} body { margin: 0; } canvas { display: block; width: 1280px; }</style><canvas width="2560" height="960"></canvas>`,
    );
    await page.evaluate(print, version);
    mkdirSync(`${releases}/${version}/images`, { recursive: true });
    saveWebp(await page.screenshot(), file);
  });
}
