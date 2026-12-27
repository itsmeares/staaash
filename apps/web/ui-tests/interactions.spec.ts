import { expect, test, type Locator, type Page } from "@playwright/test";
import { actionsButton, pickAction, useScenario } from "./helpers";

for (const signedIn of [false, true])
  test(`returns to desktop downloads when ${signedIn ? "already signed in" : "signing in"}`, async ({
    page,
    context,
  }) => {
    await context.route(
      "https://github.com/itsmeares/staaash/releases",
      (route) =>
        route.fulfill({ contentType: "text/html", body: "Desktop releases" }),
    );
    if (!signedIn) await useScenario(page, "signed-out");
    await page.goto("/?next=%2Fapi%2Fdesktop-app");
    if (!signedIn) {
      await page
        .getByRole("button", { name: "Click anywhere or press any key" })
        .click();
      await page
        .getByLabel("Email", { exact: true })
        .fill("owner@staaash.test");
      await page
        .getByLabel("Password", { exact: true })
        .fill("preview-password");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
    }
    await expect(page).toHaveURL(
      "https://github.com/itsmeares/staaash/releases",
    );
  });

test("iPhones get a PIN box that is not a password but still shows dots", async ({
  page,
}) => {
  // Only Safari on iPhone and iPad supports this property.
  await page.addInitScript(() => {
    const supports = CSS.supports.bind(CSS);
    CSS.supports = (...rule: string[]) =>
      rule[0] === "-webkit-touch-callout" ||
      supports(...(rule as [string, string]));
  });
  await page.goto("/locked");
  const pin = page.getByLabel("New PIN", { exact: true });
  await expect(pin).toHaveAttribute("type", "text");
  // Different digits must look the same.
  const looksOfDigits = () =>
    pin.evaluate((box) => {
      const context = document.createElement("canvas").getContext("2d")!;
      context.font = getComputedStyle(box).font;
      const looks = "0123456789٣".split("").map((digit) => {
        context.clearRect(0, 0, 300, 150);
        context.fillText(digit, 20, 50);
        return context.canvas.toDataURL();
      });
      return new Set(looks).size;
    });
  await expect.poll(looksOfDigits).toBe(1);
});

test("opens desktop downloads through the instance in a new tab", async ({
  page,
  context,
}) => {
  await context.route(
    "https://github.com/itsmeares/staaash/releases",
    (route) =>
      route.fulfill({ contentType: "text/html", body: "Desktop releases" }),
  );
  await page.goto("/files");
  await page.getByRole("button", { name: "Profile menu" }).click();
  const download = page.getByRole("menuitem", { name: "Get the desktop app" });
  await expect(download).toHaveAttribute("href", "/api/desktop-app");
  const opened = context.waitForEvent("page");
  await download.click();
  const tab = await opened;
  await expect(tab).toHaveURL("https://github.com/itsmeares/staaash/releases");
  await expect(page).toHaveURL(/\/files$/);
  await tab.close();
});

