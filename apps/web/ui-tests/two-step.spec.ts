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

/** Holds the answers of one address back until the returned function runs. */
const hold = async (page: Page, url: string) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(url, async (route) => {
    await held;
    await route.continue();
  });
  return release;
};

test("a late answer never lands on the other kind of code", async ({
  page,
}) => {
  await signIn(page, "member@staaash.test");
  const code = page.getByLabel("Code from your authenticator app");
  await expect(code).toBeVisible();
  const release = await hold(page, "**/api/auth/sign-in");
  await code.fill("000000");
  const other = page.getByRole("button", { name: "Use a recovery code" });
  await expect(other).toBeDisabled();
  await expect(page.getByRole("button", { name: "Back" })).toBeDisabled();
  release();
  await expect(page.getByRole("alert")).toContainText("not right");
  await expect(other).toBeEnabled();
});

test("the recovery codes stay when the page asks again who is signed in", async ({
  page,
}) => {
  await page.clock.install();
  await signIn(page, "admin@staaash.test");
  await page.getByLabel("Code from the app").fill("123456");
  await page.keyboard.press("Enter");
  const codes = page.getByRole("list", { name: "Recovery codes" });
  await expect(codes).toBeVisible();

  const asked = page.waitForResponse("**/api/views/entry");
  await page.clock.fastForward(60_000);
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  expect(await (await asked).json()).toMatchObject({ twoStepDue: false });
  await page.clock.fastForward(1_000);
  await expect(codes).toBeVisible();
});

test("a setup that failed or ran out starts again", async ({ page }) => {
  await signIn(page, "admin@staaash.test");
  const qr = page.getByRole("img", { name: /QR code/ });
  await expect(qr).toBeVisible();
  const again = page.getByRole("button", { name: "Start again" });

  await page.route(
    "**/api/user/two-step/confirm",
    (route) =>
      route.fulfill({
        status: 400,
        json: {
          error: "This setup is no longer good. Start again.",
          code: "TWO_STEP_SETUP_EXPIRED",
        },
      }),
    { times: 1 },
  );
  await page.getByLabel("Code from the app").fill("123456");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toContainText("no longer good");
  await page.route("**/api/user/two-step/start", (route) => route.abort(), {
    times: 1,
  });
  await again.click();
  await expect(page.getByRole("alert")).toContainText("Something went wrong");
  await again.click();
  await expect(qr).toBeVisible();
});

test("the window waits for new recovery codes", async ({ page }) => {
  await open(page, "owner");
  await page.goto("/settings");
  await page.getByRole("button", { name: "Turn on", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Your password").fill("preview-password");
  await dialog.getByRole("button", { name: "Continue" }).click();
  const release = await hold(page, "**/api/user/two-step/confirm");
  await dialog.getByLabel("Code from the app").fill("123456");
  await dialog.getByRole("button", { name: "Turn on" }).click();
  await expect(dialog.getByRole("button", { name: "Turn on" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  release();
  await expect(
    dialog.getByRole("list", { name: "Recovery codes" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "I saved them" }).click();
  await expect(dialog).toBeHidden();
});
