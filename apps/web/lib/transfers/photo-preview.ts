const PREVIEW_PX = 320;

const AT_ONCE = 2;

const previews = new WeakMap<File, Promise<string | null>>();
const waiting: Array<() => Promise<void>> = [];
let drawing = 0;

const drawNext = () => {
  // The newest request first: older rows may have scrolled or moved on.
  const next = drawing < AT_ONCE ? waiting.pop() : undefined;
  if (!next) return;
  drawing += 1;
  void next().finally(() => {
    drawing -= 1;
    drawNext();
  });
};

const draw = async (file: File) => {
  const full = await createImageBitmap(file, { resizeWidth: PREVIEW_PX });
  const canvas = document.createElement("canvas");
  canvas.width = full.width;
  canvas.height = full.height;
  canvas.getContext("2d")?.drawImage(full, 0, 0);
  full.close();
  const small = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/webp", 0.8),
  );
  return small && URL.createObjectURL(small);
};

/**
 * A small picture of a photo that is still on this device. Only a few are
 * drawn at once: a screen full of originals would take gigabytes of memory.
 */
export const photoPreview = (file: File) => {
  const known = previews.get(file);
  if (known) return known;
  const preview = new Promise<string | null>((resolve) => {
    waiting.push(() =>
      draw(file)
        .catch(() => null)
        .then(resolve),
    );
  });
  previews.set(file, preview);
  drawNext();
  return preview;
};
