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
  const transfers = visitor.getByRole("region", { name: "Transfers" });
  await expect(transfers.getByText("1 file uploaded")).toBeVisible();
  await expectNoSeriousA11yViolations(visitor);
  await transfers.getByRole("button", { name: "Close transfers" }).click();
  await expect(transfers).toHaveCount(0);
  // A taken name gets a free one instead of replacing the first file.
  await files.setInputFiles({ ...file, buffer: Buffer.from("Second copy.") });
  await expect(transfers.getByText("1 file uploaded")).toBeVisible();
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

test("visitors of a view and upload link browse the folder and add files to it", async ({
  page,
  browser,
}) => {
  const folderName = `Album ${Date.now()}`;
  const text = (name: string, body: string) => ({
    name,
    mimeType: "text/plain",
    buffer: Buffer.from(body),
  });
  await signIn(page, getMemberCredentials());
  await makeFolder(page, folderName);
  await openFolder(page, folderName);
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles(text("welcome.txt", "Hello from the owner."));
  await expect(
    page.getByRole("row").filter({ hasText: "welcome.txt" }),
  ).toBeVisible();
  await makeFolder(page, "Day two");
  await page.goto("/files");
  const { dialog, url } = await createShareLink(
    page,
    folderName,
    "View and upload",
  );

  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(url);
  const contents = visitor.getByRole("grid", {
    name: "Shared folder contents",
  });
  await expect(contents.getByText("welcome.txt")).toBeVisible();
  await expectNoSeriousA11yViolations(visitor);

  // A file opens over the folder at its own address, and Back closes it.
  await contents.getByText("welcome.txt").click();
  await expect(visitor).toHaveURL(/\/files\/[^/]+$/);
  await expect(visitor.getByText("Hello from the owner.")).toBeVisible();
  await visitor.reload();
  await expect(visitor.getByText("Hello from the owner.")).toBeVisible();
  await visitor.goBack();
  await expect(visitor).toHaveURL(url);

  // Files go to the folder that is open.
  await contents.getByText("Day two").click();
  await expect(visitor.getByRole("heading", { name: "Day two" })).toBeVisible();
  await visitor
    .locator('input[type="file"]')
    .first()
    .setInputFiles(text("photo-notes.txt", "Taken on day two."));
  await expect(contents.getByText("photo-notes.txt")).toBeVisible();

  const drive = await page.context().newPage();
  await drive.goto("/files");
  await openFolder(drive, folderName);
  await openFolder(drive, "Day two");
  expect(await downloadBytes(drive, "photo-notes.txt")).toEqual(
    Buffer.from("Taken on day two."),
  );

  // Only sending from now on: the same address stops showing the folder.
  const pick = async (access: string) => {
    await dialog.getByRole("button", { name: /^People can/ }).click();
    await page.getByRole("menuitemradio", { name: access }).click();
  };
  await pick("Upload only");
  await expect(
    dialog.getByRole("button", { name: /Upload only/ }),
  ).toBeVisible();
  await visitor.goto(url);
  await expect(visitor.getByText("Drop files or folders")).toBeVisible();
  await expect(visitor.getByText("welcome.txt")).toHaveCount(0);

  // Back to showing it takes a new address, so senders stay out.
  await pick("View and upload");
  await expect(dialog.getByText("The link will change.")).toBeVisible();
  await dialog.getByRole("button", { name: "Change link" }).click();
  const link = dialog.getByRole("textbox", { name: "Link", exact: true });
  await expect(link).not.toHaveValue(url);
  await visitor.reload();
  await expect(visitor.getByRole("heading")).toContainText("doesn't work");
  await visitor.goto(await link.inputValue());
  await expect(contents.getByText("welcome.txt")).toBeVisible();
});
