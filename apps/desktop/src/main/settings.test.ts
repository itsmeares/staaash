import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const paths = vi.hoisted(() => ({ userData: "" }));
vi.mock("electron", () => ({
  app: { getPath: () => paths.userData },
  safeStorage: { isEncryptionAvailable: () => false },
}));

const { loadSettings, saveSettings } = await import("./settings");

beforeEach(async () => {
  paths.userData = await mkdtemp(path.join(os.tmpdir(), "settings-"));
});

afterEach(async () => {
  await rm(paths.userData, { recursive: true, force: true });
});

it("keeps the last of two settings written at once", async () => {
  const settings = loadSettings();
  await Promise.all([
    saveSettings({ ...settings, userId: "first" }),
    saveSettings({ ...settings, userId: "second" }),
  ]);
  const saved = JSON.parse(
    await readFile(path.join(paths.userData, "settings.json"), "utf8"),
  );
  expect(saved.userId).toBe("second");
});
