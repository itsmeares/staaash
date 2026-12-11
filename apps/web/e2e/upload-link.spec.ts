import { expect, test } from "@playwright/test";

import {
  createShareLink,
  downloadBytes,
  expectNoSeriousA11yViolations,
  getMemberCredentials,
  makeFolder,
  openFolder,
  signIn,
  turnOffLink,
} from "./helpers";

test("visitors send files through an upload-only link without seeing the folder", async ({
  page,
  browser,
}) => {
  const stamp = Date.now();
  const folderName = `Inbox ${stamp}`;
  const sent = Buffer.from("Sent by a visitor without an account.");
  await signIn(page, getMemberCredentials());
  await makeFolder(page, folderName);
  await openFolder(page, folderName);
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: "private.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Visitors must never see this."),
    });
  await expect(
    page.getByRole("row").filter({ hasText: "private.txt" }),
  ).toBeVisible();
  await page.goto("/files");

  const { dialog, url } = await createShareLink(
    page,
    folderName,
    "Upload only",
  );

  // The accessibility check needs a page from its own context.
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(url);
  await expect(
    visitor.getByRole("heading", { name: folderName, exact: true }),
  ).toBeVisible();
  await expect(visitor.getByText("private.txt")).toHaveCount(0);
  await expectNoSeriousA11yViolations(visitor);
  await visitor.getByLabel("Your name").fill("Robin");
  const files = visitor.locator('input[type="file"]:not([webkitdirectory])');
  const file = { name: "report.txt", mimeType: "text/plain" };
  await files.setInputFiles({ ...file, buffer: sent });
  await expect(visitor.getByText("All sent")).toBeVisible();
  await expectNoSeriousA11yViolations(visitor);
  // A taken name gets a free one instead of replacing the first file.
  await files.setInputFiles({ ...file, buffer: Buffer.from("Second copy.") });
  await expect(
    visitor.getByRole("listitem").filter({ hasText: "Sent" }),
  ).toHaveCount(2);
  await expect(visitor.getByText("private.txt")).toHaveCount(0);

  // The share window stays open in the first tab.
  const drive = await page.context().newPage();
  await drive.goto("/files");
  await openFolder(drive, folderName);
  await openFolder(drive, "Robin");
  await expect(
    drive.getByRole("row").filter({ hasText: /report/ }),
  ).toHaveCount(2);
  expect(await downloadBytes(drive, "report.txt")).toEqual(sent);

  await turnOffLink(page, dialog);
  await visitor.reload();
  await expect(visitor.getByRole("heading")).toContainText("doesn't work");
  await expect(visitor.locator('input[type="file"]')).toHaveCount(0);
});
