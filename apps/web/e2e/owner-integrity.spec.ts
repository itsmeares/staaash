import { expect, test } from "@playwright/test";

import { getOwnerCredentials, signIn } from "./helpers";

test("the owner sees the restore check on the overview", async ({ page }) => {
  const credentials = getOwnerCredentials();

  await signIn(page, {
    ...credentials,
    next: "/admin",
  });

  await expect(
    page.getByRole("heading", { name: "Overview", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Restore check", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Staaash E2E", exact: true }),
  ).toBeVisible();
});
