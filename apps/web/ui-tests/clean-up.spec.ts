import { expect, test, type Locator, type Page } from "@playwright/test";
import { useScenario } from "./helpers";

const open = async (page: Page, path: string) => {
  await useScenario(page, "duplicates");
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
/** A press right after a file shows is taken for the one before it. */
const lookFirst = async (page: Page) => {
  // The browser may still be drawing the picture.
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await page.waitForTimeout(500);
};
/** Like a hand: the second press does not wait for the page. */
const pressTwice = async (page: Page, target: Locator) => {
  await lookFirst(page);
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
    await lookFirst(page);
    await button(page, "Keep all").click();
    await expect(viewer(page)).toHaveAccessibleName("Cat.jpg");
    await lookFirst(page);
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

test("checks the copies again on Retry", async ({ page }) => {
  await open(page, "/clean-up?in=duplicates");
  await expect(items(page)).toHaveCount(4);
  const asked: string[] = [];
  // Refused once, and the copy that stayed goes to trash in another window.
  await page.route(/\/trash\?/, async (route) => {
    asked.push(new URL(route.request().url()).search);
    await route.fulfill({ status: 409, json: { error: "It changed." } });
  });
  await items(page, "Cat").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Trash extra copies" }).click();
  await expect(page.getByText(/^Couldn't move Cat/)).toBeVisible();
  expect(asked).toHaveLength(2);
  for (const query of asked) expect(query).toMatch(/^\?ifRevision=\d+$/);
  await page.unroute(/\/trash\?/);
  const [stays] = await copiesOf(page, "Cat.jpg");
  await page.request.post(`/api/files/files/${stays!.id}/trash`, { data: {} });

  // Without a fresh look, both of the others would go too.
  await button(page, "Retry").click();
  await expect(page.getByText("Moved 1 item to trash")).toBeVisible();
  expect(await copiesOf(page, "Cat")).toHaveLength(1);
});

test("Retry leaves a copy alone that came back with Undo", async ({ page }) => {
  await open(page, "/clean-up?in=duplicates");
  const last = (await copiesOf(page, "Cat (2)"))[0]!.id;
  await page.route(new RegExp(`${last}/trash`), (route) =>
    route.fulfill({ status: 409, json: { error: "It changed." } }),
  );
  await items(page, "Cat").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Trash extra copies" }).click();
  await button(page, "Undo").click();
  await expect.poll(() => copiesOf(page, "Cat")).toHaveLength(3);
  await page.unroute(new RegExp(`${last}/trash`));

  await button(page, "Retry").click();
  await expect
    .poll(async () => (await copiesOf(page, "Cat")).map((f) => f.name).sort())
    .toEqual(["Cat (1).jpg", "Cat.jpg"]);
});

test("does not swap the copy that goes after a rename", async ({ page }) => {
  await open(page, "/clean-up?in=duplicates");
  await expect(items(page)).toHaveCount(4);
  // The copy that stays now looks like the extra one.
  const stays = (await copiesOf(page, "Desk.jpg"))[0]!.id;
  await page.getByRole("tab", { name: "Any size" }).click();
  await expect(items(page, "Desk")).toHaveCount(1);
  await trashExtras(page, async () => {
    for (const [id, name] of [
      [(await copiesOf(page, "Desk copy"))[0]!.id, "Desk new.jpg"],
      [stays, "Desk (1).jpg"],
    ])
      expect(
        (
          await page.request.post(`/api/files/files/${id}/rename`, {
            data: { name },
          })
        ).status(),
      ).toBe(200);
  });
  await expect(page.getByText("A file changed")).toBeVisible();
  expect(await copiesOf(page, "Desk")).toHaveLength(2);
});

test("leaves files alone that were kept somewhere else", async ({ page }) => {
  await open(page, "/clean-up?in=duplicates");
  await expect(items(page)).toHaveCount(4);
  const ids = (await copiesOf(page, "Cat")).map((file) => file.id);
  await trashExtras(page, () =>
    page.request.post("/api/views/clean-up/keep-all", {
      data: { ids, keep: true },
    }),
  );
  await expect(items(page)).toHaveCount(1);
  await expect.poll(() => copiesOf(page, "VID_")).toHaveLength(0);
  expect(await copiesOf(page, "Cat")).toHaveLength(3);
});

test("shows the copies of the file in the picture", async ({ page }) => {
  // The first file lost its content, so the viewer leaves it out.
  await page.route("**/api/views/clean-up/duplicates", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      groups: { items: { name: string; contentMissing?: boolean }[] }[];
    };
    for (const { items } of body.groups)
      if (items.some(({ name }) => name.startsWith("Kitchen")))
        for (const item of items) item.contentMissing = true;
    await route.fulfill({ response, json: body });
  });
  await open(page, "/clean-up?in=duplicates");
  await items(page, "Cat").dblclick();
  await expect(viewer(page)).toHaveAccessibleName("Cat.jpg");
  await expect(button(page, "Keep Cat (2).jpg")).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("finds big files behind a thousand duplicates", async ({ page }) => {
  await page.route("**/api/views/recent/added", async (route) => {
    const { query } = route.request().postDataJSON() as {
      query: { offset?: number };
    };
    const response = await route.fetch({
      postData: { query: { ...query, offset: 0 } },
    });
    const body = (await response.json()) as {
      items: { name: string }[];
      total: number;
    };
    const copy = ({ name }: { name: string }) =>
      /^(Kitchen|VID_|IMG_4183|Floor|Cat)/.test(name);
    await route.fulfill({
      response,
      json: {
        items: body.items.filter((item) => copy(item) === !query.offset),
        total: 1000 + body.total,
      },
    });
  });
  await open(page, "/clean-up?in=big");
  await expect(items(page).first()).toContainText("Laptop backup.zip");
  await page.unrouteAll({ behavior: "ignoreErrors" });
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

test("biggest files start on every size when only copies are big", async ({
  page,
}) => {
  await page.route("**/api/views/recent/added", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      items: { name: string; sizeBytes: number }[];
    };
    const isCopy = ({ name }: { name: string }) =>
      /^(Kitchen|VID_|IMG_4183|Floor|Cat)/.test(name);
    const items = body.items.map((item) =>
      isCopy(item) ? item : { ...item, sizeBytes: 200_000 },
    );
    await route.fulfill({ response, json: { ...body, items } });
  });
  await open(page, "/clean-up?in=big");
  await expect(
    page.getByRole("tab", { name: "Any size", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(items(page).first()).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("starts on every size when nothing is bigger than 1 MB", async ({
  page,
}) => {
  await page.route("**/api/views/clean-up/duplicates", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      groups: { sizeBytes: number; items: unknown[] }[];
    };
    const small = ({ sizeBytes, items: { length } }: (typeof body.groups)[0]) =>
      sizeBytes * (length - 1) < 1024 ** 2;
    await route.fulfill({
      response,
      json: { ...body, groups: body.groups.filter(small) },
    });
  });
  const size = (name: string) => page.getByRole("tab", { name, exact: true });
  await open(page, "/clean-up?in=duplicates");
  await expect(size("Any size")).toHaveAttribute("aria-selected", "true");
  await expect(items(page, "Desk")).toBeVisible();
  // The biggest files are a list of their own.
  await page.getByRole("link", { name: "Clean up space" }).click();
  await page.getByRole("link", { name: /Biggest files/ }).click();
  await expect(size("1 MB and up")).toHaveAttribute("aria-selected", "true");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
