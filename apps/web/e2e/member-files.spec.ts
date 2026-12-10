import { expect, test } from "@playwright/test";

import {
  downloadBytes,
  getMemberCredentials,
  makeFolder,
  openFolder,
  signIn,
} from "./helpers";

test("member can upload, rename, cut, paste, trash, restore and download unchanged bytes", async ({
  page,
}) => {
  const credentials = getMemberCredentials();
  const stamp = Date.now();
  const folderName = `Smoke Folder ${stamp}`;
  // Retries share the account, so each attempt needs its own file name.
  const fileName = `Renamed ${stamp}.txt`;

  await signIn(page, credentials);

  await expect(
    page.getByRole("navigation", { name: "Breadcrumb" }).getByText("Files"),
  ).toBeVisible();
  await makeFolder(page, folderName);
  await openFolder(page, folderName);
  const bytes = Buffer.from("Browser upload with accents: café.");
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "Original.txt",
    mimeType: "text/plain",
    buffer: bytes,
  });
  const original = page.getByRole("row").filter({ hasText: "Original.txt" });
  await expect(original).toBeVisible();
  await original.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const rename = page.getByLabel("Rename Original.txt", { exact: true });
  await rename.fill(fileName);
  await rename.press("Enter");
  const renamed = page.getByRole("row").filter({ hasText: fileName });
  await expect(renamed).toBeVisible();
  await renamed.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Cut", exact: true }).click();
  await page.goto("/files");
  await page.getByRole("button", { name: "Paste here", exact: true }).click();
  await expect(renamed).toBeVisible();
  await renamed.click({ button: "right" });
  const trashed = page.waitForResponse(
    (response) =>
      response.url().endsWith("/trash") &&
      response.request().method() === "POST",
  );
  await page
    .getByRole("menuitem", { name: "Move to trash", exact: true })
    .click();
  expect((await trashed).ok()).toBe(true);
  await expect(renamed).toHaveCount(0);
  await page.goto("/trash");
  await renamed.click({ button: "right" });
  const restored = page.waitForResponse(
    (response) =>
      response.url().endsWith("/restore") &&
      response.request().method() === "POST",
  );
  await page.getByRole("menuitem", { name: "Restore", exact: true }).click();
  expect((await restored).ok()).toBe(true);
  await expect(renamed).toHaveCount(0);
  await page.goto("/files");
  await expect(renamed).toBeVisible();
  expect(await downloadBytes(page, fileName)).toEqual(bytes);
});
