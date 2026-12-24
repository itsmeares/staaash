import { expect, test } from "@playwright/test";

test("a file cancelled while the connection is lost goes to the trash", async ({
  page,
}) => {
  let reachable = false;
  await page.route("**/api/health/live", (route) =>
    reachable ? route.continue() : route.abort(),
  );
  await page.route("**/api/files/files", (route) =>
    reachable ? route.continue() : route.abort(),
  );
  await page.goto("/files/f/owner-empty");
  await expect(page.getByText("This folder is empty")).toBeVisible();
  await page
    .locator("input[type=file]:not([webkitdirectory])")
    .first()
    .setInputFiles(
      ["Keep.txt", "Cancel.txt"].map((name) => ({
        name,
        mimeType: "text/plain",
        buffer: Buffer.from(name),
      })),
    );
  const card = page.getByRole("region", { name: "Transfers" });
  await expect(card.getByText("Waiting for connection")).toBeVisible();
  await card.getByRole("button", { name: "Show files" }).click();
  await card.getByRole("button", { name: "Cancel Cancel.txt" }).click();
  const trashed = page.waitForResponse(/\/trash\?ifRevision=0$/);
  reachable = true;
  expect((await trashed).ok()).toBe(true);
  await expect(card.getByText("1 file uploaded")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Actions for Keep.txt" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Actions for Cancel.txt" }),
  ).toHaveCount(0);
});
