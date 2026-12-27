import { expect, test } from "@playwright/test";
import { useScenario } from "./helpers";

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

  const when = page.getByLabel("Back up", { exact: true });
  await when.click();
  // The first day replaces "Every day", the next ones add to it.
  await page.getByRole("option", { name: "Monday" }).click();
  await expect(when).toHaveText("Every Monday");
  await page.getByRole("option", { name: "Friday" }).click();
  await page.keyboard.press("Escape");
  await expect(when).toHaveText("Mon, Fri");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Unsaved changes")).toBeHidden();
  await page.reload();
  await expect(when).toHaveText("Mon, Fri");
  // Discard puts the number back in its field too.
  const keep = page.getByLabel("Keep the last");
  await keep.fill("0");
  await expect(page.getByText("Pick a number from 1 to 365.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
  await page.getByRole("button", { name: "Discard" }).click();
  await expect(keep).toHaveValue("7");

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
  await expect(today).not.toContainText(":");
  await today.click();
  await expect(days.getByText(/^To get a file back/)).toContainText(
    "on garage",
  );
});

test("two backups on one day show their times", async ({ page }) => {
  await page.route("**/api/views/admin/backups", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      drives: {
        name: string;
        backups: { name: string; finishedAt: string }[];
      }[];
    };
    const { backups } = body.drives.find(({ name }) => name === "blue-drive")!;
    const day = backups[1]!.finishedAt.slice(0, 11);
    backups.unshift({
      ...backups[1]!,
      name: "again",
      finishedAt: `${day}12:40:00.000Z`,
    });
    backups[1]!.finishedAt = `${day}11:05:00.000Z`;
    backups.splice(2, 1);
    await route.fulfill({ response, json: body });
  });
  await page.goto("/admin/backups");
  const days = page
    .locator("section", {
      has: page.getByRole("heading", {
        name: "Days you can go back to",
      }),
    })
    .getByRole("button");
  await expect(days.nth(0)).toContainText(/\d:40/);
  await expect(days.nth(1)).toContainText(/\d:05/);
  await expect(days.nth(2)).not.toContainText(":");
});

test("the page says so when the newest backup has files with a problem", async ({
  page,
}) => {
  await useScenario(page, "error");
  await page.goto("/admin/backups");
  await expect(page.getByText("No new backups on garage")).toBeVisible();
  await page.getByRole("switch", { name: "Back up to garage" }).click();
  await expect(
    page.getByText(/^2 files had a problem\. Next one/),
  ).toBeVisible();
});

test("a drive looked at before there were files names no size", async ({
  page,
}) => {
  await page.route("**/api/views/admin/backups", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      drives: { name: string; neededBytes: string }[];
    };
    body.drives.find(({ name }) => name === "garage")!.neededBytes = "0";
    await route.fulfill({ response, json: body });
  });
  await page.goto("/admin/backups");
  await expect(page.getByText("No backup yet", { exact: true })).toBeVisible();
  await expect(page.getByText(/copies 0 B/)).toBeHidden();
});
