import { expect, test, type Page } from "@playwright/test";

const takeFilesAway = (page: Page) =>
  page.route(/\/api\/|\/s\/[^/]+\/view/, (route) =>
    route.request().url().endsWith("/api/views/entry")
      ? route.fulfill({
          json: { state: "files-missing", instanceName: "Staaash" },
        })
      : route.fulfill({
          status: 503,
          json: { error: "No files.", code: "FILES_DISK_MISSING" },
        }),
  );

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

  await takeFilesAway(page);
  await trash.click();
  const heading = page.getByRole("heading", { name: /find its files/ });
  await expect(heading).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Open the guide" }),
  ).toBeVisible();

  await page.unrouteAll();
  await expect(heading).toBeHidden({ timeout: 10_000 });
  await expect(page).toHaveURL(/\/trash/);
  await expect(page.getByRole("heading", { name: "Trash" })).toBeVisible();
});

for (const url of ["/files", "/s/a-link"])
  test(`${url} opened without the files says so too`, async ({ page }) => {
    await page.request.post("/__ui/scenario", {
      form: { scenario: "owner" },
      maxRedirects: 0,
    });
    await takeFilesAway(page);
    await page.goto(url);
    await expect(
      page.getByRole("heading", { name: /find its files/ }),
    ).toBeVisible();
  });
