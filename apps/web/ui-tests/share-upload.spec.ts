import { expect, test } from "@playwright/test";

test("a visitor's card says where the files went and covers none of them", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.goto("/s/owner-view-upload");
  await expect(page.getByRole("button", { name: "Add files" })).toBeEnabled();
  const card = page.getByRole("region", { name: "Transfers" });
  const files = page.locator("input[type=file]:not([webkitdirectory])").first();
  // The server draws the page first, so picking works once its script runs.
  await expect(async () => {
    await files.setInputFiles(
      ["a", "b", "c", "d"].map((name) => ({
        name: `${name}.txt`,
        mimeType: "text/plain",
        buffer: Buffer.from(name),
      })),
    );
    await expect(card).toBeVisible({ timeout: 1000 });
  }).toPass();
  await expect(card.getByText("4 files uploaded")).toBeVisible();
  await expect(card.getByText("In Documents")).toBeVisible();
  const rows = page.getByRole("row");
  await expect(rows.filter({ hasText: "d.txt" })).toBeVisible();
  await rows.last().scrollIntoViewIfNeeded();
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  const last = (await rows.last().boundingBox())!;
  const box = (await card.boundingBox())!;
  expect(last.y + last.height).toBeLessThanOrEqual(box.y);
});
