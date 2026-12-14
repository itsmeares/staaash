import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("electron", () => ({ app: { isPackaged: true } }));

const home = mkdtempSync(path.join(os.tmpdir(), "staaash-home-"));
vi.spyOn(os, "homedir").mockReturnValue(home);

const { pointLinuxEntriesAt, removeOldUpdateCache } = await import("./system");

const platform = process.platform;
let local = "";

const cacheWith = async (...names: string[]) => {
  local = await mkdtemp(path.join(os.tmpdir(), "staaash-local-"));
  vi.stubEnv("LOCALAPPDATA", local);
  Object.defineProperty(process, "platform", { value: "win32" });
  const pending = path.join(local, "desktop-updater", "pending");
  await mkdir(pending, { recursive: true });
  for (const name of names) await writeFile(path.join(pending, name), "");
  return path.join(local, "desktop-updater");
};

afterEach(async () => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.unstubAllEnvs();
  await rm(local, { recursive: true, force: true });
});

it("removes the update the moving installer ran from", async () => {
  const cache = await cacheWith("Staaash-Desktop-2.2.0-win-x64.exe");
  await removeOldUpdateCache();
  expect(existsSync(cache)).toBe(false);
});

it("keeps a folder that holds files Staaash did not name", async () => {
  const cache = await cacheWith(
    "Staaash-Desktop-2.2.0-win-x64.exe",
    "Other-App-1.0.0.exe",
  );
  await removeOldUpdateCache();
  expect(existsSync(path.join(cache, "pending", "Other-App-1.0.0.exe"))).toBe(
    true,
  );
  expect(
    existsSync(
      path.join(cache, "pending", "Staaash-Desktop-2.2.0-win-x64.exe"),
    ),
  ).toBe(false);
});

it("writes the menu entry path so xdg-open on any desktop can run it", async () => {
  const menu = path.join(home, ".local", "share", "applications");
  await mkdir(menu, { recursive: true });
  const entry = path.join(menu, "staaash.desktop");
  await writeFile(entry, "");
  const exec = async (appImage: string) => {
    pointLinuxEntriesAt(appImage);
    return (await readFile(entry, "utf8")).match(/^Exec=(.*)$/m)?.[1];
  };

  expect(await exec("/home/me/Apps/Staaash-Desktop-2.2.0.AppImage")).toBe(
    "/home/me/Apps/Staaash-Desktop-2.2.0.AppImage %u",
  );
  expect(await exec("/home/me/My Apps/100% $\\x.AppImage")).toBe(
    '"/home/me/My Apps/100%% \\\\$\\\\\\\\x.AppImage" %u',
  );
  await rm(home, { recursive: true, force: true });
});
