import { expect, test, type Page } from "@playwright/test";

const openWithSpace = async (page: Page, used: number, limit: number) => {
  await page.route("**/api/views/shell", async (route) => {
    const response = await route.fetch();
    const shell = await response.json();
    shell.info.usedBytes = String(used);
    shell.info.limitBytes = String(limit);
    await route.fulfill({ response, json: shell });
  });
  await page.goto("/files/f/owner-empty");
  await expect(
    page.getByRole("heading", { name: "Empty folder" }),
  ).toBeVisible();
};

const pick = (page: Page, ...names: string[]) =>
  page
    .locator("input[type=file]:not([webkitdirectory])")
    .first()
    .setInputFiles(
      (names.length ? names : ["Notes.txt"]).map((name) => ({
        name,
        mimeType: "text/plain",
        buffer: Buffer.from("Ten bytes!"),
      })),
    );

const card = (page: Page) => page.getByRole("region", { name: "Transfers" });

// The page may still be reading its numbers when a test ends.
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("files that don't fit are not sent", async ({ page }) => {
  await openWithSpace(page, 95, 100);
  await pick(page);
  await expect(
    page.getByText("This needs 10 B and you have 5 B left."),
  ).toBeVisible();
});

test("a nearly full disk says why its free space can't be used", async ({
  page,
}) => {
  await page.route("**/api/views/shell", async (route) => {
    const response = await route.fetch();
    const shell = await response.json();
    Object.assign(shell.info, {
      usedBytes: String(300 * 2 ** 30),
      limitBytes: null,
      diskCapacityBytes: String(1000 * 2 ** 30),
      diskUsedBytes: String(905 * 2 ** 30),
      diskMarginBytes: String(100 * 2 ** 30),
    });
    await route.fulfill({ response, json: shell });
  });
  await page.goto("/files/f/owner-empty");
  await pick(page);
  await expect(
    page.getByText(
      "This needs 10 B and you have 0 B left. Staaash keeps 100 GB of the disk free.",
    ),
  ).toBeVisible();
});

test("a limit of 0 is no limit", async ({ page }) => {
  await openWithSpace(page, 95, 0);
  await pick(page);
  await expect(
    page
      .getByRole("region", { name: "Transfers" })
      .getByText("1 file uploaded"),
  ).toBeVisible();
});

test("an unfinished upload already has its space", async ({ page }) => {
  await openWithSpace(page, 100, 100);
  await page.evaluate(() =>
    localStorage.setItem(
      "staaash:upload-session:owner-empty:Notes.txt:10:1",
      JSON.stringify({ sessionId: "earlier" }),
    ),
  );
  await pick(page);
  await expect(
    page
      .getByRole("region", { name: "Transfers" })
      .getByText("1 file uploaded"),
  ).toBeVisible();
});

test("an unfinished upload of another size does not count", async ({
  page,
}) => {
  await openWithSpace(page, 95, 100);
  await page.evaluate(() =>
    localStorage.setItem(
      "staaash:upload-session:owner-empty:Notes.txt:100:1",
      JSON.stringify({ sessionId: "earlier" }),
    ),
  );
  await pick(page);
  await expect(page.getByText(/^This needs 10 B/)).toBeVisible();
});

test("room that came free since the page opened counts", async ({ page }) => {
  await openWithSpace(page, 95, 100);
  await page.unroute("**/api/views/shell");
  await pick(page);
  await expect(card(page).getByText("1 file uploaded")).toBeVisible();
});

test("a skipped file needs no room", async ({ page }) => {
  await openWithSpace(page, 0, 100);
  await pick(page);
  await expect(card(page).getByText("1 file uploaded")).toBeVisible();
  await page.getByRole("button", { name: "Close transfers" }).click();

  await openWithSpace(page, 85, 100);
  await pick(page, "Notes.txt", "New.txt");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(card(page).getByText("1 file uploaded")).toBeVisible();
  await expect(page.getByText(/^This needs/)).toHaveCount(0);
});

test("retrying failed replacements keeps the answer", async ({ page }) => {
  await openWithSpace(page, 0, 0);
  await pick(page, "a.txt", "b.txt");
  await expect(card(page).getByText("2 files uploaded")).toBeVisible();
  await page.getByRole("button", { name: "Close transfers" }).click();

  await page.route("**/api/files/files", (route) =>
    route.fulfill({ status: 400, json: { error: "Not now." } }),
  );
  await pick(page, "a.txt", "b.txt");
  const question = page.getByRole("dialog");
  await question.getByText("Do this for the other file too").click();
  await question.getByRole("button", { name: "Replace" }).click();
  const retry = card(page).getByRole("button", { name: "Retry 2" });
  await expect(retry).toBeVisible();

  await page.unroute("**/api/files/files");
  await retry.click();
  await expect(card(page).getByText("2 files uploaded")).toBeVisible();
  await expect(question).toHaveCount(0);
});
