export const photoSamples = [
  { key: "coast", name: "Coast.jpg", asset: "coast.jpg" },
  { key: "forest", name: "Forest walk.jpg", asset: "forest.jpg" },
  { key: "market", name: "Saturday market.jpg", asset: "market.jpg" },
  { key: "city", name: "Brick stairway.jpg", asset: "city.jpg" },
  { key: "cat", name: "Afternoon nap.jpg", asset: "cat.jpg" },
  { key: "desk", name: "Weekend plans.jpg", asset: "desk.jpg" },
] as const;

export const sampleFiles = [
  ...photoSamples.map((photo) => ({
    ...photo,
    mimeType: "image/jpeg",
    viewerKind: "image" as const,
  })),
  {
    // A camera RAW photo: the viewer shows the JPEG the worker saves.
    key: "raw",
    name: "Lisbon beach.NEF",
    mimeType: "application/octet-stream",
    viewerKind: "image",
    asset: "demo/img-4228.jpg",
  },
  {
    key: "film",
    name: "Morning light.mp4",
    mimeType: "video/mp4",
    viewerKind: "video",
    asset: "film.mp4",
  },
  {
    key: "audio",
    name: "A quiet morning.wav",
    mimeType: "audio/wav",
    viewerKind: "audio",
    asset: "audio.wav",
  },
  {
    key: "guide",
    name: "Copy of Dark Suppliers.pdf",
    mimeType: "application/pdf",
    viewerKind: "pdf",
    asset: "guide.pdf",
  },
  {
    key: "notes",
    name: "Trip notes.md",
    mimeType: "text/markdown",
    viewerKind: "text",
    asset: "notes.md",
  },
  {
    key: "documents-zip",
    name: "Trip documents WWWWWW.zip",
    mimeType: "application/zip",
    viewerKind: null,
    asset: "sample.zip",
  },
  {
    key: "unknown",
    name: "Project backup 😀😀😀😀😀😀.bin",
    mimeType: "application/octet-stream",
    viewerKind: null,
    asset: "backup.bin",
  },
] as const;

/** What the worker reads from inside sample files, by asset, for text search. */
export const sampleText: Record<string, string> = {
  "notes.md":
    "Summer trip\n\nTake the coastal path before breakfast.\n\n- Pack the camera and a spare battery.\n- Meet at the lighthouse at 08:30.\n- Keep the afternoon free for the beach.\n\nThese are sample files for the frontend preview.",
  "guide.pdf": "Summer trip\nA sample PDF for the frontend preview.",
};