for (const [path, sections] of [
  [
    "/settings",
    [
      "Profile",
      "Appearance",
      "Date and time",
      "Storage",
      "Signed in",
      "Updates",
    ],
  ],
  [
    "/admin/settings",
    [
      "General",
      "Uploads",
      "Media previews",
      "Trash",
      "Sessions",
      "Downloads",
      "Updates",
      "Scheduling",
      "Worker",
    ],
  ],
] as const)
  test(`opens every settings panel in ${path}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(path);
    const navigation = page.getByRole("navigation", {
      name: "Settings",
      exact: true,
    });
    for (const section of sections) {
      const button = navigation.getByRole("button", {
        name: section,
        exact: true,
      });
      await button.click();
      await expect(button).toHaveAttribute("aria-current", "page");
      await expect(
        page.getByText("Something went wrong", { exact: false }),
      ).toHaveCount(0);
    }
    expect(errors).toEqual([]);
  });

test("shows saved admin settings after leaving and returning", async ({
  page,
}) => {
  await page.goto("/admin/settings?section=uploads");
  const maxUpload = page.getByRole("textbox", { name: "Max upload size" });
  await expect(maxUpload).toHaveValue("10");
  await maxUpload.fill("15");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();

  await page.getByRole("link", { name: "Users", exact: true }).click();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Uploads", exact: true }).click();
  await expect(maxUpload).toHaveValue("15");
});

test("renames the drive from admin settings", async ({ page }) => {
  await page.goto("/admin/settings");
  const name = page.getByRole("textbox", { name: "Drive name" });
  await expect(name).toHaveValue("Sample Drive");
  await expect(
    page.getByRole("button", { name: "Reset to defaults" }),
  ).toHaveCount(0);

  await name.fill("");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert").first()).toHaveText(
    "Give your drive a name.",
  );

  await name.fill("  remote-drive  ");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(name).toHaveValue("remote-drive");
  await expect(page.getByText("remote-drive", { exact: true })).not.toHaveCount(
    0,
  );

  await page.reload();
  await expect(name).toHaveValue("remote-drive");
});

test("asks before fewer trash days delete trashed files", async ({ page }) => {
  await page.goto("/admin/settings?section=trash");
  const days = page.getByRole("textbox", { name: "Empty trash after" });
  const save = page.getByRole("button", { name: "Save", exact: true });
  const dialog = page.getByRole("dialog", { name: /in the trash\?/ });

  // Start at the most days allowed so every sample in the trash stays inside
  // the window whatever today's date is.
  await days.fill("3650");
  await save.click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(save).toBeHidden();

  await days.fill("1");
  await save.click();
  await expect(dialog).toContainText(
    "Anything trashed more than 1 day ago is deleted for good",
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(save).toBeVisible();
  await page.reload();
  await expect(days).toHaveValue("3650");

  await days.fill("1");
  await save.click();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.reload();
  await expect(days).toHaveValue("1");
});

for (const width of [390, 1280])
  test(`keeps long locations inside details at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/files");

    let parentId = "owner-root";
    for (const name of [
      "Long folder name with spaces",
      "Another folder with a long name",
      "AnExtremelyLongFolderNameWithoutAnySpaces0123456789",
      "Report",
    ]) {
      const response = await page.request.post("/api/files/folders", {
        data: { name, parentId },
      });
      expect(response.ok()).toBe(true);
      const { folder } = await response.json();
      if (name !== "Report") parentId = folder.id;
    }

    await page.goto(`/files/f/${parentId}`);
    await page.getByRole("button", { name: "Actions for Report" }).click();
    await page.getByRole("menuitem", { name: "Details", exact: true }).click();
    const panel =
      width < 1024
        ? page.getByRole("dialog", { name: "Details" })
        : page.getByRole("complementary", { name: "Details" });
    const location = panel.locator("dd", { hasText: "Files /" });
    await expect(location).toContainText(
      "AnExtremelyLongFolderNameWithoutAnySpaces",
    );
    const scrollable = width < 1024 ? panel.locator(".overflow-y-auto") : panel;
    await expect
      .poll(() => scrollable.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBe(0);
    await expect(
      panel.getByRole("button", { name: "Close details" }),
    ).toBeVisible();
  });

