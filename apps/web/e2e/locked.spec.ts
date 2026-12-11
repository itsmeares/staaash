import { expect, test, type Page } from "@playwright/test";

import {
  expectNoSeriousA11yViolations,
  getMemberCredentials,
  signIn,
} from "./helpers";

const PIN = "482915";
const pinPrompt = (page: Page) =>
  page.getByText("Enter your PIN to see what is in Locked.");

/** Retries share the account, so a later attempt finds the PIN already set. */
const openLocked = async (page: Page) => {
  await page.getByRole("link", { name: "Locked", exact: true }).first().click();
  const setUp = page.getByLabel("New PIN", { exact: true });
  await expect(
    setUp
      .or(pinPrompt(page))
      .or(page.getByRole("button", { name: "Lock", exact: true })),
  ).toBeVisible();
  if (await setUp.isVisible()) {
    await setUp.fill(PIN);
    await page.getByLabel("Confirm new PIN").fill(PIN);
    await page.getByRole("button", { name: "Set PIN" }).click();
  } else if (await pinPrompt(page).isVisible()) {
    await page.getByLabel("PIN", { exact: true }).fill(PIN);
    await page.getByRole("button", { name: "Open" }).click();
  }
  await expect(
    page.getByRole("button", { name: "Lock", exact: true }),
  ).toBeVisible();
};

test("member hides a file in Locked, out of Files and search, behind the PIN", async ({
  page,
}) => {
  const fileName = `Private ${Date.now()}.txt`;
  await signIn(page, getMemberCredentials());
  await openLocked(page);

  await page.goto("/files");
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: fileName,
      mimeType: "text/plain",
      buffer: Buffer.from("Only for me."),
    });
  const row = page.getByRole("row").filter({ hasText: fileName });
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to Locked" }).click();
  // Another move into this folder blocks reading it for a moment.
  let busy = 2;
  await page.route("**/api/views/files/*/batch", (route) =>
    busy-- > 0
      ? route.fulfill({
          status: 503,
          json: {
            error: "Storage operation is being recovered.",
            code: "STORAGE_MUTATION_RECOVERING",
          },
        })
      : route.fallback(),
  );
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Move to Locked" })
    .click();
  await expect(row).toHaveCount(0);
  await page.reload();
  await expect(row).toHaveCount(0);

  await page.goto(`/search?q=${encodeURIComponent(fileName)}`);
  await expect(page.getByText(`Nothing matches "${fileName}"`)).toBeVisible();

  await page.goto("/locked");
  await expect(row).toBeVisible();
  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(pinPrompt(page)).toBeVisible();
  await expect(row).toHaveCount(0);
  await page.reload();
  await expect(pinPrompt(page)).toBeVisible();
  await expectNoSeriousA11yViolations(page);

  await page.getByLabel("PIN", { exact: true }).fill("000000");
  await page.getByRole("button", { name: "Open" }).click();
  await expect(page.getByText("That PIN is wrong.")).toBeVisible();
  await page.getByLabel("PIN", { exact: true }).fill(PIN);
  await page.getByRole("button", { name: "Open" }).click();
  await expect(row).toBeVisible();
  await expectNoSeriousA11yViolations(page);
});
