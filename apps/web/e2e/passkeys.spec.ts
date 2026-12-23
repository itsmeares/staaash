import { expect, test } from "@playwright/test";

import { getOwnerCredentials, signIn } from "./helpers";

test("a passkey signs someone in until they delete it", async ({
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

  await signIn(page, { ...getOwnerCredentials(), next: "/settings" });
  await page.getByRole("button", { name: "Add", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Passkeys" });
  await expect(dialog.getByRole("listitem")).toHaveCount(1);
  // The same device has one already.
  await dialog.getByRole("button", { name: "Add a passkey" }).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "already has a passkey",
  );
  await page.keyboard.press("Escape");

  await context.clearCookies();
  await page.goto("/?next=/settings");
  await page
    .getByRole("button", { name: "Click anywhere or press any key" })
    .click();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page).toHaveURL(/\/settings/);

  await page.getByRole("button", { name: "Manage", exact: true }).click();
  await dialog.getByRole("button", { name: /^Delete / }).click();
  await page.getByRole("button", { name: "Delete passkey" }).click();
  await expect(
    page.getByRole("button", { name: "Add", exact: true }),
  ).toBeVisible();

  await context.clearCookies();
  await page.goto("/");
  await page
    .getByRole("button", { name: "Click anywhere or press any key" })
    .click();
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Sign in with a passkey" }),
  ).toBeHidden();
  await context.close();
});