test("opens file details, rename, move, and sharing controls", async ({
  page,
}) => {
  await page.goto("/files");
  const menu = actionsButton(page, "Coast.jpg");
  await menu.click();
  await page.getByRole("menuitem", { name: "Details", exact: true }).click();
  await expect(
    page.getByRole("complementary", { name: "Details" }),
  ).toBeVisible();
  await menu.click();
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const input = page.getByRole("textbox", {
    name: "Rename Coast.jpg",
    exact: true,
  });
  await input.fill("Harbour holiday.jpg");
  await input.press("Enter");
  await expect(actionsButton(page, "Harbour holiday.jpg")).toBeVisible();
  await pickAction(page, "Harbour holiday.jpg", "Move…");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await pickAction(page, "Harbour holiday.jpg", "Manage links");
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("lists a failed health check under Needs attention", async ({ page }) => {
  await useScenario(page, "error");
  await page.goto("/admin");
  await expect(page.getByText("Files volume has a problem")).toBeVisible();
  await expect(page.getByText("Not writable")).toHaveCount(2);
  await expect(
    page.getByText("The restore check found a problem"),
  ).toBeVisible();
});

test("opens a job's runs and fixes its failed run in Details", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await useScenario(page, "error");
  // Without live pushes, the failed count must come from the refresh.
  await page.routeWebSocket("**/api/live", (socket) => socket.close());
  await page.goto("/admin/jobs");
  await page
    .getByRole("button", { name: "Details", exact: true })
    .first()
    .click();
  const dialog = page.getByRole("dialog");
  const runs = dialog.getByRole("list", { name: "Runs" });
  await runs.getByRole("button").first().click();
  await expect(runs.getByText("Started.")).toBeVisible();
  await expect(runs.getByText("Job handler started.")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "1 failed", exact: true }).click();
  const failed = dialog.getByRole("list", {
    name: "Failed Clean temporary uploads runs",
  });
  await failed.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(page.getByText("1 run dismissed.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "1 failed", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "2 failed", exact: true }).click();
  const previews = dialog.getByRole("list", {
    name: "Failed Create preview files runs",
  });
  await expect(previews.getByText("Gave up after 5 tries")).toBeVisible();
  await expect(previews.getByText("Failed again after a retry")).toBeVisible();
  await expect(previews.getByText(/took/)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("offers another try when the first run list fails to load", async ({
  page,
}) => {
  let fail = true;
  await page.route("**/api/admin/jobs?kind=**", (route) =>
    fail ? route.fulfill({ status: 503 }) : route.fallback(),
  );
  await page.goto("/admin/jobs");
  await page
    .getByRole("button", { name: "Details", exact: true })
    .first()
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Couldn't load the runs.")).toBeVisible();
  await expect(dialog.getByText("No runs yet.")).toHaveCount(0);
  fail = false;
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(
    dialog.getByRole("list", { name: "Runs" }).getByRole("listitem").first(),
  ).toBeVisible();
});

test("keeps the newest runs when an older refresh's body lands late", async ({
  page,
}) => {
  await useScenario(page, "error");
  // No live pushes, so only the two list reads below can change the card.
  await page.routeWebSocket("**/api/live", (socket) => socket.close());
  // The first run-list reply holds an extra old run, and its body waits for
  // `releaseLate`. Taking it would show that run next to the new one.
  await page.addInitScript(() => {
    const flags = window as unknown as Record<string, unknown>;
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (flags.lateStarted || !url.includes("jobs?kind=staging.cleanup"))
        return original(input, init);
      flags.lateStarted = true;
      const list = (await (await original(input, init)).json()) as {
        items: { id: string }[];
      };
      list.items.push({ ...list.items[0]!, id: "stale-run" });
      const body = new ReadableStream({
        start(controller) {
          flags.releaseLate = () => {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(list)));
            controller.close();
          };
        },
      });
      const res = new Response(body, {
        headers: { "content-type": "application/json" },
      });
      const json = res.json.bind(res);
      // Set once the page has handled the parsed body and drawn the result.
      res.json = async () => {
        const data: unknown = await json();
        setTimeout(() => requestAnimationFrame(() => (flags.lateDone = true)));
        return data;
      };
      return res;
    };
  });
  await page.goto("/admin/jobs");
  const card = page
    .getByRole("article")
    .filter({ hasText: "Clean temporary uploads" });
  await card.getByRole("button", { name: "Run now" }).click();
  await page.waitForFunction(() => "lateStarted" in window);
  await card.getByRole("button", { name: "Details", exact: true }).click();
  const runs = page.getByRole("dialog").getByRole("list", { name: "Runs" });
  await expect(runs.getByRole("listitem")).toHaveCount(1);
  await page.evaluate(() =>
    (window as unknown as { releaseLate: () => void }).releaseLate(),
  );
  await page.waitForFunction(() => "lateDone" in window);
  await expect(runs.getByRole("listitem")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(card.getByText("Hasn't run yet.")).toHaveCount(0);
});

test("keeps a person's changes until Save, and Discard puts them back", async ({
  page,
}) => {
  await page.goto("/admin/users/member");
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  const original = await name.inputValue();
  await name.fill("Someone Else");
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(name).toHaveValue(original);
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);

  await page
    .getByRole("textbox", { name: "Storage limit", exact: true })
    .fill("2");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  await page.reload();
  await expect(
    page.getByRole("textbox", { name: "Storage limit", exact: true }),
  ).toHaveValue("2");
  await expect(name).toHaveValue(original);
});

test("invites a sample user through the real admin form", async ({ page }) => {
  await page.goto("/admin/users");
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  const form = page.getByRole("dialog");
  await form
    .getByRole("textbox", { name: "Email", exact: true })
    .fill("browser-invite@staaash.test");
  await form.getByText("Admin", { exact: true }).click();
  await form
    .getByRole("textbox", { name: "Password", exact: true })
    .fill("sample-pass-1234");
  await form.getByRole("button", { name: "Invite", exact: true }).click();
  await expect(
    form.getByText("browser-invite@staaash.test", { exact: true }),
  ).toBeVisible();
  await expect(
    form.getByText("sample-pass-1234", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  const row = page.getByRole("link").filter({
    hasText: "browser-invite@staaash.test",
  });
  await expect(row.getByText("Admin", { exact: true })).toBeVisible();
});

test("saves a size in the unit picked last, with and without a Save button", async ({
  page,
}) => {
  const pickTerabytes = async (form: Locator) => {
    await form.getByRole("combobox", { name: "Unit" }).click();
    await page.getByRole("option", { name: "TB" }).click();
  };
  const terabyte = 1024 ** 4;

  await page.goto("/admin/users");
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  const invite = page.getByRole("dialog");
  await invite
    .getByRole("textbox", { name: "Email", exact: true })
    .fill("browser-limit@staaash.test");
  await invite
    .getByRole("textbox", { name: "Password", exact: true })
    .fill("sample-pass-1234");
  await invite.getByRole("textbox", { name: "Storage limit" }).fill("1");
  await pickTerabytes(invite);
  const invited = page.waitForRequest("**/api/admin/users");
  await invite.getByRole("button", { name: "Invite", exact: true }).click();
  expect(Number((await invited).postDataJSON().storageLimitBytes)).toBe(
    terabyte,
  );

  await page.goto("/shared");
  await page.getByText("Family", { exact: true }).first().dblclick();
  const share = page.getByRole("dialog", { name: /^Share "/ });
  const limit = share.getByRole("textbox", { name: "Size limit" });
  if (!(await limit.isVisible()))
    await share.getByRole("button", { name: "Family" }).first().click();
  const saved = () => page.waitForRequest(/\/api\/shares\/[^/]+\/update$/);
  const first = saved();
  await limit.fill("2");
  await limit.press("Tab");
  expect((await first).postDataJSON().uploadLimitBytes).toBe(2 * 1024 ** 3);
  const second = saved();
  await pickTerabytes(share);
  expect((await second).postDataJSON().uploadLimitBytes).toBe(2 * terabyte);
});

test("shows a share link as a QR code to save or copy as a picture", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/shared");
  await page
    .getByRole("main")
    .getByText("Family", { exact: true })
    .first()
    .dblclick();
  const share = page.getByRole("dialog", { name: /^Share "/ });
  await share.getByRole("button", { name: "QR code" }).click();
  await expect(
    page.getByRole("img", { name: "QR code for this link" }),
  ).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByText("Save picture").click();
  expect((await download).suggestedFilename()).toBe("Documents QR code.png");
  await page.getByRole("button", { name: "Copy picture" }).click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(
    await page.evaluate(
      async () => (await navigator.clipboard.read())[0]?.types,
    ),
  ).toEqual(["image/png"]);
});

test("unlocks a nested public file and renders the actual image", async ({
  page,
}) => {
  await page.goto("/s/owner-locked-folder/files/owner-photo-1");
  await page.getByLabel("Password", { exact: true }).fill("preview-password");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  const viewer = page.getByRole("dialog");
  await expect(viewer).toBeVisible();
  await expect
    .poll(() =>
      viewer
        .locator("img")
        .evaluateAll((images) =>
          images.some(
            (image) =>
              image instanceof HTMLImageElement &&
              image.complete &&
              image.naturalWidth > 0,
          ),
        ),
    )
    .toBe(true);
});

for (const route of [
  "/files/f/missing-folder",
  "/files/view/missing-file",
  "/files/view/owner-unknown",
])
  test(`shows the missing-item screen for ${route}`, async ({ page }) => {
    await page.goto(route);
    await expect(
      page.getByRole("heading", {
        name: "This page doesn't exist",
        exact: true,
      }),
    ).toBeVisible();
  });

test("resolves a stopped storage change from Maintenance", async ({ page }) => {
  await page.goto("/__ui");
  await expect(
    page.getByRole("button", { name: "Reset samples" }),
  ).toBeVisible();
  await useScenario(page, "busy");
  await page.goto("/admin/maintenance");
  await page.getByRole("link", { name: "Review 1", exact: true }).click();
  await page.getByRole("link", { name: "Review", exact: true }).click();
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/maintenance\/changes$/);
  await page.goto("/admin/maintenance");
  await expect(
    page.getByText("Every move, rename and trash finished."),
  ).toBeVisible();
  await page.goto("/files/f/owner-photos");
  await expect(actionsButton(page, "Coast - 01.jpg")).toBeVisible();
});

test("accepts an upload through the real file picker", async ({ page }) => {
  await page.goto("/files");
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: "Browser upload.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Uploaded from the frontend preview."),
    });
  await expect(actionsButton(page, "Browser upload.txt")).toBeVisible();
  await page.reload();
  await expect(actionsButton(page, "Browser upload.txt")).toBeVisible();
});

/** Makes the preview report that Trip notes changed somewhere else. */
async function changeNotesElsewhere(page: Page) {
  await page.route("**/api/sync/changes**", (route) =>
    route.fulfill({
      json: {
        changes: [
          {
            seq: "999",
            itemType: "file",
            itemId: "owner-notes",
            storageRevision: 2,
            kind: "updated",
          },
        ],
        cursor: "999",
        hasMore: false,
      },
    }),
  );
  // Any change in the preview tells open pages over the live socket.
  await page.request.post("/api/files/files/owner-notes/opened", {
    headers: { Origin: new URL(page.url()).origin },
  });
  return page.getByRole("status").filter({ hasText: "This file changed" });
}

/**
 * Makes a folder while page timers stand still, and holds the answer until the
 * live notice about it is in. Leaves off as the page starts its own reload.
 */
async function makeFolderAfterItsNotice(page: Page) {
  await page.clock.install();
  const opened = page.waitForEvent("websocket", (socket) =>
    socket.url().endsWith("/api/live"),
  );
  await page.goto("/files");
  const live = await opened;
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "New folder" }).click();
  const name = page.getByRole("textbox", { name: "Folder name" });
  await name.fill("My folder");
  await page.route("**/api/files/folders", async (route) => {
    const noticed = live.waitForEvent("framereceived", ({ payload }) =>
      String(payload).includes('"changes"'),
    );
    const response = await route.fetch();
    await noticed;
    await route.fulfill({ response });
  });
  await page.clock.pauseAt(Date.now() + 60_000);
  let reloads = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/api/views/shell")) reloads++;
  });
  await name.press("Enter");
  await expect.poll(() => reloads).toBe(1);
  return () => reloads;
}

