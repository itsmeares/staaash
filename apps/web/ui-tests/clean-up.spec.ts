import { expect, test, type Locator, type Page } from "@playwright/test";

const open = async (page: Page, path: string) => {
  await page.request.post("/__ui/scenario", {
    form: { scenario: "duplicates" },
    maxRedirects: 0,
  });
  await page.goto(path);
};
const items = (page: Page, name?: string | RegExp) =>
  page
    .locator("[data-list-item]")
    .filter(name === undefined ? {} : { hasText: name });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const viewer = (page: Page) => page.locator("[data-slot=media-viewer]");
const trashExtras = async (page: Page, beforeYes?: () => Promise<unknown>) => {
  await button(page, "Trash extra copies").click();
  await expect(page.getByText(/^Trash \d+ extra cop/)).toBeVisible();
  await beforeYes?.();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Trash extra copies" })
    .click();
};
/** Like a hand: the second press does not wait for the page. */
const pressTwice = async (page: Page, target: Locator) => {
  // A press this soon after a file shows is taken for the last file's.
  await page.waitForTimeout(500);
  const box = (await target.boundingBox())!;
  const at = [box.x + box.width / 2, box.y + box.height / 2] as const;
  await page.mouse.click(...at);
  await page.waitForTimeout(100);
  await page.mouse.click(...at);
};

/** The copies left on the server, by the start of their name. */
const copiesOf = async (page: Page, name: string) => {
  const response = await page.request.post(
    "/api/views/recent/added/selection",
    {
      data: { query: { filesOnly: true, liveOnly: true } },
    },
  );
  const { items: files } = (await response.json()) as {
    items: { id: string; name: string; at: string }[];
  };
  return files.filter((file) => file.name.startsWith(name));
};

test("trashes the extra copies and leaves the ones in use", async ({
  page,
}) => {
  await open(page, "/settings");
  await page
    .getByRole("tab", { name: "Storage" })
    .or(button(page, "Storage"))
    .first()
    .click();
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await page.getByRole("link", { name: /Duplicates/ }).click();
  await expect(items(page)).toHaveCount(4);

  await trashExtras(page);
  // Both of its copies are in use, so that one is a choice.
  await expect(items(page)).toHaveCount(1);
  await expect(items(page, "Floor plan")).toBeVisible();
  await expect(button(page, "Trash extra copies")).toBeHidden();
  await expect
    .poll(async () => (await copiesOf(page, "Kitchen")).map((f) => f.name))
    .toEqual(["Kitchen walkthrough.mp4"]);
  expect(await copiesOf(page, "VID_")).toEqual([]);
  // The favorite is the newer of the two.
  expect((await copiesOf(page, "IMG_4183")).map((f) => f.id)).toEqual([
    "owner-copy-1-1",
  ]);
  expect(await copiesOf(page, "Floor plan")).toHaveLength(2);

  await button(page, "Undo").click();
  await expect(items(page)).toHaveCount(4);
});

test("lists by the size it shows, and counts everything on the front page", async ({
  page,
}) => {
  await open(page, "/clean-up?in=duplicates");
  const size = (name: string) => page.getByRole("tab", { name, exact: true });
  // Three copies of 0.7 MB: trashing two of them frees 1.4 MB.
  await expect(items(page, "Cat.jpg")).toContainText("1.4 MB");
  await expect(items(page, "Desk")).toBeHidden();
  await size("Any size").click();
  await expect(items(page, "Desk")).toBeVisible();
  await size("100 MB and up").click();
  await expect(items(page)).toHaveCount(1);
  await page.reload();
  await expect(size("100 MB and up")).toHaveAttribute("aria-selected", "true");
  await expect(items(page)).toHaveCount(1);

  await page.getByRole("link", { name: "Clean up space" }).click();
  await expect(page.getByRole("link", { name: /Duplicates/ })).toContainText(
    "3.6 GB",
  );
});

