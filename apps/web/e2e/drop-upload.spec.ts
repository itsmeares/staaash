import { expect, test, type Locator, type Page } from "@playwright/test";

import { getMemberCredentials, signIn } from "./helpers";

// Playwright cannot drag files from the desktop, so this fires the same
// events a browser sends for a file drop.
const dropFile = async (
  page: Page,
  target: Locator,
  name: string,
  content = "dropped",
) => {
  const dataTransfer = await page.evaluateHandle(
    ([fileName, text]) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([text], fileName, { type: "text/plain" }));
      return transfer;
    },
    [name, content],
  );
  for (const type of ["dragenter", "dragover", "drop"]) {
    await target.dispatchEvent(type, { dataTransfer });
  }
};

test("files dropped on a folder upload into it, elsewhere into the open folder", async ({
  page,
}) => {
  const stamp = Date.now();
  const folderName = `Drop Target ${stamp}`;
  const intoFolder = `into-folder-${stamp}.txt`;
  const intoOpen = `into-open-${stamp}.txt`;

  await signIn(page, getMemberCredentials());
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "New folder" }).click();
  const field = page.getByLabel("New folder name");
  await field.fill(folderName);
  await field.press("Enter");
  const folder = page.getByRole("row").filter({ hasText: folderName });
  await expect(folder).toBeVisible();

  await dropFile(page, folder, intoFolder);
  await dropFile(page, page.getByRole("heading", { name: "Files" }), intoOpen);

  await expect(
    page.getByRole("row").filter({ hasText: intoOpen }),
  ).toBeVisible();
  await expect(
    page.getByRole("row").filter({ hasText: intoFolder }),
  ).toHaveCount(0);

  await folder.dblclick();
  await expect(
    page.getByRole("heading", { name: folderName, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("row").filter({ hasText: intoFolder }),
  ).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: intoOpen })).toHaveCount(
    0,
  );
});

test("a file dragged onto a folder moves into it", async ({ page }) => {
  const stamp = Date.now();
  const folderName = `Move Target ${stamp}`;
  const fileName = `moved-${stamp}.txt`;

  await signIn(page, getMemberCredentials());
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "New folder" }).click();
  const field = page.getByLabel("New folder name");
  await field.fill(folderName);
  await field.press("Enter");
  const folder = page.getByRole("row").filter({ hasText: folderName });
  await expect(folder).toBeVisible();

  await dropFile(page, page.getByRole("heading", { name: "Files" }), fileName);
  const file = page.getByRole("row").filter({ hasText: fileName });
  await expect(file).toBeVisible();

  await file.dragTo(folder);
  await expect(file).toHaveCount(0);

  await folder.dblclick();
  await expect(
    page.getByRole("heading", { name: folderName, exact: true }),
  ).toBeVisible();
  await expect(file).toBeVisible();
});

test("uploading a taken name asks to replace or keep both", async ({
  page,
}) => {
  const name = `same-name-${Date.now()}.txt`;
  const heading = page.getByRole("heading", {
    name: "Files",
    exact: true,
    level: 1,
  });
  const question = page.getByRole("dialog", {
    name: `${name} already exists in Files`,
  });

  await signIn(page, getMemberCredentials());
  await dropFile(page, heading, name);
  await expect(page.getByRole("row").filter({ hasText: name })).toBeVisible();

  await dropFile(page, heading, name, "newer content");
  const replaced = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/files/files") &&
      response.request().method() === "POST",
  );
  await question.getByRole("button", { name: "Replace" }).click();
  expect((await replaced).ok()).toBe(true);
  await expect(page.getByRole("row").filter({ hasText: name })).toHaveCount(1);
  // The replaced content shows up as one older version of the same file.
  await page.getByRole("button", { name: `Actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Details", exact: true }).click();
  const details = page.getByRole("complementary", { name: "Details" });
  await expect(details.getByRole("button", { name: "Restore" })).toHaveCount(1);

  await dropFile(page, heading, name);
  await question.getByRole("button", { name: "Keep both" }).click();
  await expect(
    page.getByRole("row").filter({ hasText: name.replace(".txt", " (1).txt") }),
  ).toBeVisible();
});