test("reloads once after your own change", async ({ page }) => {
  const reloads = await makeFolderAfterItsNotice(page);
  await page.clock.runFor(5_000);
  await expect(page.getByRole("row", { name: /My folder/ })).toBeVisible();
  expect(reloads()).toBe(1);
});

test("shows a change made elsewhere right after your own", async ({ page }) => {
  const reloads = await makeFolderAfterItsNotice(page);
  await page.request.post("/api/files/files/owner-coast/rename", {
    headers: { Origin: new URL(page.url()).origin },
    data: { name: "Renamed elsewhere.jpg" },
  });
  await page.clock.resume();
  await expect(
    page.getByRole("row", { name: /Renamed elsewhere/ }),
  ).toBeVisible();
  // The page's own reload can already show it, so count the second one too.
  await expect.poll(reloads).toBe(2);
});

/** Holds reads of the saved Trip notes until the returned call. */
async function holdNotesRead(page: Page) {
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route(
    "**/api/files/files/owner-notes/content**",
    async (route) => {
      await held;
      await route.continue();
    },
  );
  return release;
}

async function editNotes(page: Page) {
  await page.goto("/files/view/owner-notes");
  await page.getByRole("button", { name: "Edit" }).click();
  const editor = page.locator(".cm-content").first();
  await expect(editor).toBeVisible();
  return async (text: string) => {
    await editor.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(text);
  };
}

