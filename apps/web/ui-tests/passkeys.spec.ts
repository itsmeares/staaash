import { expect, test } from "@playwright/test";
import { openPasskeyPage, useScenario } from "./helpers";

test("a passkey window that was closed stays closed", async ({
  baseURL,
  browser,
}) => {
  const { context, page } = await openPasskeyPage(browser, baseURL!);
  await useScenario(page, "owner");
  await page.goto("/settings");

  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route("**/api/user/passkeys", async (route) => {
    await held;
    await route.continue();
  });
  const saving = page.waitForRequest("**/api/user/passkeys");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Your password").fill("preview-password");
  await dialog.getByRole("button", { name: "Continue" }).click();
  await saving;
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  release();
  await expect(
    page.getByRole("button", { name: "Manage", exact: true }),
  ).toBeVisible();
  await expect(dialog).toBeHidden();
  await context.close();
});

test("a password reset keeps passkeys unless the owner deletes them too", async ({
  page,
}) => {
  await useScenario(page, "two-step");
  const signedIn = await page.request.post("/api/auth/sign-in", {
    data: {
      email: "owner@staaash.test",
      password: "preview-password",
      code: "123456",
    },
  });
  expect(signedIn.ok()).toBe(true);

  await page.goto("/admin/users/member");
  const open = page.getByRole("button", { name: "Reset password" });
  const window = page.getByRole("dialog", { name: "Reset password" });
  const also = window.getByRole("switch", {
    name: "Also delete their passkeys",
  });
  const reset = async () => {
    await window.getByRole("button", { name: "Reset password" }).click();
    await page.getByRole("button", { name: "Done" }).click();
    await expect(window).toBeHidden();
  };

  await open.click();
  await expect(also).not.toBeChecked();
  await reset();
  await open.click();
  await also.click();
  await reset();
  // Nothing left to delete.
  await open.click();
  await expect(window).toBeVisible();
  await expect(also).toBeHidden();
});
