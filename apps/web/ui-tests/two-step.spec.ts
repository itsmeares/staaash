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

  await page.getByLabel("6-digit code").fill("123 456");
  await expect(
    page.getByRole("list", { name: "Recovery codes" }).getByRole("listitem"),
  ).toHaveCount(10);
  await page.getByRole("button", { name: "I wrote them down" }).click();
  await expect(page).toHaveURL(/\/home/);
});

test("Settings turns two-step sign-in on and off", async ({ page }) => {
  await open(page, "owner");
  await page.goto("/settings");
  await page.getByRole("button", { name: "Turn on", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Your password").fill("preview-password");
  await dialog.getByRole("button", { name: "Continue" }).click();
  const code = dialog.getByLabel("6-digit code");
  await code.fill("000000");
  await expect(dialog.getByRole("alert")).toContainText("not right");
  await expect(code).toHaveValue("");
  await code.fill("123456");
  await dialog.getByRole("button", { name: "Download" }).click();
  await dialog.getByRole("button", { name: "Done" }).click();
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
  await expect(code).not.toBeEditable();
  release();
  await expect(page.getByRole("alert")).toContainText("not right");
  await expect(other).toBeEnabled();
  await expect(code).toBeEditable();
});

test("the recovery codes stay when the page asks again who is signed in", async ({
  page,
}) => {
  await page.clock.install();
  await signIn(page, "admin@staaash.test");
  await page.getByLabel("6-digit code").fill("123456");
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
  await page.getByLabel("6-digit code").fill("123456");
  await expect(page.getByRole("alert")).toContainText("no longer good");
  await page.route("**/api/user/two-step/start", (route) => route.abort(), {
    times: 1,
  });
  await again.click();
  await expect(page.getByRole("alert")).toContainText("Something went wrong");
  await again.click();
  await expect(qr).toBeVisible();
});

test("the window waits for the answer", async ({ page }) => {
  await open(page, "owner");
  await page.goto("/settings");
  await page.getByRole("button", { name: "Turn on", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Your password").fill("preview-password");
  await dialog.getByRole("button", { name: "Continue" }).click();
  const release = await hold(page, "**/api/user/two-step/confirm");
  const code = dialog.getByLabel("6-digit code");
  await code.fill("123456");
  await expect(code).not.toBeEditable();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  release();
  await expect(
    dialog.getByRole("list", { name: "Recovery codes" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "I wrote them down" }).click();
  await expect(dialog).toBeHidden();

  await page.getByRole("button", { name: "Manage" }).click();
  await page.getByRole("menuitem", { name: "Turn off" }).click();
  const releaseOff = await hold(page, "**/api/user/two-step/off");
  await dialog.getByLabel("Your password").fill("preview-password");
  await dialog.getByRole("button", { name: "Turn off" }).click();
  await expect(dialog.getByRole("button", { name: "Turn off" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  releaseOff();
  await expect(
    page.getByRole("button", { name: "Turn on", exact: true }),
  ).toBeVisible();
});

test("connecting an app waits for the setup", async ({ page }) => {
  await signIn(page, "admin@staaash.test");
  await expect(page.getByRole("img", { name: /QR code/ })).toBeVisible();
  await page.goto(
    "/auth/device?redirect_uri=http%3A%2F%2F127.0.0.1%3A9%2Fdone&code_challenge=abc&device_name=Laptop",
  );
  await page.getByLabel("Code from the app").fill("123456");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "I saved them" }).click();
  await expect(
    page.getByRole("heading", { name: "Connect Laptop?" }),
  ).toBeVisible();
});