test("tells an open file it changed somewhere else", async ({ page }) => {
  await page.goto("/files/view/owner-notes");
  await expect(page.getByRole("button", { name: "Edit" })).toBeVisible();
  const notice = await changeNotesElsewhere(page);
  await expect(notice.getByRole("button", { name: "Reload" })).toBeVisible();
});

test("keeps typing that lands while the editor reloads a changed file", async ({
  page,
}) => {
  const type = await editNotes(page);
  const notice = await changeNotesElsewhere(page);
  const release = await holdNotesRead(page);
  await notice.getByRole("button", { name: "Reload" }).click();
  await type(" typed during reload");
  release();
  await expect(
    page.getByRole("textbox", { name: "Your version" }),
  ).toContainText("typed during reload");
});

test("keeps your text when Compare is clicked twice", async ({ page }) => {
  const type = await editNotes(page);
  await type(" my unsaved words");
  const notice = await changeNotesElsewhere(page);
  const release = await holdNotesRead(page);
  const compare = notice.getByRole("button", { name: "Compare" });
  await compare.click();
  await compare.click();
  release();
  const mine = page.getByRole("textbox", { name: "Your version" });
  await expect(mine).toContainText("my unsaved words");
  // A second read landing late must not replace it.
  await page.waitForTimeout(500);
  await expect(mine).toContainText("my unsaved words");
});

test("renders varied drive samples in both themes at wide and narrow widths", async ({
  page,
}, info) => {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/files");
      await expect(actionsButton(page, "Coast.jpg")).toBeVisible();
      await expect(page.locator("html")).toHaveClass(new RegExp(colorScheme));
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: info.outputPath(`drive-${colorScheme}-${width}.png`),
        fullPage: true,
      });
    }
  }
});

test("selects a sample file without selecting the photo archive folder", async ({
  page,
}) => {
  await page.goto("/files");
  await page
    .getByRole("row")
    .filter({
      has: actionsButton(page, "Trip documents WWWWWW.zip"),
    })
    .click();
  await expect(page.getByRole("row", { selected: true })).toHaveCount(1);
  await expect(
    page.getByRole("row").filter({
      has: actionsButton(page, "Photo archive"),
    }),
  ).toHaveAttribute("aria-selected", "false");
});

const numberedLines = (count: number) =>
  Array.from({ length: count }, (_, i) => `line ${i + 1}\n`).join("");

async function openText(page: Page, name: string, text: string) {
  await page.goto("/files");
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
  await page.getByRole("row").filter({ hasText: name }).dblclick();
  const viewer = page.getByRole("dialog", { name });
  await expect(
    viewer.getByRole("button", { name: "Copy", exact: true }),
  ).toBeVisible();
  return viewer;
}

/** Scrolls the text view to its top or bottom edge. */
const scrollText = (viewer: Locator, edge: "top" | "bottom") =>
  viewer.locator(".cm-scroller").evaluate((scroller, to) => {
    scroller.scrollTop = to === "top" ? 0 : scroller.scrollHeight;
  }, edge);

for (const [name, lines] of [
  ["Short log.txt", 3],
  ["Empty log.txt", 0],
] as const)
  test(`opens ${name} in full`, async ({ page }) => {
    const viewer = await openText(page, name, numberedLines(lines));
    if (lines)
      await expect(
        viewer.getByText(`line ${lines}`, { exact: true }),
      ).toBeVisible();
  });

test("finds and copies text far past the screen in a 50,000-line file", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  // CRLF, which the view stores as "\n" and Copy must give back.
  const text = numberedLines(50_000).replaceAll("\n", "\r\n");
  const viewer = await openText(page, "Huge log.txt", text);

  await page.keyboard.press("ControlOrMeta+f");
  const find = viewer.getByLabel("Find in file");
  await find.fill("line 49990");
  await expect(viewer.getByText("1 of 1", { exact: true })).toBeVisible();
  await expect(
    viewer.getByText("line 49990", { exact: true }),
  ).toBeInViewport();

  // Escape closes find, not the viewer.
  await find.press("Escape");
  await expect(find).toBeHidden();
  await expect(viewer).toBeVisible();

  await viewer.getByRole("button", { name: "Copy", exact: true }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied === text).toBe(true);
});

