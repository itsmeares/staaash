import { expect as baseExpect, test } from "@playwright/test";

const expect = baseExpect.configure({ timeout: 20_000 });
test.setTimeout(90_000);
test.use({ permissions: ["clipboard-read", "clipboard-write"] });

for (const role of ["owner", "admin", "member"] as const) {
  test(`explains recovery to the ${role} without enabling file actions`, async ({
    page,
  }) => {
    await page.request.post("/__ui/scenario", {
      form: { scenario: "busy" },
      maxRedirects: 0,
    });
    if (role !== "owner") {
      await page.request.post("/api/auth/sign-in", {
        data: { email: `${role}@staaash.test`, password: "preview-password" },
      });
    }
    await page.goto("/files");
    const row = page.locator(`[data-list-item="${role}-photos"]`);
    await expect(row).toHaveAttribute("aria-disabled", "true");
    const help = row.getByRole("button", { name: "Needs a storage check" });
    await help.focus();
    await page.keyboard.press("Enter");
    const popup = page.getByRole("dialog");
    await expect(popup).toContainText("Staaash stopped this change");
    await expect(popup).toContainText("sample-move");
    if (role === "member") {
      await expect(popup).toContainText("Contact the instance owner");
      await expect(popup.getByRole("link")).toHaveCount(0);
      expect(
        (
          await page.request.get(
            "/api/views/admin/storage?mutationId=sample-move",
          )
        ).status(),
      ).toBe(403);
    } else {
      await popup.getByRole("link", { name: "Review this change" }).click();
      await expect(page).toHaveURL(
        /\/admin\/maintenance\/changes\/sample-move$/,
      );
      await expect(
        page.getByRole("heading", { name: "Folder move" }),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: "Finish" })).toHaveCount(
        role === "owner" ? 1 : 0,
      );
      await page.getByRole("button", { name: "Copy details" }).click();
      await expect(
        page.getByRole("button", { name: "Copy details" }),
      ).toContainText("Copied");
      expect(
        await page.evaluate(() => navigator.clipboard.readText()),
      ).toContain("Both rename source and target exist.");
    }
    await page.goto(`/files/storage-unavailable?folderId=${role}-photos`);
    await expect(
      page.getByRole("heading", { name: "Storage needs a check" }),
    ).toBeVisible();
    if (role === "member")
      await expect(
        page.getByText("Contact the instance owner", { exact: false }),
      ).toBeVisible();
    else
      await expect(
        page.getByRole("link", { name: "Review this change" }),
      ).toBeVisible();
  });
}

test("shows the same recovery help across workspace lists and search", async ({
  page,
}) => {
  await page.request.post("/__ui/scenario", {
    form: { scenario: "busy" },
    maxRedirects: 0,
  });
  for (const path of [
    "/files",
    "/favorites",
    "/recent?show=added",
    "/trash",
    "/search?q=coast",
    "/search?q=Photos",
  ]) {
    await page.goto(path);
    const help = page
      .getByRole("button", { name: "Needs a storage check" })
      .first();
    await expect(help).toBeVisible();
    await help.click();
    await expect(page.getByRole("dialog")).toContainText("sample-move");
    await page.keyboard.press("Escape");
    const listTab = page.getByRole("tab", { name: "List view" });
    if (await listTab.count()) {
      await listTab.click();
      await expect(
        page.getByRole("button", { name: "Needs a storage check" }).first(),
      ).toBeVisible();
    }
  }
  await page.goto("/admin/storage?mutationId=missing");
  await expect(page).toHaveURL(
    /\/admin\/maintenance\/changes\?mutationId=missing$/,
  );
  await expect(
    page.getByText("This change is no longer unfinished", { exact: false }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Show all unfinished changes" }).click();
  await expect(
    page.getByText("Photos is in both places", { exact: false }),
  ).toBeVisible();
});

test("marks lost files and brings one back with an upload", async ({
  page,
}) => {
  await page.request.post("/__ui/scenario", {
    form: { scenario: "lost" },
    maxRedirects: 0,
  });
  const mark = { name: "Content missing" };
  for (const path of ["/home", "/favorites", "/recent?show=added", "/trash"]) {
    await page.goto(path);
    await expect(page.getByRole("button", mark).first()).toBeVisible();
  }
  // Its pin leads to the folder it needs to be uploaded to.
  await page
    .getByRole("navigation", { name: "Pinned" })
    .getByRole("link", { name: "Coast.jpg" })
    .click();
  const photo = page.locator('[data-list-item="owner-coast"]');
  await expect(photo.getByRole("button", mark)).toBeVisible();
  await page.getByRole("tab", { name: "List view" }).click();
  const row = page.locator('[data-list-item="owner-notes"]');
  await row.getByRole("button", mark).click();
  await expect(page.getByRole("dialog")).toContainText("Upload the same file");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Opening it explains, and its menu leaves out what needs content.
  await photo.dblclick();
  await expect(page.getByText("Upload the file again")).toBeVisible();
  await photo.click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "Move to trash" }),
  ).toBeVisible();
  for (const name of ["Download", "Rename", "Move…"])
    await expect(page.getByRole("menuitem", { name })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.keyboard.press("F2");
  await expect(page.getByText("Upload the file again")).toHaveCount(2);
  await expect(photo.getByRole("textbox")).toHaveCount(0);

  await page
    .locator("input[type=file]")
    .first()
    .setInputFiles({
      name: "Trip notes.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("other text"),
    });
  const question = page.getByRole("dialog", { name: "already exists" });
  await expect(question).toContainText("The content of that file is missing");
  await question.getByRole("button", { name: "Replace" }).click();
  await expect(row.getByRole("button", mark)).toHaveCount(0);
  await expect(
    page.locator("[data-list-item]").filter({ hasText: "Trip notes" }),
  ).toHaveCount(1);
});

test.describe("on touch screens", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("keeps recovery help usable on a narrow touch screen", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.request.post("/__ui/scenario", {
      form: { scenario: "busy" },
      maxRedirects: 0,
    });
    await page.goto("/files");
    await page
      .getByRole("button", { name: "Needs a storage check" })
      .first()
      .click();
    await expect(page.getByRole("dialog")).toContainText(
      "An administrator needs to review it",
    );
    await page.getByRole("link", { name: "Review this change" }).click();
    await expect(
      page.getByRole("heading", { name: "Folder move" }),
    ).toBeVisible();
    expect(
      await page
        .locator("body")
        .evaluate((body) => body.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });
});
