import { expect, type Page, test } from "@playwright/test";
import { openDemo, settle } from "./demo";

type Clip = { x: number; y: number; width: number; height: number };

const switchSample = (page: Page, scenario: string) =>
  page.request.post("/__ui/scenario", {
    form: { scenario },
    maxRedirects: 0,
  });

const section = (page: Page, name: string) =>
  page.locator("main").getByText(name, { exact: true }).first().click();

/** Two saves, so the file has older versions to show. */
async function saveTwice(page: Page, fileId: string) {
  const content = `/api/files/files/${fileId}/content`;
  const text = await (await page.request.get(content)).text();
  for (const next of [`${text}- [ ] Label the cables\n`, text]) {
    const { etag } = (await page.request.get(content)).headers();
    const saved = await page.request.post(
      `${content}?ifRevision=${JSON.parse(etag)}`,
      {
        data: Buffer.from(next),
        headers: {
          "content-type": "application/octet-stream",
          origin: new URL(page.url()).origin,
        },
      },
    );
    expect(saved.ok()).toBe(true);
  }
}

// The pictures in the guides on staaash.org, smaller than the brand kit's
// screens so the text in them stays readable in a column.
for (const theme of ["dark", "light"] as const) {
  test.describe(`guides ${theme}`, () => {
    test.use({
      colorScheme: theme,
      viewport: { width: 1120, height: 720 },
      deviceScaleFactor: 2,
    });

    const out = (name: string) =>
      `../site/src/content/docs/docs/images/${name}-${theme}.png`;
    const open = async (page: Page, url: string) => {
      await page.goto(url);
      await expect(page.locator("main").first()).toBeVisible();
      await settle(page);
    };
    const shoot = async (page: Page, name: string, clip?: Clip) => {
      await settle(page);
      await page.mouse.move(5, 715);
      await page.screenshot({ path: out(name), clip });
    };
    /** The open window with some of the page around it. */
    const shootWindow = async (page: Page, name: string) => {
      const window = page.getByRole("dialog").last();
      await expect(window).toBeVisible();
      await settle(page);
      const box = (await window.boundingBox())!;
      const width = 760;
      const y = Math.max(0, box.y - 40);
      await page.screenshot({
        path: out(name),
        clip: {
          x: box.x + box.width / 2 - width / 2,
          y,
          width,
          height: Math.min(720 - y, box.height + 80),
        },
      });
    };

    test("files", async ({ page }) => {
      await openDemo(page, true);
      await open(page, "/files");
      await shoot(page, "drive-files");
      await page
        .locator("main")
        .getByText("Home renovation", { exact: true })
        .first()
        .click({ button: "right" });
      await page.getByRole("menuitem", { name: "Manage links" }).click();
      await shootWindow(page, "share-window");

      await open(page, "/search?q=paint");
      await shoot(page, "search", { x: 0, y: 0, width: 1120, height: 380 });

      await open(page, "/files/view/owner-welcome");
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await page.getByText("Split", { exact: true }).click();
      await shoot(page, "text-editor");

      await saveTwice(page, "owner-homelab-notes");
      // Tall enough for the whole details panel.
      await page.setViewportSize({ width: 1120, height: 960 });
      await open(page, "/files/f/owner-homelab");
      await page.getByText("Homelab notes.md").first().click();
      await page.keyboard.press("i");
      await shoot(page, "versions");
      await page.setViewportSize({ width: 1120, height: 720 });

      await open(page, "/locked");
      await shoot(page, "locked", { x: 0, y: 0, width: 1120, height: 560 });
    });

    test("settings and admin", async ({ page }) => {
      await openDemo(page, true);
      await open(page, "/settings");
      await section(page, "Appearance");
      await shoot(page, "account-settings");
      await section(page, "Signed in");
      await page.getByRole("button", { name: "New key" }).click();
      await page
        .getByLabel("Name", { exact: true })
        .fill("Claude on my laptop");
      await shootWindow(page, "new-key");

      await open(page, "/admin");
      await shoot(page, "admin-overview");
      await open(page, "/admin/jobs");
      await shoot(page, "admin-jobs");
      await open(page, "/admin/settings");
      await section(page, "Uploads");
      await shoot(page, "admin-settings");
      await open(page, "/admin/users");
      await shoot(page, "admin-users");
      await page.getByRole("button", { name: "Invite" }).click();
      await shootWindow(page, "invite");

      await switchSample(page, "review");
      await open(page, "/admin/maintenance/changes");
      await shoot(page, "storage-changes");

      await switchSample(page, "update");
      await open(page, "/admin");
      await shootWindow(page, "update");
    });
  });
}
