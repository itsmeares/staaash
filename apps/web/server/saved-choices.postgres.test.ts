import { randomUUID } from "node:crypto";

import {
  readInstanceUpdateState,
  writeInstanceUpdateCheck,
} from "@staaash/db/instance";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { getAdminJobEvents, getAdminProblemJobIds } from "./admin/jobs";
import {
  saveOwnerOnboardingSettings,
  saveSystemSettings,
} from "./admin/settings";
import { authService } from "./auth/service";
import {
  createFolder,
  createInstance,
  createOwner,
  createStoredFile,
  insert,
  row,
  rows,
  sql,
} from "./plain-sql.test-helper";
import { filesService } from "./files/service";
import { loadFilesViewProps } from "./files/view-props";
import { retrievalService } from "./retrieval/service";
import { sharingService } from "./sharing/service";

const DAY_MS = 24 * 60 * 60 * 1000;

let owner: Awaited<ReturnType<typeof createOwner>>;

beforeEach(async () => {
  await sql(`DO $$ BEGIN EXECUTE (
    SELECT 'TRUNCATE ' || string_agg(oid::regclass::text, ', ')
      FROM pg_class
     WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
       AND relname <> '_prisma_migrations'); END $$`);
  await createInstance();
  owner = await createOwner();
  await sql(`UPDATE "User" SET "isOwner" = true, "isAdmin" = true`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("adds, pins, unpins and removes favorites", async () => {
  const folder = await createFolder(owner, owner.rootId, "Trip");
  const file = await createStoredFile(owner, owner.rootId, "a.txt");
  const onFile = { ...owner.actor, fileId: file.id };
  const onFolder = { ...owner.actor, folderId: folder.id };
  for (const { table, item, favorite, pin } of [
    {
      table: "FavoriteFile",
      item: { userId: owner.id, fileId: file.id },
      favorite: (isFavorite: boolean) =>
        retrievalService.setFileFavorite({ ...onFile, isFavorite }),
      pin: (quickAccessPinned: boolean) =>
        retrievalService.setFileFavoriteQuickAccess({
          ...onFile,
          quickAccessPinned,
        }),
    },
    {
      table: "FavoriteFolder",
      item: { userId: owner.id, folderId: folder.id },
      favorite: (isFavorite: boolean) =>
        retrievalService.setFolderFavorite({ ...onFolder, isFavorite }),
      pin: (quickAccessPinned: boolean) =>
        retrievalService.setFolderFavoriteQuickAccess({
          ...onFolder,
          quickAccessPinned,
        }),
    },
  ]) {
    await expect(pin(true)).rejects.toThrow();
    await favorite(true);
    await pin(true);
    // Pressing the star twice keeps the first date and the pin.
    const [first] = await rows(table);
    expect(first).toMatchObject({
      ...item,
      quickAccessPinnedAt: expect.any(String),
    });
    await favorite(true);
    expect(await rows(table)).toEqual([first]);
    await pin(false);
    expect(await rows(table)).toEqual([
      { ...first, quickAccessPinnedAt: null },
    ]);
    await favorite(false);
    expect(await rows(table)).toEqual([]);
    await favorite(false);
  }
  await expect(
    retrievalService.setFileFavorite({
      ...(await createOwner()).actor,
      fileId: file.id,
      isFavorite: true,
    }),
  ).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
});

it("shows the open folder and the folders in it as favorites", async () => {
  const trip = await createFolder(owner, owner.rootId, "Trip");
  const inside = await createFolder(owner, trip.id, "Photos");
  await createFolder(owner, trip.id, "Plain");
  for (const { id } of [trip, inside])
    await retrievalService.setFolderFavorite({
      ...owner.actor,
      folderId: id,
      isFavorite: true,
    });
  const props = await loadFilesViewProps({
    ...owner.actor,
    listing: await filesService.getFilesListing({
      ...owner.actor,
      folderId: trip.id,
    }),
    baseUrl: "http://localhost",
    showFolderPreviews: false,
  });
  expect(props.favoriteFolderIds.sort()).toEqual([trip.id, inside.id].sort());
});

it("changes only the account fields it was given", async () => {
  const member = await createOwner();
  const before = await row("User", member.id);
  expect(
    await authService.updateUser(owner.id, member.id, {
      displayName: "Pat",
      storageLimitBytes: 12_000_000_000n,
    }),
  ).toMatchObject({ id: member.id, displayName: "Pat" });
  const after = await row("User", member.id);
  expect({ ...after, updatedAt: null }).toEqual({
    ...before,
    displayName: "Pat",
    storageLimitBytes: 12_000_000_000,
    updatedAt: null,
  });
  expect(String(after!.updatedAt) > String(before!.updatedAt)).toBe(true);
  await expect(
    authService.updateUser(owner.id, member.id, {
      email: before!.email as string,
    }),
  ).resolves.toMatchObject({ displayName: "Pat" });
  await expect(
    authService.updateUser(owner.id, member.id, {
      email: `${owner.id}@plain-sql.test`,
    }),
  ).rejects.toMatchObject({ code: "USER_ALREADY_EXISTS" });
  await expect(
    authService.updateUser(owner.id, "missing", {}),
  ).rejects.toMatchObject({ code: "USER_NOT_FOUND" });
});

it("saves each preference on its own", async () => {
  const saved = await authService.savePreferences(owner.id, {
    theme: "dark",
    displayName: "Sam",
  });
  expect(saved).toMatchObject({
    theme: "dark",
    startPage: "files",
    clockFormat: "24h",
    onboardingCompletedAt: expect.any(Date),
  });
  const [first] = await rows("UserPreference");
  await authService.savePreferences(owner.id, {
    showFolderPreviews: false,
    avatarUrl: "/avatar.png",
  });
  const all = await rows("UserPreference");
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({
    id: first!.id,
    theme: "dark",
    showFolderPreviews: false,
    timeZone: first!.timeZone,
  });
  expect(await row("User", owner.id)).toMatchObject({
    displayName: "Sam",
    avatarUrl: "/avatar.png",
  });
  await authService.savePreferences(owner.id, { displayName: "" });
  expect(await row("User", owner.id)).toMatchObject({ displayName: null });
});

it("signs a person out everywhere and leaves the others alone", async () => {
  const member = await createOwner();
  const session = (userId: string, values = {}) =>
    insert("Session", {
      userId,
      tokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + DAY_MS),
      ...values,
    });
  const mine = await session(owner.id);
  const first = await session(member.id);
  const second = await session(member.id);
  const ended = await session(member.id, { revokedAt: "2026-01-01T00:00:00Z" });
  await authService.revokeAllUserSessions(owner.id, member.id, mine.id);
  const revoked = async (id: string) =>
    (await row("Session", id))!.revokedAt as string | null;
  expect(await revoked(mine.id)).toBeNull();
  expect(await revoked(first.id)).toBeTruthy();
  expect(await revoked(second.id)).toBeTruthy();
  expect(await revoked(ended.id)).toContain("2026-01-01");
});

it("ends the other sign-ins when a temporary password is replaced", async () => {
  await sql(`UPDATE "User" SET "passwordChangeRequiredAt" = now(),
    "temporaryPasswordIssuedAt" = now(), "temporaryPasswordIssuedByUserId" = id`);
  const session = () =>
    insert("Session", {
      userId: owner.id,
      tokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + DAY_MS),
    });
  const mine = await session();
  const other = await session();
  const password = "a-new-password-1";
  await authService.changeRequiredPassword(owner.id, mine.id, {
    password,
    confirmPassword: password,
  });
  const saved = await row("User", owner.id);
  expect(saved).toMatchObject({
    passwordChangeRequiredAt: null,
    temporaryPasswordIssuedAt: null,
    temporaryPasswordIssuedByUserId: null,
  });
  expect(saved!.passwordHash).not.toBe("test-only");
  expect((await row("Session", mine.id))!.revokedAt).toBeNull();
  expect((await row("Session", other.id))!.revokedAt).toBeTruthy();
});

it("asks before fewer trash days delete files, then saves every setting", async () => {
  const onboarding = {
    mediaPreviewEnabled: true,
    mediaPreviewGenerateOnUpload: true,
    mediaPreviewGenerateOnFirstView: true,
    mediaPreviewGenerateOnShare: true,
    updateCheckEnabled: true,
  };
  await saveOwnerOnboardingSettings({ ...onboarding, timeZone: "Asia/Tokyo" });
  await saveOwnerOnboardingSettings({
    ...onboarding,
    mediaPreviewEnabled: false,
    timeZone: "Europe/Istanbul",
  });
  expect(await rows("SystemSettings")).toMatchObject([
    {
      timeZone: "Europe/Istanbul",
      mediaPreviewEnabled: false,
      trashRetentionDays: 30,
    },
  ]);
  await createStoredFile(owner, owner.rootId, "old.txt", {
    deletedAt: new Date(Date.now() - 20 * DAY_MS),
  });
  const values = {
    instanceName: "Family drive",
    sessionMaxAgeDays: "30",
    maxUploadBytes: "7000000000",
    uploadTimeoutMinutes: "15",
    uploadStagingRetentionHours: "24",
    resumableMaxReservedBytesPerUser: "8000000000",
    resumableMaxReservedBytesInstance: "90000000000",
    workerHeartbeatMaxAgeSeconds: "60",
    updateCheckEnabled: "on",
    updateChannel: "rc",
    updateCheckRepository: "example/drive",
    timeZone: "Asia/Tokyo",
    maintenanceRunTime: "03:30",
    mediaPreviewThresholdBytes: "1000",
    mediaPreviewRetentionDays: "0",
    mediaPreviewMaxHeight: "720",
    zipArchiveRetentionDays: "3",
    fileVersionRetentionDays: "9",
    trashRetentionDays: "10",
    mediaPreviewCrf: "20",
    ocrMode: "auto",
    ocrLanguages: "tur,eng",
  };
  expect(await saveSystemSettings(values)).toEqual({ confirmTrashCleanup: 1 });
  expect(await row("Instance", "singleton")).toMatchObject({
    name: "Test drive",
  });

  expect(
    await saveSystemSettings({ ...values, confirmTrashCleanup: "yes" }),
  ).toMatchObject({ success: true });
  expect(await row("Instance", "singleton")).toMatchObject({
    name: "Family drive",
  });
  expect(await row("SystemSettings", "singleton")).toMatchObject({
    maxUploadBytes: 7_000_000_000,
    resumableMaxReservedBytesInstance: 90_000_000_000,
    updateChannel: "rc",
    trashRetentionDays: 10,
    mediaThumbnailsEnabled: false,
    ocrMode: null,
    ocrLanguages: ["eng", "tur"],
  });
  // All or nothing: without a drive to rename, no setting changes either.
  await sql(`DELETE FROM "Instance"`);
  await expect(
    saveSystemSettings({ ...values, mediaPreviewCrf: "30" }),
  ).rejects.toThrow();
  expect(await row("SystemSettings", "singleton")).toMatchObject({
    mediaPreviewCrf: 20,
  });
  // The new channel and the new languages both start their job right away.
  expect(
    (await rows("BackgroundJob", `true ORDER BY kind`)).map((job) => job.kind),
  ).toEqual(["file.text.read", "update.check"]);
});

it("makes a sign-in secret once and keeps it", async () => {
  await sql(`UPDATE "Instance" SET "authSecret" = ''`);
  vi.stubEnv("AUTH_SECRET", "");
  const read = async () => {
    vi.resetModules();
    return (await import("./settings")).getAuthSecret();
  };
  const secret = await read();
  expect(secret).toMatch(/^[0-9a-f]{64}$/);
  expect(await row("Instance", "singleton")).toMatchObject({
    authSecret: secret,
  });
  expect(await read()).toBe(secret);
});

it("deletes a share link for good", async () => {
  const file = await createStoredFile(owner, owner.rootId, "a.txt");
  const link = () =>
    insert("ShareLink", {
      createdByUserId: owner.id,
      targetType: "file",
      fileId: file.id,
      tokenLookupKey: randomUUID(),
      tokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + DAY_MS),
    });
  const first = await link();
  const second = await link();
  await sharingService.deleteShare({ ...owner.actor, shareId: first.id });
  expect(await rows("ShareLink")).toMatchObject([{ id: second.id }]);
  await expect(
    sharingService.deleteShare({ ...owner.actor, shareId: first.id }),
  ).rejects.toThrow();
});

