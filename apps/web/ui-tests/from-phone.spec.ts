import { expect, test, type Page } from "@playwright/test";

/** Sends files the way Android does: a form post that opens the app. */
const share = async (page: Page, names: string[]) => {
  await page.evaluate(async () => {
    const isReady = async () =>
      (await navigator.serviceWorker.getRegistration("/from-phone"))?.active;
    while (!(await isReady())) {
      await new Promise((next) => setTimeout(next, 20));
    }
    const form = document.createElement("form");
    form.method = "post";
    form.action = "/from-phone";
    form.enctype = "multipart/form-data";
    form.innerHTML = '<input type="file" name="files" multiple>';
    document.body.append(form);
  });
  await page.locator("form[action='/from-phone'] input").setInputFiles(
    names.map((name) => ({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from(name),
    })),
  );
  await page.evaluate(() =>
    document
      .querySelector<HTMLFormElement>("form[action='/from-phone']")!
      .submit(),
  );
};

const expectNothingKept = (page: Page) =>
  expect
    .poll(() =>
      page.evaluate(async () =>
        (await (await caches.open("from-phone")).keys()).map(({ url }) => url),
      ),
    )
    .toEqual([]);

test.beforeEach(async ({ page }) => {
  await page.goto("/files");
  await expect(page.getByText("Photo archive").first()).toBeVisible();
});

test("files from a phone's Share button go into the chosen folder", async ({
  page,
}) => {
  await share(page, ["One.txt", "Two.txt"]);
  const picker = page.getByRole("dialog", { name: "Save 2 items" });
  await expect(picker).toBeVisible();

  // The app was closed before an answer: it asks again.
  await page.reload();
  await picker.getByRole("treeitem", { name: "Empty folder" }).click();
  await picker.getByRole("button", { name: "Save to Empty folder" }).click();
  const card = page.getByRole("region", { name: "Transfers" });
  await expect(card.getByText("2 files uploaded")).toBeVisible();
  await expectNothingKept(page);

  await page.goto("/files/f/owner-empty");
  await expect(
    page.getByRole("button", { name: "Actions for Two.txt" }),
  ).toBeVisible();
  await expect(picker).toHaveCount(0);
});

test("Cancel lets go of the files", async ({ page }) => {
  await share(page, ["Never mind.txt"]);
  const picker = page.getByRole("dialog", { name: 'Save "Never mind.txt"' });
  await picker.getByRole("button", { name: "Cancel" }).click();
  await expect(picker).toHaveCount(0);
  await expectNothingKept(page);
});

test("files that don't fit are asked about again", async ({ page }) => {
  await page.route("**/api/views/shell", async (route) => {
    const response = await route.fetch();
    const shell = await response.json();
    shell.info.usedBytes = shell.info.limitBytes = "100";
    await route.fulfill({ response, json: shell });
  });
  await share(page, ["Large.txt"]);
  const picker = page.getByRole("dialog", { name: 'Save "Large.txt"' });
  await picker.getByRole("treeitem", { name: "Empty folder" }).click();
  await picker.getByRole("button", { name: "Save to Empty folder" }).click();
  await expect(
    page.getByText("This needs 9 B and you have 0 B left."),
  ).toBeVisible();

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.reload();
  await expect(picker).toBeVisible();
});
