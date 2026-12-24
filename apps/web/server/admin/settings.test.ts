import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  findUnique: vi.fn(),
  renameDrive: vi.fn(),
  countFiles: vi.fn(),
  enqueueCheck: vi.fn(),
  notifyUpdateState: vi.fn(),
  scheduleRead: vi.fn(),
}));
vi.mock("@staaash/db/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@staaash/db/client")>();
  const { fakePool } = await import("@staaash/db/fake-pool");
  const db = original.createDb(
    fakePool({
      SystemSettings: (query, values) => {
        if (query.startsWith("select")) return mocks.findUnique();
        const columns = query.slice(0, query.indexOf(")")).match(/"\w+"/g)!;
        mocks.save(
          Object.fromEntries(
            columns.slice(1).map((name, i) => [name.slice(1, -1), values[i]]),
          ),
        );
      },
      Instance: (_, values) => {
        mocks.renameDrive(values[0]);
        return { id: "singleton" };
      },
      File: async (_, values) => ({ count: await mocks.countFiles(values) }),
    }),
  );
  return { ...original, getDb: () => db };
});
vi.mock("@staaash/db/instance", () => ({
  notifyUpdateStateChanged: mocks.notifyUpdateState,
}));
vi.mock("@staaash/db/file-text", () => ({
  scheduleFileTextRead: mocks.scheduleRead,
}));
vi.mock("@staaash/db/backups", () => ({
  forgetPlannedBackup: async () => {},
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
  });

  it("renames the drive with the other settings", async () => {
    const data = form();
    data.set("instanceName", "  remote-drive  ");
    const result = await saveSystemSettings(Object.fromEntries(data));
    expect(result.values?.instanceName).toBe("remote-drive");
    expect(mocks.renameDrive).toHaveBeenCalledWith("remote-drive");
    expect(mocks.save.mock.calls[0][0]).not.toHaveProperty("instanceName");
  });

  it("leaves two-step sign-in for everyone alone when it was not touched", async () => {
    mocks.findUnique.mockResolvedValue({ ...defaults, requireTwoStep: true });
    const data = form();
    data.delete("requireTwoStep");
    const untouched = await saveSystemSettings(Object.fromEntries(data));
    expect(mocks.save.mock.calls[0][0].requireTwoStep).toBeUndefined();
    expect(untouched.values?.requireTwoStep).toBe("on");

    data.set("requireTwoStep", "");
    const off = await saveSystemSettings(Object.fromEntries(data));
    expect(mocks.save.mock.calls[1][0].requireTwoStep).toBe(false);
    expect(off.values?.requireTwoStep).toBe("");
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
    expect(mocks.renameDrive).not.toHaveBeenCalled();
  });

  it.each(integerFields)(
    "rejects database integer overflow for %s before writing",
    async (field) => {
      const data = form();
      data.set(field, "2147483648");
      const result = await saveSystemSettings(Object.fromEntries(data));
      expect(result.fieldErrors?.[field]).toBe("Use 2,147,483,647 or less.");
      expect(result.success).toBeUndefined();
      expect(mocks.save).not.toHaveBeenCalled();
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
      expect(mocks.save).not.toHaveBeenCalled();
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
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save.mock.calls[0][0]).toMatchObject({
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
    expect(mocks.save).not.toHaveBeenCalled();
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
    expect(mocks.save).toHaveBeenCalledTimes(1);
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
    expect(mocks.save.mock.calls[0][0]).toMatchObject({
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
    expect(mocks.save.mock.calls.at(-1)![0]).toMatchObject({
      updateChannel: "rc",
      updateCheckEnabled: true,
    });
    expect(mocks.enqueueCheck).toHaveBeenCalledTimes(1);
  });

  it("tells open pages when update checks are switched off", async () => {
    const data = form();
    data.set("updateCheckEnabled", "");
    await saveSystemSettings(Object.fromEntries(data));
    expect(mocks.save.mock.calls.at(-1)![0]).toMatchObject({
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
    expect(mocks.save.mock.calls.at(-1)![0]).toMatchObject({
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
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("asks before fewer trash days delete trashed files", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-14T12:00:00.000Z") });
    mocks.countFiles.mockResolvedValue(3);
    const data = form();
    data.set("trashRetentionDays", "7");
    const asked = await saveSystemSettings(Object.fromEntries(data));
    expect(asked).toEqual({ confirmTrashCleanup: 3 });
    expect(mocks.countFiles).toHaveBeenCalledWith([
      new Date("2026-12-07T12:00:00.000Z"),
      new Date("2026-11-14T12:00:00.000Z"),
    ]);
    expect(mocks.save).not.toHaveBeenCalled();

    data.set("confirmTrashCleanup", "yes");
    const saved = await saveSystemSettings(Object.fromEntries(data));
    expect(saved.values?.trashRetentionDays).toBe("7");
    expect(mocks.save.mock.calls[0][0]).toMatchObject({
      trashRetentionDays: 7,
    });
    expect(mocks.save.mock.calls[0][0]).not.toHaveProperty(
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
    expect(mocks.save.mock.calls.at(-1)![0].updateChannel).toBeNull();
  });
});

describe("admin settings defaults", () => {
  it("resets to the column defaults", () => {
    const schema = readFileSync(
      path.resolve(__dirname, "../../../../packages/db/schema.sql"),
      "utf8",
    );
    const table = schema.match(
      /CREATE TABLE public\."SystemSettings" \(([\s\S]*?)\n\);/,
    )![1]!;
    const columns = Object.fromEntries(
      [
        ...table.matchAll(
          /^ +"?(\w+)"? .*?(?: DEFAULT (.*?))?(?: NOT NULL)?,$/gm,
        ),
      ]
        .filter(([, name]) => name! in SETTINGS_DEFAULTS)
        .map(([, name, value]) => [
          name,
          value === undefined
            ? null
            : value === "true" || value === "false"
              ? value === "true"
              : value.startsWith("ARRAY[")
                ? [...value.matchAll(/'(.*?)'/g)].map(([, item]) => item)
                : value.replace(/^'(.*)'::\w+$/, "$1"),
        ]),
    );
    expect(Object.keys(columns).sort()).toEqual(
      Object.keys(SETTINGS_DEFAULTS).sort(),
    );
    const { instanceName: _, ...values } = toSettingsValues(columns);
    expect(values).toEqual(SETTINGS_DEFAULTS);
  });
});
