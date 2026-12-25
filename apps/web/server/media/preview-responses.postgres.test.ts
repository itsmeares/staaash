import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { beforeAll, expect, it } from "vite-plus/test";

import { filesRepository } from "../files/repository";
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
import { assertStorageEntityReadable } from "../storage-read-guard";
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
  return (await filesRepository.findFileById(id))!;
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

it("refuses a thumbnail with the same error as checking the file and then the thumbnail", async () => {
  const file = await store("held.jpg", "image/jpeg");
  const missing = await store("held-without-thumbnail.jpg", "image/jpeg");
  const thumbnail = await addPreview(file.id, "thumbnail");
  const neighbour = await createOwner();
  const ready = await createThumbnailResponse({ request: request(), file });
  await ready.text();
  const etag = ready.headers.get("etag");
  await sql(`DELETE FROM "BackgroundJob"`);

  const block = async (entityType: string, entityId: string, status: string) =>
    insert("StorageMutationEntity", {
      mutationId: (
        await insert("StorageMutation", {
          ownerUserId: owner.id,
          kind: "file_move",
          status,
          intentJson: {},
        })
      ).id,
      entityType,
      entityId,
      preRevision: 0,
      postRevision: 0,
    });
  const recover = async (ownerUserId: string, wholeDrive = false) => {
    const { id } = await insert("StorageMutation", {
      ownerUserId,
      kind: "legacy_recovery",
      status: "recovery_required",
      intentJson: {},
    });
    if (wholeDrive)
      await insert("StorageMutationResource", {
        mutationId: id,
        resourceKey: "storage:global-recovery",
        fenceToken: 0,
      });
  };
  const blockFile = (status = "running") => block("file", file.id, status);
  const blockThumbnail = (status = "running") =>
    block("derivative", thumbnail.id, status);
  const recoverOwner = () => recover(owner.id);
  const recoverDrive = () => recover(neighbour.id, true);

  const refusal = (answer: Promise<unknown>) =>
    answer.then(
      () => null,
      ({ status, code, message, mutationId, details }) => ({
        status,
        code,
        message,
        mutationId,
        details,
      }),
    );
  const cases: [string, boolean, (() => Promise<unknown>)[]][] = [
    ...[
      "prepared",
      "running",
      "retrying",
      "metadata_committed",
      "finalizing",
      "recovery_required",
    ].flatMap((status): typeof cases => [
      [`file ${status}`, true, [() => blockFile(status)]],
      [`thumbnail ${status}`, true, [() => blockThumbnail(status)]],
    ]),
    ["owner recovery", true, [recoverOwner]],
    ["drive recovery", true, [recoverDrive]],
    ["thumbnail and file", true, [blockThumbnail, blockFile]],
    ["owner recovery and file", true, [recoverOwner, blockFile]],
    ["thumbnail and owner recovery", true, [blockThumbnail, recoverOwner]],
    ["thumbnail and drive recovery", true, [blockThumbnail, recoverDrive]],
    [
      "finished changes",
      false,
      [() => blockFile("succeeded"), () => blockThumbnail("aborted")],
    ],
    ["another owner's recovery", false, [() => recover(neighbour.id)]],
  ];
  for (const [name, blocked, setUp] of cases) {
    for (const step of setUp) await step();
    const expected = await refusal(
      assertStorageEntityReadable("file", file.id).then(() =>
        assertStorageEntityReadable("derivative", thumbnail.id),
      ),
    );
    expect(Boolean(expected), name).toBe(blocked);
    for (const headers of [{}, { "if-none-match": etag }])
      expect(
        await refusal(
          createThumbnailResponse({ request: request(headers), file }).then(
            (response) => response.text(),
          ),
        ),
        name,
      ).toEqual(expected);
    await sql(`DELETE FROM "StorageMutation"`);
  }

  for (const setUp of [
    () => block("file", missing.id, "running"),
    recoverOwner,
    recoverDrive,
  ]) {
    await setUp();
    const expected = await refusal(
      assertStorageEntityReadable("file", missing.id),
    );
    expect(expected).toMatchObject({ status: 503 });
    expect(
      await refusal(
        createThumbnailResponse({ request: request(), file: missing }),
      ),
    ).toEqual(expected);
    await sql(`DELETE FROM "StorageMutation"`);
  }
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
