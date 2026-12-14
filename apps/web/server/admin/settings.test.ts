import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  upsert: vi.fn(),
  findUnique: vi.fn(),
  updateInstance: vi.fn(),
  transaction: vi.fn(),
  countFiles: vi.fn(),
  enqueueCheck: vi.fn(),
  notifyUpdateState: vi.fn(),
  scheduleRead: vi.fn(),
}));
vi.mock("@staaash/db/client", () => ({
  getPrisma: () => ({
    systemSettings: { upsert: mocks.upsert, findUnique: mocks.findUnique },
    instance: { update: mocks.updateInstance },
    $transaction: mocks.transaction,
    file: { count: mocks.countFiles },
  }),
}));
vi.mock("@staaash/db/instance", () => ({
  notifyUpdateStateChanged: mocks.notifyUpdateState,
}));
vi.mock("@staaash/db/file-text", () => ({
  scheduleFileTextRead: mocks.scheduleRead,
}));
vi.mock("@/server/admin/updates", () => ({
  enqueueAdminUpdateCheck: mocks.enqueueCheck,
}));

import { saveSystemSettings } from "@/server/admin/settings";
import {
  SETTINGS_DEFAULTS,
  settingsSchema,
  toSettingsValues,
} from "@/server/admin/settings-schema";

const defaults = {
  instanceName: "Sample Drive",
  sessionMaxAgeDays: 30,
  shareMaxAgeDays: 30,
  maxUploadBytes: 10737418240n,
  uploadTimeoutMinutes: 60,
  uploadStagingRetentionHours: 2,
  resumableMaxReservedBytesPerUser: 21474836480n,
  resumableMaxReservedBytesInstance: 107374182400n,
  workerHeartbeatMaxAgeSeconds: 120,
  updateCheckEnabled: true,
  updateChannel: null,
  updateCheckRepository: "owner/repo",
  timeZone: "Europe/London",
  maintenanceRunTime: "02:00",
  mediaThumbnailsEnabled: true,
  mediaPreviewEnabled: true,
  mediaPreviewGenerateOnUpload: false,
  mediaPreviewGenerateOnFirstView: true,
  mediaPreviewGenerateOnShare: true,
  mediaPreviewThresholdBytes: 367001600n,
  mediaPreviewRetentionDays: 14,
  mediaPreviewMaxHeight: 1080,
  zipArchiveRetentionDays: 7,
  fileVersionRetentionDays: 30,
  trashRetentionDays: 30,
  mediaPreviewCrf: 22,
  ocrMode: null,
  ocrLanguages: ["eng"],
};
const form = () => {
  const data = new FormData();
  for (const [key, value] of Object.entries(toSettingsValues(defaults))) {
    if (value !== "") data.set(key, value);
  }
  return data;
};
const integerFields = [
  "sessionMaxAgeDays",
  "shareMaxAgeDays",
  "uploadTimeoutMinutes",
  "uploadStagingRetentionHours",
  "workerHeartbeatMaxAgeSeconds",
  "mediaPreviewRetentionDays",
  "mediaPreviewMaxHeight",
  "zipArchiveRetentionDays",
] as const;
const byteFields = [
  "maxUploadBytes",
  "resumableMaxReservedBytesPerUser",
  "resumableMaxReservedBytesInstance",
  "mediaPreviewThresholdBytes",
] as const;

