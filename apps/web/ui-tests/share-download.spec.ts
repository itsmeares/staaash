import { devices, expect, test } from "@playwright/test";

test("a visitor downloads one item, or the folder they are in", async ({
  page,
}) => {
  await page.goto("/s/owner-folder");
  const saved = async (action: () => Promise<void>) => {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      action(),
    ]);
    return download.suggestedFilename();
  };
  const trip = page.getByRole("row", { name: "Summer trip" });
  await trip.click({ button: "right" });
  expect(
    await saved(() =>
      page.getByRole("menuitem", { name: "Download as zip" }).click(),
    ),
  ).toBe("Summer trip.zip");

  await trip.click();
  await expect(
    page.getByRole("heading", { name: "Summer trip" }),
  ).toBeVisible();
  expect(
    await saved(() => page.getByRole("link", { name: "Download all" }).click()),
  ).toBe("Summer trip.zip");

  const photo = page.getByRole("row").first();
  await photo.click({ button: "right" });
  expect(
    await saved(() =>
      page.getByRole("menuitem", { name: "Download", exact: true }).click(),
    ),
  ).toMatch(/\.jpe?g$/);
});

test.describe("on a phone", () => {
  const { defaultBrowserType: _, ...phone } = devices["Pixel 7"];
  test.use(phone);

  test("every card has its own menu", async ({ page }) => {
    await page.goto("/s/owner-folder");
    await page.getByRole("button", { name: "Actions for Summer trip" }).tap();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download", exact: true }).tap(),
    ]);
    expect(download.suggestedFilename()).toBe("Summer trip.zip");
  });
});