it("lists the jobs that need the owner and what happened to each", async () => {
  const job = (
    id: string,
    status: string,
    kind = "media.derivative.generate",
  ) =>
    insert("BackgroundJob", {
      id,
      kind,
      status,
      payloadJson: { kind: "thumbnail" },
      runAt: new Date(),
    });
  await job("b", "dead");
  await job("a", "failed");
  await job("c", "queued");
  await job("d", "dead", "zip.archive.generate");
  expect(await getAdminProblemJobIds("media.derivative.generate")).toEqual([
    "a",
    "b",
  ]);
  for (const [index, message] of ["first", "second"].entries())
    await insert("BackgroundJobEvent", {
      jobId: "d",
      type: "retry",
      message,
      metadataJson: {},
      createdAt: new Date(Date.UTC(2026, 0, 1 + index)),
    });
  expect((await getAdminJobEvents("d")).map((event) => event.message)).toEqual([
    "first",
    "second",
  ]);
  expect(await getAdminJobEvents("missing")).toEqual([]);
});

it("keeps the known releases when an update check fails", async () => {
  const releases = [
    {
      version: "9.0.0",
      name: "9.0.0",
      url: "https://releases.example",
      notes: "New",
      publishedAt: "2026-05-01T00:00:00.000Z",
    },
  ];
  const checkedAt = new Date("2026-05-04T03:02:01.000Z");
  await writeInstanceUpdateCheck({ checkedAt, releases });
  const saved = await readInstanceUpdateState();
  expect(saved).toMatchObject({
    lastUpdateCheckAt: checkedAt,
    updateCheckError: null,
    updateReleases: releases,
  });
  const failedAt = new Date("2026-05-05T03:02:01.000Z");
  await writeInstanceUpdateCheck({ checkedAt: failedAt, error: "offline" });
  expect(await readInstanceUpdateState()).toEqual({
    ...saved,
    lastUpdateCheckAt: failedAt,
    updateCheckError: "offline",
  });
});
