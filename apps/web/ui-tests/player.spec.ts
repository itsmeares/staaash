import { expect, test, type Page } from "@playwright/test";

const media = (page: Page) => page.locator("video, audio").first();
const viewer = (page: Page, name: string) =>
  expect(page.locator("[data-slot=media-viewer]")).toHaveAttribute(
    "aria-label",
    name,
  );
const read = (page: Page) =>
  media(page).evaluate((element: HTMLMediaElement) => ({
    ended: element.currentTime === element.duration,
    paused: element.paused,
    rate: element.playbackRate,
    volume: element.volume,
  }));

/** The page's own request, so it changes this browser's sample drive. */
const post = (page: Page, url: string, body: object) =>
  page.evaluate(
    async ([to, json]) => {
      const response = await fetch(to!, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: json,
      });
      return response.text();
    },
    [url, JSON.stringify(body)],
  );

async function open(page: Page, id: string) {
  await page.goto(`/files/view/${id}`);
  await expect
    .poll(() =>
      media(page).evaluate((element: HTMLMediaElement) => element.duration > 0),
    )
    .toBe(true);
  await media(page).evaluate((element: HTMLMediaElement) => {
    element.pause();
    element.currentTime = 0;
  });
}

for (const [id, name, next] of [
  ["owner-film", "Morning light.mp4", "A quiet morning.wav"],
  ["owner-audio", "A quiet morning.wav", "Copy of Dark Suppliers.pdf"],
] as const)
  test(`arrows skip inside ${name}, with Shift they change the file`, async ({
    page,
  }) => {
    await open(page, id);
    // The samples are shorter than one skip.
    await page.keyboard.press("ArrowRight");
    await expect.poll(async () => (await read(page)).ended).toBe(true);
    await viewer(page, name);
    await page.keyboard.press("Shift+ArrowRight");
    await viewer(page, next);
  });

test("volume carries over to the next video or song", async ({ page }) => {
  await open(page, "owner-film");
  await page.keyboard.press("ArrowDown");
  // The change is saved a moment after it is heard.
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("staaash:volume")))
    .toBe("0.9");
  await open(page, "owner-audio");
  expect((await read(page)).volume).toBeCloseTo(0.9);
});

test("the speed menu changes the speed, and Escape only closes the menu", async ({
  page,
}) => {
  await open(page, "owner-film");
  const speed = page.getByRole("button", { name: /^Speed/ });
  await speed.focus();
  await page.keyboard.press("ArrowDown");
  expect((await read(page)).volume).toBe(1);
  await page.getByRole("menuitemradio", { name: "1.5×" }).click();
  await expect.poll(async () => (await read(page)).rate).toBe(1.5);
  await speed.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await viewer(page, "Morning light.mp4");
});

for (const [id, name, next] of [
  ["owner-film", "Morning light.mp4", "A quiet morning.wav"],
  ["owner-audio", "A quiet morning.wav", "Copy of Dark Suppliers.pdf"],
])
  test(`${name} opens again at the speed picked before`, async ({ page }) => {
    await open(page, id);
    await page.getByRole("button", { name: /^Speed/ }).click();
    await page.getByRole("menuitemradio", { name: "2×" }).click();
    await page.keyboard.press("Shift+ArrowRight");
    await viewer(page, next);
    await page.keyboard.press("Shift+ArrowLeft");
    await viewer(page, name);
    await expect(page.getByRole("button", { name: "Speed, 2×" })).toBeVisible();
    await expect.poll(async () => (await read(page)).rate).toBe(2);
  });

test("a song goes on in the mini player on another page", async ({ page }) => {
  await open(page, "owner-audio");
  await media(page).evaluate((element: HTMLMediaElement) => {
    element.loop = true;
    return element.play();
  });
  await page.getByRole("button", { name: "Mini player" }).click();
  await expect(page.locator("[data-slot=media-viewer]")).toHaveCount(0);
  await page.getByRole("link", { name: "Recent" }).first().click();
  await expect(page).toHaveURL(/recent/);
  const mini = page.getByRole("group", { name: "Mini player" });
  await expect(mini).toBeVisible();
  expect((await read(page)).paused).toBe(false);
  await mini.getByRole("button", { name: "Stop and close" }).click();
  await expect(mini).toHaveCount(0);
  await expect(page.locator("audio[src]")).toHaveCount(0);
});

