import { expect, test } from "@playwright/test";

import { getShareUrl } from "./helpers";

test("a share with downloads off shows the file but no download", async ({
  page,
}) => {
  const shareUrl = getShareUrl();

  await page.goto(shareUrl);
  await expect(page.getByRole("heading")).toContainText("shared-preview.png");

  await expect(page.getByText(/Downloads are off/i)).toBeVisible();
  await expect(page.locator("img, video").first()).toBeVisible();
  await expect(page.getByRole("link", { name: "Download file" })).toHaveCount(
    0,
  );
});
