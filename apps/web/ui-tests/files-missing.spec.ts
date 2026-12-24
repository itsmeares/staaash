import { expect, test } from "@playwright/test";

test("an open page says that the files are gone, and comes back with them", async ({
  page,
}) => {
  await page.request.post("/__ui/scenario", {
    form: { scenario: "owner" },
    maxRedirects: 0,
  });
  await page.goto("/files");
  const trash = page.getByRole("link", { name: "Trash" }).first();
  await expect(trash).toBeVisible();

  await page.route("**/api/**", (route) =>
    route.request().url().endsWith("/api/views/entry")
      ? route.fulfill({
          json: { state: "files-missing", instanceName: "Staaash" },
        })
      : route.fulfill({
          status: 503,
          json: { error: "No files.", code: "FILES_DISK_MISSING" },
        }),
  );
  await trash.click();
  const heading = page.getByRole("heading", { name: /find its files/ });
  await expect(heading).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Open the guide" }),
  ).toBeVisible();

  await page.unroute("**/api/**");
  await expect(heading).toBeHidden({ timeout: 10_000 });
  await expect(page).toHaveURL(/\/trash/);
  await expect(page.getByRole("heading", { name: "Trash" })).toBeVisible();
});