test("Try again opens a file whose first part failed", async ({ page }) => {
  await page.goto("/files");
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: "Flaky.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("hello\n"),
    });
  let failing = true;
  await page.route("**/api/files/files/*/content?*", (route) =>
    failing ? route.abort() : route.fallback(),
  );
  await page.getByRole("row").filter({ hasText: "Flaky.txt" }).dblclick();
  const viewer = page.getByRole("dialog", { name: "Flaky.txt" });
  await expect(
    viewer.getByText("This file could not be loaded."),
  ).toBeVisible();
  failing = false;
  await viewer.getByRole("button", { name: "Try again" }).click();
  await expect(viewer.getByText("hello", { exact: true })).toBeVisible();
});

test("loads the rest when the text is too short to scroll", async ({
  page,
}) => {
  // Six 1 MiB lines: with Wrap off they fit on one screen.
  const line = `${"x".repeat(1024 * 1024 - 1)}\n`;
  await serveText(page, Buffer.from(line.repeat(6)));
  const viewer = await openText(page, "Big log.txt", "small");
  const status = statusBar(viewer);
  await expect(status).toHaveText(/^First 4\.0 MB of 6\.0 MB$/);
  await viewer.getByRole("button", { name: "Wrap" }).click();
  await expect(status).toBeHidden();
});

test("keeps a CRLF whole where a part ends, and copies it back", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  // The first part has no line break and ends on the CR of a CRLF.
  const text = `${"x".repeat(4 * 1024 * 1024 - 1)}\r\nnext\r\n`;
  await serveText(page, Buffer.from(text));
  const viewer = await openText(page, "Big log.txt", "small");
  await viewer.getByRole("button", { name: "Wrap" }).click();
  await expect(statusBar(viewer)).toBeHidden();
  await expect(viewer.getByText("next", { exact: true })).toHaveAttribute(
    "data-line",
    "2",
  );
  await viewer.getByRole("button", { name: "Copy", exact: true }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied === text).toBe(true);
});

test("find steps through matches in any case and wraps around", async ({
  page,
}) => {
  // "İ" lowercases to two characters; the matches after it must not shift.
  const viewer = await openText(
    page,
    "Fruit.txt",
    "Apple\nİ apple pie ας\nno match\nAPPLE and apple\nΟΔΟΣ\n",
  );
  await page.keyboard.press("ControlOrMeta+f");
  const find = viewer.getByLabel("Find in file");
  await find.fill("apple");
  const count = (text: string) =>
    expect(viewer.getByText(text, { exact: true })).toBeVisible();
  const marks = viewer.locator(".cm-searchMatch");
  await count("1 of 4");
  // Every match is marked, and the current one stands out.
  await expect(marks).toHaveCount(4);
  await expect(viewer.locator(".cm-searchMatch-selected")).toHaveText("Apple");
  await find.press("Enter");
  await count("2 of 4");
  await find.press("Enter");
  await find.press("Enter");
  await count("4 of 4");
  await find.press("Enter");
  await count("1 of 4");
  await find.press("Shift+Enter");
  await count("4 of 4");
  await find.fill("pear");
  await count("No matches");
  // A final sigma is written "ς", but still matches "Σ".
  await find.fill("Σ");
  await count("1 of 2");
  await expect(marks).toHaveText(["ς", "Σ"]);
  // A long pasted query answers at once, with many different characters.
  await find.fill(
    Array.from({ length: 10_000 }, (_, i) =>
      String.fromCodePoint(0x4e00 + i),
    ).join(""),
  );
  await count("No matches");
});

/**
 * Serves the file's content from the test, so it can be larger than the
 * preview's upload limit and change between requests.
 */
async function serveText(
  page: Page,
  text: Buffer,
  version: () => string = () => '"1"',
) {
  await page.route("**/api/files/files/*/content?*", (route) => {
    const [, start = "0", end = String(text.length - 1)] =
      /bytes=(\d+)-(\d+)/.exec(route.request().headers().range ?? "") ?? [];
    const last = Math.min(Number(end), text.length - 1);
    return route.fulfill({
      status: 206,
      headers: {
        "content-type": "text/plain",
        "content-range": `bytes ${start}-${last}/${text.length}`,
        etag: version(),
      },
      body: text.subarray(Number(start), last + 1),
    });
  });
}

const statusBar = (viewer: Locator) =>
  viewer.getByText(/^(First|Last) [\d.]+ MB of [\d.]+ MB/);

