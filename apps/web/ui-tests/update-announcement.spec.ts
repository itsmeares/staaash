import { expect, test } from "@playwright/test";

test("announces a minor release until the owner closes it", async ({
  page,
}) => {
  await page.goto("/__ui");
  const response = await page.request.post("/__ui/scenario", {
    form: { scenario: "update" },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(303);

  await page.goto("/home");
  const announcement = page.getByRole("dialog", { name: "v2.2.0 is out" });
  await expect(announcement).toBeVisible();
  await expect(announcement).toContainText(
    "You're on v2.1.0. Pull the new image to update.",
  );
  await expect(
    announcement.getByText("Staaash 2.2 keeps older versions", {
      exact: false,
    }),
  ).not.toContainText("demo.staaash.org");
  await expect(announcement.getByRole("listitem")).toHaveText([
    "Version history",
    "Locked folder",
    "Edit text files",
    "RAW, HEIC and TIFF photos",
    "Upload-only links",
  ]);
  await expect(announcement).toContainText(
    "3 upgrade notes. Read them in What's new before you update.",
  );

  await page.reload();
  await expect(announcement).toBeVisible();
  await announcement.getByRole("button", { name: "Later" }).click();
  await expect(announcement).toBeHidden();

  await page.reload();
  await expect(page.getByRole("main").first()).toBeVisible();
  await expect(announcement).toBeHidden();
});
