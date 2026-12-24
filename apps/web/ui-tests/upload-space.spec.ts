import { expect, test, type Page } from "@playwright/test";

const openWithSpace = async (page: Page, used: number, limit: number) => {
  await page.route("**/api/views/shell", async (route) => {
    const response = await route.fetch();
    const shell = await response.json();
    shell.info.usedBytes = String(used);
    shell.info.limitBytes = String(limit);
    await route.fulfill({ response, json: shell });
  });
  await page.goto("/files/f/owner-empty");
  await expect(page.getByText("This folder is empty")).toBeVisible();
};

const pick = (page: Page) =>
  page
    .locator("input[type=file]:not([webkitdirectory])")
    .first()
    .setInputFiles({
      name: "Notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Ten bytes!"),
    });

test("files that don't fit are not sent", async ({ page }) => {
  await openWithSpace(page, 95, 100);
  await pick(page);
  await expect(
    page.getByText("This needs 10 B and you have 5 B left."),
  ).toBeVisible();
});

test("a limit of 0 is no limit", async ({ page }) => {
  await openWithSpace(page, 95, 0);
  await pick(page);
  await expect(
    page
      .getByRole("region", { name: "Transfers" })
      .getByText("1 file uploaded"),
  ).toBeVisible();
});

test("an unfinished upload already has its space", async ({ page }) => {
  await openWithSpace(page, 100, 100);
  await page.evaluate(() =>
    localStorage.setItem(
      "staaash:upload-session:owner-empty:Notes.txt:10:1",
      JSON.stringify({ sessionId: "earlier" }),
    ),
  );
  await pick(page);
  await expect(
    page
      .getByRole("region", { name: "Transfers" })
      .getByText("1 file uploaded"),
  ).toBeVisible();
});
