import { expect, test } from "@playwright/test";

test("the owner turns on a drive, picks days and backs up", async ({
  page,
}) => {
  await page.goto("/admin/backups");
  await expect(page.getByText(/^Next backup /)).toBeVisible();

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
  await expect(
    page.getByRole("button", { name: "1 backup", exact: true }),
  ).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Backups use 238 GB")).toBeVisible();
});
