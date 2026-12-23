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
  await page.getByRole("button", { name: "Friday" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Unsaved changes")).toBeHidden();
  await page.reload();
  await expect(page.getByRole("button", { name: "Friday" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await page.getByRole("button", { name: "Back up now" }).click();
  await expect(page.getByText("Backing up to blue-drive")).toBeVisible();
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByText("Backing up to blue-drive")).toBeHidden();
});
