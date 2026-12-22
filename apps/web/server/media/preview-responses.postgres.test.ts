import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { beforeAll, expect, it } from "vite-plus/test";

import { prismaFilesRepository } from "../files/repository";
import {
  createInstance,
  createOwner,
  createStoredFile,
  insert,
  row,
  rows,
  sql,
} from "../plain-sql.test-helper";
import { getStoragePath } from "../storage";
import {
  createInlineContentResponse,
  createPhotoPreviewResponse,
  createThumbnailResponse,
} from "./derivative-content-response";

const PROFILES = {
  preview: "preview-1080p",
  photo: "photo-jpeg",
  thumbnail: "thumb-480",
};

const request = (headers = {}) =>
  new Request("https://drive.example/file", { headers });

let owner: Awaited<ReturnType<typeof createOwner>>;

beforeAll(async () => {
  await createInstance();
  owner = await createOwner();
});

const store = async (name: string, mimeType: string) => {
  const { id } = await createStoredFile(owner, owner.rootId, name, {
    mimeType,
  });
  return (await prismaFilesRepository.findFileById(id))!;
};

const addPreview = async (
  fileId: string,
  kind: keyof typeof PROFILES,
  values = {},
) => {
  const storageKey = `derivatives/${fileId}/${kind}`;
  await mkdir(path.dirname(getStoragePath(storageKey)), { recursive: true });
  await writeFile(getStoragePath(storageKey), `small ${kind}`);
  return insert("MediaDerivative", {
    fileId,
    kind,
    profile: PROFILES[kind],
    status: "ready",
    storageKey,
    mimeType: kind === "preview" ? "video/mp4" : "image/jpeg",
    sizeBytes: `small ${kind}`.length,
    generatedAt: new Date(),
    ...values,
  });
};

const jobs = async () =>
  (await rows("BackgroundJob", 'true ORDER BY "createdAt"')).map(
    ({ payloadJson }) => payloadJson,
  );

/** The time of a view is saved without making the answer wait for it. */
const viewedAt = async (id: string) => {
  for (let tries = 0; tries < 50; tries += 1) {
    const { lastViewedAt } = (await row("MediaDerivative", id))!;
    if (lastViewedAt) return lastViewedAt;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return null;
};

it("shows a thumbnail once it is ready and asks for one when it is not", async () => {
  const file = await store("photo.jpg", "image/jpeg");
  await expect(
    createThumbnailResponse({ request: request(), file }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    createThumbnailResponse({ request: request(), file }),
  ).rejects.toMatchObject({ status: 404 });
  expect(await jobs()).toEqual([
    {
      fileId: file.id,
      kind: "thumbnail",
      profile: "thumb-480",
      reason: "first-view",
    },
  ]);

  const thumbnail = await addPreview(file.id, "thumbnail");
  const response = await createThumbnailResponse({ request: request(), file });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("small thumbnail");
  const again = await createThumbnailResponse({
    request: request({ "if-none-match": response.headers.get("etag") }),
    file,
  });
  expect(again.status).toBe(304);
  expect(await viewedAt(thumbnail.id)).toBeTruthy();
});

it("does not ask again for a thumbnail that failed", async () => {
  await sql(`DELETE FROM "BackgroundJob"`);
  const file = await store("broken.jpg", "image/jpeg");
  await addPreview(file.id, "thumbnail", {
    status: "failed",
    storageKey: null,
    sizeBytes: null,
  });
  await expect(
    createThumbnailResponse({ request: request(), file }),
  ).rejects.toMatchObject({ status: 404 });
  expect(await jobs()).toEqual([]);
});

it("plays the smaller copy of a video when there is one", async () => {
  await sql(`DELETE FROM "BackgroundJob"`);
  const file = await store("film.mp4", "video/mp4");
  const original = await createInlineContentResponse({
    request: request(),
    file,
  });
  expect(await original.text()).toBe("bytes of film.mp4");

  const waiting = await addPreview(file.id, "preview", {
    status: "queued",
    storageKey: null,
  });
  const meanwhile = await createInlineContentResponse({
    request: request(),
    file,
  });
  expect(await meanwhile.text()).toBe("bytes of film.mp4");
  expect(await jobs()).toEqual([]);

  await sql(`DELETE FROM "MediaDerivative" WHERE id = $1`, [waiting.id]);
  const copy = await addPreview(file.id, "preview");
  const part = await createInlineContentResponse({
    request: request({ range: "bytes=0-4" }),
    file,
  });
  expect(part.status).toBe(206);
  expect(await part.text()).toBe("small");
  expect(await viewedAt(copy.id)).toBeTruthy();
});

it("opens a camera photo through its picture and asks for a missing one", async () => {
  await sql(`DELETE FROM "BackgroundJob"`);
  const file = await store("raw.heic", "image/heic");
  await expect(
    createPhotoPreviewResponse({ request: request(), file }),
  ).rejects.toMatchObject({ status: 503 });
  expect(await jobs()).toMatchObject([{ fileId: file.id, kind: "photo" }]);
  await addPreview(file.id, "photo");
  const response = await createInlineContentResponse({
    request: request(),
    file,
  });
  expect(await response.text()).toBe("small photo");
});
