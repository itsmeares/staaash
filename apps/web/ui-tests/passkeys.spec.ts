import { expect, test } from "@playwright/test";

test("a passkey window that was closed stays closed", async ({
  baseURL,
  browser,
}) => {
  // Browsers allow passkeys at a name, never at an address.
  const context = await browser.newContext({
    baseURL: baseURL!.replace("127.0.0.1", "localhost"),
  });
  const page = await context.newPage();
  const devtools = await context.newCDPSession(page);
  await devtools.send("WebAuthn.enable");
  await devtools.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.request.post("/__ui/scenario", {
    form: { scenario: "owner" },
    maxRedirects: 0,
  });
  await page.goto("/settings");

  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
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
