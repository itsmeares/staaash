import { expect, test, type Page } from "@playwright/test";

const open = async (page: Page, scenario: string) => {
  await page.request.post("/__ui/scenario", {
    form: { scenario },
    maxRedirects: 0,
  });
  await page.goto("/");
};

const signIn = async (page: Page, email: string) => {
  await open(page, "two-step");
  await page
    .getByRole("button", { name: "Click anywhere or press any key" })
    .click();
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill("preview-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
};

test("signing in asks for a code after the password", async ({ page }) => {
  await signIn(page, "member@staaash.test");
  const code = page.getByLabel("Code from your authenticator app");
  await code.fill("000000");
  await expect(page.getByRole("alert")).toContainText("not right");

  await page.getByRole("button", { name: "Use a recovery code" }).click();
  await expect(page.getByRole("alert")).toBeHidden();
  await page.getByLabel("One of your recovery codes").fill("abcde-fghjk");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/home/);
});

test("someone who has to use two-step sign-in sets it up first", async ({
  page,
}) => {
  await signIn(page, "admin@staaash.test");
  await expect(page.getByRole("img", { name: /QR code/ })).toBeVisible();
  await page.goto("/home");
  await expect(page.getByRole("img", { name: /QR code/ })).toBeVisible();

  await page.getByLabel("Code from the app").fill("123 456");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("list", { name: "Recovery codes" }).getByRole("listitem"),
  ).toHaveCount(10);
  await page.getByRole("button", { name: "I saved them" }).click();
  await expect(page).toHaveURL(/\/home/);
});

test("Settings turns two-step sign-in on and off", async ({ page }) => {
  await open(page, "owner");
  await page.goto("/settings");
  await page.getByRole("button", { name: "Turn on", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Your password").fill("preview-password");
  await dialog.getByRole("button", { name: "Continue" }).click();
  await dialog.getByLabel("Code from the app").fill("123456");
  await dialog.getByRole("button", { name: "Turn on" }).click();
  await dialog.getByRole("button", { name: "I saved them" }).click();
  await expect(page.getByText("10 recovery codes left")).toBeVisible();

  await page.getByRole("button", { name: "Manage" }).click();
  await page.getByRole("menuitem", { name: "Turn off" }).click();
  await dialog.getByLabel("Your password").fill("wrong");
  await dialog.getByRole("button", { name: "Turn off" }).click();
  await expect(dialog.getByRole("alert").first()).toBeVisible();
  await dialog.getByLabel("Your password").fill("preview-password");
  await dialog.getByRole("button", { name: "Turn off" }).click();
  await expect(
    page.getByRole("button", { name: "Turn on", exact: true }),
  ).toBeVisible();
});