describe("admin settings validation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findUnique.mockResolvedValue(defaults);
    mocks.transaction.mockImplementation((writes) => Promise.all(writes));
  });

  it("renames the drive in the same write as the other settings", async () => {
    const data = form();
    data.set("instanceName", "  remote-drive  ");
    const result = await saveSystemSettings(Object.fromEntries(data));
    expect(result.values?.instanceName).toBe("remote-drive");
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.updateInstance).toHaveBeenCalledWith({
      where: { id: "singleton" },
      data: { name: "remote-drive" },
    });
    expect(mocks.upsert.mock.calls[0][0].update).not.toHaveProperty(
      "instanceName",
    );
  });

  it("keeps the setup rules for the drive name", async () => {
    for (const [name, message] of [
      ["   ", "Give your drive a name."],
      ["x".repeat(81), "Use 80 characters or fewer."],
    ]) {
      const data = form();
      data.set("instanceName", name);
      const result = await saveSystemSettings(Object.fromEntries(data));
      expect(result.fieldErrors?.instanceName).toBe(message);
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each(integerFields)(
    "rejects database integer overflow for %s before writing",
    async (field) => {
      const data = form();
      data.set(field, "2147483648");
      const result = await saveSystemSettings(Object.fromEntries(data));
      expect(result.fieldErrors?.[field]).toBe("Use 2,147,483,647 or less.");
      expect(result.success).toBeUndefined();
      expect(mocks.upsert).not.toHaveBeenCalled();
      expect(settingsSchema.shape[field].safeParse("2147483647").success).toBe(
        true,
      );
    },
  );

  it.each(byteFields)(
    "rejects signed bigint overflow for %s without losing precision",
    async (field) => {
      const data = form();
      data.set(field, "9223372036854775808");
      const result = await saveSystemSettings(Object.fromEntries(data));
      expect(result.fieldErrors?.[field]).toContain(
        "9,223,372,036,854,775,807",
      );
      expect(mocks.upsert).not.toHaveBeenCalled();
      const boundary = settingsSchema.shape[field].parse("9223372036854775807");
      expect(boundary).toBe(9223372036854775807n);
    },
  );

  it("accepts a corrected submission and returns its canonical saved values", async () => {
    const invalid = form();
    invalid.set("workerHeartbeatMaxAgeSeconds", "2147483648");
    await saveSystemSettings(Object.fromEntries(invalid));
    const corrected = form();
    corrected.set("workerHeartbeatMaxAgeSeconds", "180");
    corrected.set("timeZone", "America/New_York");
    corrected.set("maintenanceRunTime", "23:59");
    corrected.set("updateCheckRepository", "  owner/updated  ");
    const result = await saveSystemSettings(Object.fromEntries(corrected));
    expect(result.success).toBe(true);
    expect(result.fieldErrors).toBeUndefined();
    expect(result.values).toMatchObject({
      workerHeartbeatMaxAgeSeconds: "180",
      timeZone: "America/New_York",
      maintenanceRunTime: "23:59",
      updateCheckRepository: "owner/updated",
      mediaPreviewGenerateOnUpload: "",
    });
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.upsert.mock.calls[0][0].update).toMatchObject({
      workerHeartbeatMaxAgeSeconds: 180,
      maxUploadBytes: 10737418240n,
      mediaPreviewGenerateOnUpload: false,
    });
  });

  it("reports every invalid field without writing any partial settings", async () => {
    const data = form();
    data.set("workerHeartbeatMaxAgeSeconds", "2147483648");
    data.set("timeZone", "invalid/zone");
    data.set("mediaPreviewCrf", "52");
    const result = await saveSystemSettings(Object.fromEntries(data));
    expect(Object.keys(result.fieldErrors ?? {})).toEqual(
      expect.arrayContaining([
        "workerHeartbeatMaxAgeSeconds",
        "timeZone",
        "mediaPreviewCrf",
      ]),
    );
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("retains retention-zero, CRF and staging admission constraints", async () => {
    const data = form();
    data.set("mediaPreviewRetentionDays", "0");
    data.set("zipArchiveRetentionDays", "0");
    data.set("mediaPreviewCrf", "0");
    expect((await saveSystemSettings(Object.fromEntries(data))).success).toBe(
      true,
    );
    data.set("mediaPreviewRetentionDays", "");
    data.set("mediaPreviewCrf", "52");
    data.set("fileVersionRetentionDays", "3651");
    data.set("resumableMaxReservedBytesPerUser", "1");
    const result = await saveSystemSettings(Object.fromEntries(data));
    expect(result.fieldErrors).toMatchObject({
      mediaPreviewRetentionDays: "Enter a whole number.",
      mediaPreviewCrf: "Use 51 or less.",
      fileVersionRetentionDays: "Use 3,650 or less.",
    });
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    const cross = form();
    cross.set("resumableMaxReservedBytesPerUser", "1");
    cross.set("resumableMaxReservedBytesInstance", "1");
    expect(
      (await saveSystemSettings(Object.fromEntries(cross))).fieldErrors,
    ).toMatchObject({
      resumableMaxReservedBytesPerUser:
        "Per-user staged bytes must allow one maximum-size upload.",
    });
  });

  it("saves thumbnails and smaller video copies as separate switches", async () => {
    const data = form();
    data.delete("mediaPreviewEnabled");
    const result = await saveSystemSettings(Object.fromEntries(data));
    expect(result.success).toBe(true);
    expect(mocks.upsert.mock.calls[0][0].update).toMatchObject({
      mediaThumbnailsEnabled: true,
      mediaPreviewEnabled: false,
    });
  });

  it("checks for updates right away when the channel changes", async () => {
    const same = await saveSystemSettings(Object.fromEntries(form()));
    expect(same.success).toBe(true);
    expect(mocks.enqueueCheck).not.toHaveBeenCalled();

    const data = form();
    data.set("updateChannel", "rc");
    const result = await saveSystemSettings(Object.fromEntries(data));
    expect(result.values?.updateChannel).toBe("rc");
    expect(mocks.upsert.mock.calls.at(-1)![0].update).toMatchObject({
      updateChannel: "rc",
      updateCheckEnabled: true,
    });
    expect(mocks.enqueueCheck).toHaveBeenCalledTimes(1);
  });

  it("tells open pages when update checks are switched off", async () => {
    const data = form();
    data.set("updateCheckEnabled", "");
    await saveSystemSettings(Object.fromEntries(data));
    expect(mocks.upsert.mock.calls.at(-1)![0].update).toMatchObject({
      updateCheckEnabled: false,
    });
    expect(mocks.enqueueCheck).not.toHaveBeenCalled();
    expect(mocks.notifyUpdateState).toHaveBeenCalledTimes(1);
  });

  it("saves scan languages in order and starts scanning when they change", async () => {
    const same = await saveSystemSettings(Object.fromEntries(form()));
    expect(same.success).toBe(true);
    expect(mocks.scheduleRead).not.toHaveBeenCalled();

    const data = form();
    data.set("ocrMode", "all");
    data.set("ocrLanguages", "tur,eng,tur");
    const result = await saveSystemSettings(Object.fromEntries(data));
    expect(result.values).toMatchObject({
      ocrMode: "all",
      ocrLanguages: "eng,tur",
    });
    expect(mocks.upsert.mock.calls.at(-1)![0].update).toMatchObject({
      ocrMode: "all",
      ocrLanguages: ["eng", "tur"],
    });
    expect(mocks.scheduleRead).toHaveBeenCalledTimes(1);
  });

  it("refuses scan languages the image does not ship", async () => {
    for (const languages of ["", "klingon", "eng,xyz"]) {
      const data = form();
      data.set("ocrLanguages", languages);
      const result = await saveSystemSettings(Object.fromEntries(data));
      expect(result.fieldErrors?.ocrLanguages).toBeDefined();
    }
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("asks before fewer trash days delete trashed files", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-14T12:00:00.000Z") });
    mocks.countFiles.mockResolvedValue(3);
    const data = form();
    data.set("trashRetentionDays", "7");
    const asked = await saveSystemSettings(Object.fromEntries(data));
    expect(asked).toEqual({ confirmTrashCleanup: 3 });
    expect(mocks.countFiles).toHaveBeenCalledWith({
      where: {
        deletedAt: {
          lte: new Date("2026-12-07T12:00:00.000Z"),
          gt: new Date("2026-11-14T12:00:00.000Z"),
        },
      },
    });
    expect(mocks.upsert).not.toHaveBeenCalled();

    data.set("confirmTrashCleanup", "yes");
    const saved = await saveSystemSettings(Object.fromEntries(data));
    expect(saved.values?.trashRetentionDays).toBe("7");
    expect(mocks.upsert.mock.calls[0][0].update).toMatchObject({
      trashRetentionDays: 7,
    });
    expect(mocks.upsert.mock.calls[0][0].update).not.toHaveProperty(
      "confirmTrashCleanup",
    );
    vi.useRealTimers();
  });

  it("saves fewer trash days at once when no trashed file is affected", async () => {
    mocks.countFiles.mockResolvedValue(0);
    const data = form();
    data.set("trashRetentionDays", "7");
    expect((await saveSystemSettings(Object.fromEntries(data))).success).toBe(
      true,
    );

    mocks.countFiles.mockClear();
    data.set("trashRetentionDays", "60");
    expect((await saveSystemSettings(Object.fromEntries(data))).success).toBe(
      true,
    );
    expect(mocks.countFiles).not.toHaveBeenCalled();
  });

  it("saves Automatic as no stored channel", async () => {
    const data = form();
    data.set("updateChannel", "auto");
    const result = await saveSystemSettings(Object.fromEntries(data));
    expect(result.values?.updateChannel).toBe("auto");
    expect(mocks.upsert.mock.calls.at(-1)![0].update.updateChannel).toBeNull();
  });
});

describe("admin settings defaults", () => {
  it("resets to the column defaults in schema.prisma", () => {
    const schema = readFileSync(
      path.resolve(__dirname, "../../../../packages/db/prisma/schema.prisma"),
      "utf8",
    );
    const model = schema.match(/model SystemSettings \{([^}]*)\}/)![1]!;
    const columns = Object.fromEntries(
      [...model.matchAll(/^\s*(\w+)\s+\w+\??.*?(?:@default\((.*?)\))?\s*$/gm)]
        .filter(([, name]) => name! in SETTINGS_DEFAULTS)
        .map(([, name, value]) => [
          name,
          value === undefined
            ? null
            : value === "true" || value === "false"
              ? value === "true"
              : value.startsWith("[")
                ? JSON.parse(value)
                : value.replace(/^"|"$/g, ""),
        ]),
    );
    expect(Object.keys(columns).sort()).toEqual(
      Object.keys(SETTINGS_DEFAULTS).sort(),
    );
    const { instanceName: _, ...values } = toSettingsValues(columns);
    expect(values).toEqual(SETTINGS_DEFAULTS);
  });
});
