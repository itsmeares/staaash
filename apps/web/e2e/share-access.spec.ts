import { expect, test } from "@playwright/test";

import {
  createShareLink,
  getMemberCredentials,
  makeFolder,
  openFolder,
  signIn,
  turnOffLink,
} from "./helpers";

test("a password and turning the link off decide who opens a shared folder", async ({
  page,
  browser,
}) => {
  const stamp = Date.now();
  const folderName = `Shared ${stamp}`;
  await signIn(page, getMemberCredentials());
  await makeFolder(page, folderName);
  await openFolder(page, folderName);
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: "inside.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Only for people with the password."),
    });
  await expect(
    page.getByRole("row").filter({ hasText: "inside.txt" }),
  ).toBeVisible();
  await page.goto("/files");

  const { dialog, url } = await createShareLink(page, folderName);
  await dialog.getByRole("switch", { name: "Password" }).click();
  await dialog.getByPlaceholder("At least 4 characters").fill("open-sesame");
  await dialog.getByRole("button", { name: "Set", exact: true }).click();
  await expect(
    dialog.getByText("Visitors need the password to open it."),
  ).toBeVisible();

  // Each visitor is a fresh browser: no account, no unlock cookie.
  const visitor = await browser.newPage();
  await visitor.goto(url);
  await expect(visitor.getByRole("heading")).toContainText(
    "Something is waiting",
  );
  await expect(visitor.getByText("inside.txt")).toHaveCount(0);
  const password = visitor.getByLabel("Password");
  await password.fill("wrong-guess");
  await visitor.getByRole("button", { name: "Open" }).click();
  await expect(visitor.getByRole("alert")).toBeVisible();
  await expect(visitor.getByText("inside.txt")).toHaveCount(0);
  await password.fill("open-sesame");
  await visitor.getByRole("button", { name: "Open" }).click();
  await expect(
    visitor.getByRole("heading", { name: folderName, exact: true }),
  ).toBeVisible();
  await expect(visitor.getByText("inside.txt")).toBeVisible();

  await dialog.getByRole("switch", { name: "Password" }).click();
  await expect(
    dialog.getByText("Visitors need the password to open it."),
  ).toHaveCount(0);
  const second = await browser.newPage();
  await second.goto(url);
  await expect(second.getByText("inside.txt")).toBeVisible();

  await turnOffLink(page, dialog);
  for (const tab of [visitor, second]) {
    await tab.reload();
    await expect(tab.getByRole("heading")).toContainText("doesn't work");
    await expect(tab.getByText("inside.txt")).toHaveCount(0);
  }
});
