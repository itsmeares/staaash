import { expect, test, type Page } from "@playwright/test";

const openWelcome = async (page: Page, scenario: string) => {
  await page.request.post("/__ui/scenario", {
    form: { scenario },
    maxRedirects: 0,
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Restore from a backup" }).click();
};

test("the newest backup is picked already, and another one can be", async ({
  page,
}) => {
  await openWelcome(page, "setup");
  const picked = page.getByRole("heading", { name: /Go back to/ });
  const change = page.getByRole("button", { name: /pick another backup/ });
  const backups = page.getByRole("radiogroup", { name: "Backup" });
  // The newest is the answer already. Escape goes back without starting it.
  await expect(picked).toContainText("yesterday");
  await page.keyboard.press("Escape");
  await page
    .getByRole("button", { name: "Restore from a backup" })
    .press("Enter");

  // Escape closes the list first. A click picks a day and closes it too.
  await change.click();
  await expect(backups.getByRole("radio").first()).toBeChecked();
  await page.keyboard.press("Escape");
  await change.click();
  await backups.locator("label").nth(2).click();
  await expect(backups).toBeHidden();
  await expect(picked).not.toContainText("yesterday");

  // The arrow keys look around, from the first one around to the oldest.
  await change.click();
  await expect(backups.getByRole("radio").nth(2)).toBeFocused();
  await backups.getByRole("radio").first().focus();
  await page.keyboard.press("ArrowUp");
  await expect(backups.getByRole("radio").last()).toBeChecked();
  await expect(backups.locator("label").last()).toBeInViewport({ ratio: 0.9 });
});

test("a new drive is filled from a backup, also after it stopped once", async ({
  page,
}) => {
  await openWelcome(page, "setup");
  // The oldest sample stops once.
  await page.getByRole("button", { name: /pick another backup/ }).click();
  await page.getByRole("radiogroup").locator("label").last().click();
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Plug it in");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(
    page.getByRole("progressbar", { name: "Restore" }),
  ).toBeVisible();
  // A page that was closed meanwhile shows the same restore.
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Bringing your drive back." }),
  ).toBeVisible();
  await expect(page.getByRole("listitem").nth(1)).toHaveAttribute(
    "aria-current",
    "step",
    { timeout: 12_000 },
  );
  await expect(page.getByText("Your drive is back.")).toBeAttached();
  await expect(
    page.getByRole("button", { name: "Click anywhere or press any key" }),
  ).toBeVisible();
});

test("a restore can be stopped, and a drive without backups says so", async ({
  page,
}) => {
  await openWelcome(page, "setup");
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await page.route("**/api/restore/stop", (route) =>
    route.fulfill({ status: 409, json: { error: "It can't stop anymore." } }),
  );
  await page.getByRole("button", { name: "Stop" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Stop" }).click();
  await expect(page.getByRole("alert")).toHaveText("It can't stop anymore.");
  await page.unroute("**/api/restore/stop");
  await page.getByRole("button", { name: "Stop" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Stop" }).click();
  await expect(
    page.getByRole("button", { name: "Restore from a backup" }),
  ).toBeVisible();

  await openWelcome(page, "setup-no-backup");
  await expect(
    page.getByText("Connect the drive with your backups"),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Look again" })).toBeVisible();
});