for (const phone of [false, true])
  test(`goes through the files one by one on ${phone ? "a phone" : "a computer"}`, async ({
    page,
  }) => {
    if (phone) await page.setViewportSize({ width: 390, height: 844 });
    await open(page, "/clean-up?in=duplicates");
    await button(page, "Go one by one").click();
    await expect(viewer(page)).toContainText("1 of 4");
    await expect(
      page.getByRole("heading", { name: "Keep 1, trash 2" }),
    ).toBeVisible();

    // The second press lands on the next file's button.
    await pressTwice(page, button(page, "Keep VID_20260719 (1).mp4"));
    await expect(viewer(page)).toContainText("2 of 4");
    await expect(viewer(page)).toHaveAccessibleName("IMG_4183.jpg");
    await expect(viewer(page)).toContainText("Favorite");
    await pressTwice(page, button(page, "Skip"));
    await expect(viewer(page)).toContainText("3 of 4");
    await expect(viewer(page)).toHaveAccessibleName("Floor plan.pdf");
    await page.waitForTimeout(500);
    await button(page, "Keep all").click();
    await expect(viewer(page)).toHaveAccessibleName("Cat.jpg");
    await page.waitForTimeout(500);
    await button(page, "Keep Cat (2).jpg").click();

    await expect(viewer(page)).toBeHidden();
    await expect(items(page)).toHaveCount(1);
    await expect(items(page, "IMG_4183")).toBeVisible();
    await expect
      .poll(async () => (await copiesOf(page, "Cat")).map((f) => f.name))
      .toEqual(["Cat (2).jpg"]);
    expect(await copiesOf(page, "Kitchen")).toEqual([]);
  });

test("keeps all copies until told otherwise", async ({ page }) => {
  await open(page, "/clean-up?in=duplicates");
  const kitchen = items(page, "Kitchen");
  const keepAll = async () => {
    await kitchen.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Keep all copies" }).click();
    await expect(kitchen).toBeHidden();
  };
  await keepAll();
  await button(page, "Undo").click();
  await expect(kitchen).toBeVisible();
  await keepAll();
  await page.reload();
  await expect(items(page)).toHaveCount(3);
  await expect(page.getByText("You keep all copies of 1 file.")).toBeVisible();

  // They are ordinary big files now.
  await page.goto("/clean-up?in=big");
  await expect(items(page, /Kitchen|VID_/)).toHaveCount(3);

  await page.goto("/clean-up?in=kept");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Kept copies",
  );
  await kitchen.click();
  await page.keyboard.press("Delete");
  await button(page, "Stop keeping all").click();
  await expect(kitchen).toBeHidden();
  await page.goto("/clean-up?in=duplicates");
  await expect(kitchen).toBeVisible();
  expect(await copiesOf(page, "Kitchen")).toHaveLength(2);
});

test("never trashes the last copy when files changed somewhere else", async ({
  page,
}) => {
  await open(page, "/clean-up?in=duplicates");
  await expect(items(page)).toHaveCount(4);
  // The copy this page would keep goes to trash in another window.
  await trashExtras(page, () =>
    page.request.post("/api/files/files/owner-copy-0-1/trash", { data: {} }),
  );
  await expect(items(page)).toHaveCount(1);
  await expect
    .poll(async () => [
      ...(await copiesOf(page, "Kitchen")),
      ...(await copiesOf(page, "VID_")),
    ])
    .toHaveLength(1);
});

test("asks before the last copy of a big file goes", async ({ page }) => {
  await open(page, "/clean-up?in=duplicates");
  await items(page, "Kitchen").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Keep all copies" }).click();
  await page.getByRole("link", { name: "Clean up space" }).click();
  await page.getByRole("link", { name: /Biggest files/ }).click();
  await expect(items(page).first()).toContainText("Laptop backup.zip");

  // A drag that starts on a card selects too.
  const box = (await page.locator("[data-file-list]").boundingBox())!;
  const last = (await items(page, /Kitchen|VID_/)
    .last()
    .boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 40, last.y + 80, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByText(/^5 selected · /)).toBeVisible();
  await page.keyboard.press("Delete");
  const dialog = page.getByRole("dialog", { name: /Trash every copy/ });
  await expect(dialog).toContainText(
    "Trash every copy of Kitchen walkthrough.mp4?",
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(await copiesOf(page, "Kitchen")).toHaveLength(2);
});