test("a click beside the song goes back to the files", async ({ page }) => {
  await open(page, "owner-audio");
  await page.mouse.click(200, 300);
  await expect(page.locator("[data-slot=media-viewer]")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Mini player" })).toBeVisible();
});

test("a song without a cover shows a CD that turns while it plays", async ({
  page,
}) => {
  await open(page, "owner-audio");
  const cd = page.getByRole("group", { name: "Audio player" }).locator("img");
  const turned = async () => {
    const before = await cd.evaluate((el) => getComputedStyle(el).transform);
    await page.waitForTimeout(100);
    return (
      before !== (await cd.evaluate((el) => getComputedStyle(el).transform))
    );
  };
  // The sample is a second long.
  await media(page).evaluate((element: HTMLMediaElement) => {
    element.loop = true;
  });
  await expect.poll(turned).toBe(false);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(turned).toBe(true);
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(turned).toBe(false);
});

test("a song the browser can't play says so", async ({ page }) => {
  await page.route("**/files/owner-audio/content*", (route) =>
    route.fulfill({ contentType: "audio/wav", body: "not a song" }),
  );
  await page.goto("/files/view/owner-audio");
  await expect(
    page.getByText("Your browser can't play this song"),
  ).toBeVisible();
  await expect(page.getByRole("group", { name: "Audio player" })).toHaveCount(
    0,
  );
  await page.mouse.click(200, 300);
  await expect(page.locator("[data-slot=media-viewer]")).toHaveCount(0);
  await expect(page.locator("[data-slot=mini-player]")).toHaveCount(0);
});

test("a song that moves to Locked stops", async ({ page }) => {
  await open(page, "owner-audio");
  await post(page, "/api/locked/pin", { pin: "123456" });
  await page.keyboard.press("i");
  const mini = page.getByRole("group", { name: "Mini player" });
  await expect(mini).toBeVisible();
  // The same key opens Details everywhere else.
  expect(
    await page.evaluate(() => localStorage.getItem("staaash:details-open")),
  ).toBe(null);
  await page
    .locator("[data-list-item]")
    .filter({ hasText: "A quiet morning" })
    .first()
    .click({ button: "right" });
  // The move goes through, but the answer gets lost on the way.
  await page.route("**/api/files/move", async (route) => {
    await route.fetch();
    await route.abort();
  });
  await page.getByRole("menuitem", { name: "Move to Locked" }).click();
  await page.getByRole("button", { name: "Move to Locked" }).click();
  await expect(mini).toHaveCount(0);
  await expect(page.locator("audio[src]")).toHaveCount(0);
});

test("a song in a shared folder gives the system no name", async ({ page }) => {
  await page.goto("/files");
  await post(page, "/api/files/move", {
    destinationFolderId: "owner-documents",
    items: [{ id: "owner-audio", kind: "file" }],
  });
  const share = await post(page, "/api/shares", {
    targetType: "folder",
    folderId: "owner-documents",
  });
  await page.goto(/\/s\/[\w-]+/.exec(share)![0]);
  await page
    .locator("[data-list-item]")
    .filter({ hasText: "A quiet morning" })
    .first()
    .click();
  await expect(page.getByRole("group", { name: "Audio player" })).toBeVisible();
  await expect(page.locator("audio[src]")).toHaveCount(1);
  expect(await page.evaluate(() => navigator.mediaSession.metadata)).toBe(null);
});

test("a browser that blocks storage still plays, and stays muted", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const { getItem } = Storage.prototype;
    Storage.prototype.getItem = function (key) {
      if (key === "staaash:volume") throw new DOMException("blocked");
      return getItem.call(this, key);
    };
  });
  await open(page, "owner-audio");
  await page.keyboard.press("m");
  await expect(page.getByRole("button", { name: "Unmute" })).toBeVisible();
  await page.keyboard.press("i");
  const mini = page.getByRole("group", { name: "Mini player" });
  await expect(mini).toBeVisible();
  expect(
    await media(page).evaluate((element: HTMLMediaElement) => element.muted),
  ).toBe(true);
  await open(page, "owner-film");
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await read(page)).ended).toBe(true);
  await expect(page.getByLabel("Volume")).toBeVisible();
});

test("the system gets the song's name until the song stops", async ({
  page,
}) => {
  const title = () =>
    page.evaluate(() => navigator.mediaSession.metadata?.title ?? null);
  await open(page, "owner-audio");
  expect(await title()).toBe("A quiet morning");
  await page.keyboard.press("Escape");
  await expect.poll(title).toBe(null);
});

test("closing the viewer stops the song", async ({ page }) => {
  await open(page, "owner-audio");
  await page.keyboard.press("Escape");
  await expect(page.locator("audio[src]")).toHaveCount(0);
});

test.describe("on a phone", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });

  test("a tap just above the controls reaches the video", async ({ page }) => {
    await open(page, "owner-film");
    const { x, y, width } = (await page
      .locator("[data-scrubber]")
      .boundingBox())!;
    expect(
      await page.evaluate(
        ([left, top]) => document.elementFromPoint(left!, top!)?.tagName,
        [x + width / 2, y - 12],
      ),
    ).toBe("VIDEO");
  });

  test("a swipe on a video opens the next file", async ({ page }) => {
    await open(page, "owner-film");
    const touch = await page.context().newCDPSession(page);
    const send = (type: string, x?: number) =>
      touch.send("Input.dispatchTouchEvent", {
        type: type as "touchStart",
        touchPoints: x === undefined ? [] : [{ x, y: 420 }],
      });
    await send("touchStart", 320);
    for (const x of [260, 200, 140]) await send("touchMove", x);
    await send("touchEnd");
    await viewer(page, "A quiet morning.wav");
  });
});
