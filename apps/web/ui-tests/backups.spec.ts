import { expect, test } from "@playwright/test";

test("the owner turns on a drive, picks days and backs up", async ({
  page,
}) => {
  await page.goto("/admin/backups");
  await expect(page.getByText(/^Next one /)).toBeVisible();

  const garage = page.getByRole("switch", { name: "Back up to garage" });
  await garage.click();
  await expect(garage).toBeChecked();
  // The same disk needs a yes first.
  const same = page.getByRole("switch", { name: "Back up to same-disk" });
  await same.click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(same).not.toBeChecked();
  await expect(
    page.getByRole("switch", { name: "Back up to old-stick" }),
  ).toBeDisabled();

  await page.getByLabel("Back up", { exact: true }).click();
  await page.getByRole("option", { name: "Days I pick" }).click();
  await page.getByRole("button", { name: "Monday" }).click();
  await expect(page.getByText("Pick at least one day.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Discard" })).toBeEnabled();
  await page.getByRole("button", { name: "Friday" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Unsaved changes")).toBeHidden();
  await page.reload();
  await expect(page.getByRole("button", { name: "Friday" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // Discard puts the number back in its field too.
  const daily = page.getByLabel("Daily", { exact: true });
  await daily.fill("30");
  await page.getByRole("button", { name: "Discard" }).click();
  await expect(daily).toHaveValue("7");

  await page.getByRole("button", { name: "Back up now" }).click();
  await expect(page.getByText("Backing up to blue-drive")).toBeVisible();
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByText("Backing up to blue-drive")).toBeHidden();
});

test("a finished backup shows up on a new drive", async ({ page }) => {
  await page.goto("/admin/backups");
  await page.getByRole("switch", { name: "Back up to garage" }).click();
  await page.getByRole("button", { name: "Back up now" }).click();
  const days = page.locator("section", {
    has: page.getByRole("heading", {
      name: "Days you can go back to on garage",
    }),
  });
  const today = days.getByRole("button");
  await expect(today).toHaveCount(1, { timeout: 20_000 });
  await today.click();
  await expect(days.getByText(/^To get a file back/)).toContainText(
    "on garage",
  );
});