for (const [ending, eol] of [
  ["LF", "\n"],
  ["CRLF", "\r\n"],
] as const)
  test(`loads a 6 MB ${ending} file as it scrolls, from the start or the end`, async ({
    page,
  }) => {
    const lines = 500_000;
    const file = Buffer.from(numberedLines(lines).replaceAll("\n", eol));
    await serveText(page, file);
    const viewer = await openText(page, "Big log.txt", "small");
    const status = statusBar(viewer);

    await expect(status).toHaveText(/^First 4\.0 MB of \d\.\d MB$/);
    await expect(viewer.locator(".cm-numbered")).toHaveCount(1);
    await scrollText(viewer, "bottom");
    // The rest arrives, so the whole file is loaded and the bar goes away.
    await expect(status).toBeHidden();
    await scrollText(viewer, "bottom");
    await expect(
      viewer.getByText(`line ${lines}`, { exact: true }),
    ).toBeInViewport();

    await page.keyboard.press("Escape");
    await page.getByRole("row").filter({ hasText: "Big log.txt" }).dblclick();
    await viewer.getByRole("button", { name: "Jump to end" }).click();
    await expect(status).toHaveText(/^Last 4\.0 MB of/);
    await expect(
      viewer.getByText(`line ${lines}`, { exact: true }),
    ).toBeInViewport();
    // Lines before the end were never counted, so they carry no numbers.
    await expect(viewer.locator(".cm-numbered")).toHaveCount(0);
    // The end view starts at the first whole line of the last 4 MiB.
    const from = file.indexOf("\n", file.length - 4 * 1024 * 1024) + 1;
    const firstLine = file.subarray(from, file.indexOf(eol, from)).toString();
    await scrollText(viewer, "top");
    await expect(status).toBeHidden();
    await expect(viewer.locator(".cm-numbered")).toHaveCount(1);
    // The earlier text arrives above, so the reader stays on their line.
    await expect(viewer.getByText(firstLine, { exact: true })).toBeInViewport();
    await scrollText(viewer, "top");
    await expect(viewer.getByText("line 1", { exact: true })).toBeInViewport();
  });

test("Try again repeats the jump that failed", async ({ page }) => {
  const lines = 500_000;
  await serveText(page, Buffer.from(numberedLines(lines)));
  const viewer = await openText(page, "Big log.txt", "small");
  await page.route("**/api/files/files/*/content?*", (route) => route.abort(), {
    times: 1,
  });
  await viewer.getByRole("button", { name: "Jump to end" }).click();
  await viewer.getByRole("button", { name: "Try again" }).click();
  await expect(statusBar(viewer)).toHaveText(/^Last 4\.0 MB of/);
  await expect(
    viewer.getByText(`line ${lines}`, { exact: true }),
  ).toBeInViewport();
});

test("find counts again as parts load, and says what it searched", async ({
  page,
}) => {
  const lines = 500_000;
  await serveText(page, Buffer.from(numberedLines(lines)));
  const viewer = await openText(page, "Big log.txt", "small");
  await page.keyboard.press("ControlOrMeta+f");
  const find = viewer.getByLabel("Find in file");
  await expect(find).toHaveAttribute("placeholder", "Find in loaded text");
  await find.fill(`line ${lines}`);
  await expect(viewer.getByText("Not in loaded text")).toBeVisible();
  await scrollText(viewer, "bottom");
  // Typing searches after a short pause. If the part lands first, that search
  // jumps to the match ("1 of 1"); otherwise the recount says "1 found".
  await expect(viewer.getByText(/^1 (found|of 1)$/)).toBeVisible();
});

test("loads a file that is one line longer than a part", async ({ page }) => {
  // Minified JSON: one 5 MiB line, then a line break.
  await serveText(page, Buffer.from(`${"x".repeat(5 * 1024 * 1024)}\n`));
  const viewer = await openText(page, "Big log.txt", "small");
  const status = statusBar(viewer);
  await viewer.getByRole("button", { name: "Jump to end" }).click();
  await expect(status).toHaveText(/^Last 4\.0 MB of 5\.0 MB$/);
  await scrollText(viewer, "top");
  await expect(status).toBeHidden();
});

test("loads one part per trip to the bottom of a very long file", async ({
  page,
}) => {
  await serveText(page, Buffer.from(numberedLines(900_000)));
  const viewer = await openText(page, "Big log.txt", "small");
  const status = statusBar(viewer);
  await scrollText(viewer, "bottom");
  await expect(status).toHaveText(/^First 8\.0 MB of/);
  // Past 7 million px the scrollbar stops growing; the reader must not stay
  // at the bottom and pull in part after part.
  await page.waitForTimeout(1500);
  await expect(status).toHaveText(/^First 8\.0 MB of/);
  await scrollText(viewer, "bottom");
  await expect(status).toBeHidden();
});

test("stops loading a file that changed since it opened", async ({ page }) => {
  let version = 1;
  await serveText(page, Buffer.from(numberedLines(500_000)), () => {
    const tag = `"${version}"`;
    version += 1;
    return tag;
  });
  const viewer = await openText(page, "Big log.txt", "small");
  await scrollText(viewer, "bottom");
  await expect(
    viewer.getByText("This file changed. Reopen it to see the new version."),
  ).toBeVisible();
  await expect(
    viewer.getByRole("button", { name: "Jump to end" }),
  ).toBeDisabled();
});

