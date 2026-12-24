import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const dropTrip = async (page: Page, folder: string, names: string[]) => {
  const trip = path.join(folder, "Trip");
  for (const name of names) {
    const file = path.join(trip, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `Contents of ${name}`);
  }
  await page.locator("input[webkitdirectory]").setInputFiles(trip);
};

// The page may still be reading its numbers when a test ends.
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("a dropped folder asks once about all its taken names", async ({
  page,
}, testInfo) => {
  const folder = testInfo.outputPath("drop");
  const question = page.getByRole("dialog");
  const uploaded = (count: number) =>
    expect(
      page
        .getByRole("region", { name: "Transfers" })
        .getByText(`${count} ${count === 1 ? "file" : "files"} uploaded`),
    ).toBeVisible();
  const close = () =>
    page.getByRole("button", { name: "Close transfers" }).click();

  await page.goto("/files/f/owner-empty");
  await expect(page.getByText("This folder is empty")).toBeVisible();
  await dropTrip(page, folder, ["one.txt", "night/two.txt"]);
  await uploaded(2);
  await expect(question).toHaveCount(0);
  await close();

  await dropTrip(page, folder, ["three.txt"]);
  await expect(
    question.getByText("2 files already exist in Trip"),
  ).toBeVisible();
  await expect(question).toContainText("Skip uploads only the other file.");
  await question.getByRole("button", { name: "Skip" }).click();
  await uploaded(1);
  await close();

  await page.getByText("Trip", { exact: true }).last().dblclick();
  const items = page.getByRole("button", { name: /^Actions for .*\.txt$/ });
  await expect(items).toHaveCount(2);

  await page.goBack();
  await dropTrip(page, folder, []);
  await expect(
    question.getByText("3 files already exist in Trip"),
  ).toBeVisible();
  await question.getByRole("button", { name: "Replace" }).click();
  await uploaded(3);
  await close();
  await page.getByText("Trip", { exact: true }).last().dblclick();
  await expect(items).toHaveCount(2);

  await page.goBack();
  await dropTrip(page, folder, []);
  await question.getByRole("button", { name: "Keep both" }).click();
  await uploaded(3);
  await page.getByText("Trip", { exact: true }).last().dblclick();
  await expect(items).toHaveCount(4);
});

const card = (page: Page) => page.getByRole("region", { name: "Transfers" });
const nameChecks = "**/api/files/folders/*/name-conflicts";

const startWithTrip = async (page: Page, folder: string, names: string[]) => {
  await page.goto("/files/f/owner-empty");
  await expect(page.getByText("This folder is empty")).toBeVisible();
  await dropTrip(page, folder, names);
  await expect(
    card(page).getByText(`${names.length} files uploaded`),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close transfers" }).click();
};

test("the question leaves out files cancelled before it", async ({
  page,
}, testInfo) => {
  const folder = testInfo.outputPath("drop");
  await startWithTrip(page, folder, ["one.txt", "two.txt"]);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(nameChecks, async (route) => {
    const response = await route.fetch();
    const { taken } = await response.json();
    await held;
    // Replace can't keep an older version of content that is gone.
    const lostContent = { sizeBytes: 1, checksum: null };
    await route.fulfill({
      response,
      json: {
        taken: taken.map((item: object) => ({ ...item, lostContent })),
      },
    });
  });
  await dropTrip(page, folder, []);
  await page.getByRole("button", { name: "Show files" }).click();
  await page.getByRole("button", { name: "Cancel Trip/one.txt" }).click();
  release();
  const question = page.getByRole("dialog");
  await expect(
    question.getByText("two.txt already exists in Trip"),
  ).toBeVisible();
  await expect(question).toContainText(
    "except where it is already missing from storage",
  );
  await question.getByRole("button", { name: "Replace" }).click();
  await expect(card(page).getByText("1 file uploaded")).toBeVisible();
});

test("Skip also leaves out a file whose name a folder holds", async ({
  page,
}, testInfo) => {
  const folder = testInfo.outputPath("drop");
  await startWithTrip(page, folder, ["one.txt", "two.txt"]);
  await page.route(nameChecks, async (route) => {
    const response = await route.fetch();
    const { taken } = await response.json();
    await route.fulfill({
      response,
      json: {
        taken: taken.map((item: { name: string }) =>
          item.name === "two.txt" ? { ...item, kind: "folder" } : item,
        ),
      },
    });
  });
  await dropTrip(page, folder, ["new.txt"]);
  const question = page.getByRole("dialog");
  await expect(
    question.getByText("2 files already exist in Trip"),
  ).toBeVisible();
  await question.getByRole("button", { name: "Skip" }).click();
  await expect(card(page).getByText("1 file uploaded")).toBeVisible();
});

test("a dropped folder keeps both when one name check fails", async ({
  page,
}, testInfo) => {
  const folder = testInfo.outputPath("drop");
  await startWithTrip(page, folder, ["one.txt", "night/two.txt"]);
  await page.route(nameChecks, (route) =>
    route.request().postData()?.includes("two.txt")
      ? route.abort()
      : route.continue(),
  );
  await dropTrip(page, folder, []);
  await expect(card(page).getByText("2 files uploaded")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByText("Trip", { exact: true }).last().dblclick();
  await expect(
    page.getByRole("button", { name: /^Actions for one.*\.txt$/ }),
  ).toHaveCount(2);
});

test("a dropped folder counts only the files that will be sent", async ({
  page,
}, testInfo) => {
  const setRoom = (left: number) =>
    page.route("**/api/views/shell", async (route) => {
      const response = await route.fetch();
      const shell = await response.json();
      shell.info.usedBytes = String(1000 - left);
      shell.info.limitBytes = "1000";
      await route.fulfill({ response, json: shell });
    });
  const folder = testInfo.outputPath("drop");
  // Each file holds 19 bytes.
  await setRoom(1);
  await page.goto("/files/f/owner-empty");
  await expect(page.getByText("This folder is empty")).toBeVisible();
  await dropTrip(page, folder, ["one.txt", "two.txt"]);
  await expect(
    page.getByText(/^This needs 38 B and you have 1 B/),
  ).toBeVisible();
  await expect(card(page)).toHaveCount(0);

  // Also when nobody can say if the folder is new.
  await page.route(nameChecks, (route) => route.abort());
  await page.reload();
  await dropTrip(page, folder, []);
  await expect(page.getByText(/^This needs 38 B/)).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await page.unroute(nameChecks);
  await page.unroute("**/api/views/shell");
  await startWithTrip(page, folder, ["one.txt", "two.txt"]);

  await setRoom(30);
  await page.reload();
  await dropTrip(page, folder, ["new.txt"]);
  const question = page.getByRole("dialog");
  await question.getByRole("button", { name: "Keep both" }).click();
  await expect(card(page).getByText("3 files didn't upload")).toBeVisible();
  await page.getByRole("button", { name: "Close transfers" }).click();

  await dropTrip(page, folder, []);
  await question.getByRole("button", { name: "Skip" }).click();
  await expect(card(page).getByText("1 file uploaded")).toBeVisible();
});