test("opens Markdown over 256 KB as source", async ({ page }) => {
  const viewer = await openText(
    page,
    "Big notes.md",
    "# Notes\n\n" + "- item\n".repeat(40_000),
  );
  await expect(viewer.getByText("Too large to show formatted")).toBeVisible();
  await expect(viewer.getByRole("tab", { name: "Formatted" })).toHaveCount(0);
  await expect(viewer.getByText("# Notes", { exact: true })).toBeVisible();
});

test("search narrows both Settings pages to the matching rows", async ({
  page,
}) => {
  await page.goto("/__ui");
  await useScenario(page, "owner");
  await page.goto("/settings");
  await page.getByRole("button", { name: "Appearance" }).click();
  const search = page.getByLabel("Search settings");
  await search.fill("pins");
  await expect(page.getByText("Show pins in the sidebar")).toBeVisible();
  await expect(page.getByText("Start page", { exact: true })).toBeHidden();
  await search.fill("theme");
  await expect(page.getByRole("radiogroup", { name: "Theme" })).toBeVisible();
  await expect(page.getByText("Show pins in the sidebar")).toBeHidden();
  await search.fill("");
  await expect(page.getByText("Start page", { exact: true })).toBeVisible();

  // A phone shows one category at a time, so the filter must stay in view.
  await page.setViewportSize({ width: 390, height: 900 });
  await page.getByRole("button", { name: "Back to Settings" }).click();
  await page.getByLabel("Search settings").fill("pins");
  await page.getByRole("button", { name: /Appearance/ }).click();
  await expect(page.getByLabel("Search settings")).toHaveValue("pins");
  await expect(page.getByText("Start page", { exact: true })).toBeHidden();
  await page.getByLabel("Search settings").fill("");
  await expect(page.getByText("Start page", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });

  await page.goto("/admin/settings");
  await page.getByLabel("Search settings").fill("upload timeout");
  await expect(page.getByText("Upload timeout", { exact: true })).toBeVisible();
  await expect(page.getByText("Max upload size", { exact: true })).toBeHidden();
  await page.getByLabel("Search settings").fill("no such setting");
  await expect(
    page.getByText('No setting matches "no such setting".'),
  ).toBeVisible();
});

test("says in plain words that the server can't be reached", async ({
  page,
  context,
}) => {
  await page.goto("/files");
  await expect(page.getByRole("row").nth(1)).toBeVisible();
  await context.setOffline(true);
  await page.evaluate(() =>
    window.dispatchEvent(new Event("staaash:list-refresh")),
  );
  const status = page
    .getByRole("status")
    .filter({ hasText: "Couldn't reach the server." });
  await expect(status).toBeVisible();
  await context.setOffline(false);
  await status.getByRole("button", { name: "Try again" }).click();
  await expect(status).toBeHidden();
});

test("right-clicking free space acts on the open folder", async ({ page }) => {
  const menu = page.getByRole("menu");
  const item = (name: string) =>
    menu.getByRole("menuitem", { name, exact: true });
  const openMenu = async () => {
    await expect(page.getByRole("button", { name: "Details" })).toBeVisible();
    const space = page.locator("[data-workspace-content]");
    const box = (await space.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, 1300, { button: "right" });
    await expect(item("Refresh")).toBeVisible();
  };

  // Tall enough to leave free space under every row.
  await page.setViewportSize({ width: 1280, height: 1400 });
  await page.goto("/files");
  await openMenu();
  await expect(item("Share")).toBeHidden();
  await expect(item("Download as zip")).toBeHidden();

  await page.goto("/files/f/owner-empty");
  await openMenu();
  const zip = page.waitForRequest("**/api/files/archives");
  await item("Download as zip").click();
  expect((await zip).postDataJSON()).toEqual({ ids: ["owner-empty"] });
  await openMenu();
  await item("Add to favorites").click();
  await openMenu();
  await expect(item("Remove from favorites")).toBeVisible();
  await item("Share").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Empty folder");
  await dialog.getByRole("button", { name: /^View See/ }).click();
  await expect
    .poll(async () => {
      const response = await page.request.get("/api/views/files/owner-empty");
      return (await response.json()).shareLookup.currentFolderShares.length;
    })
    .toBe(1);
  await page.reload();
  await openMenu();
  await expect(item("Manage links")).toBeVisible();
});

test("the Undo message leaves the phone tabs free", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/files");
  await pickAction(page, "Afternoon nap.jpg", "Move to trash");
  const undo = page.getByRole("button", { name: "Undo" });
  await expect(undo).toBeVisible();
  // A click would wait for the message to go, so this compares their places.
  const tabs = page.locator("[data-workspace-mobile-nav]");
  const { y: tabsTop } = (await tabs.boundingBox())!;
  await expect
    .poll(async () => {
      const box = await undo.boundingBox();
      return box && box.y + box.height < tabsTop;
    })
    .toBe(true);
});
