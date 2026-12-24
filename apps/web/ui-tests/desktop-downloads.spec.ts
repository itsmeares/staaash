import { expect, test, type Page } from "@playwright/test";
import type {
  BrowserDownload,
  DesktopDownloads,
} from "@staaash/config/desktop-downloads";

const active: BrowserDownload = {
  id: "active",
  name: "Autumn trip.zip",
  mimeType: "application/zip",
  receivedBytes: 96 * 1024 ** 2,
  totalBytes: 240 * 1024 ** 2,
  state: "downloading",
  canResume: false,
};

const transfers = (page: Page) =>
  page.getByRole("region", { name: "Transfers" });

test("starts a ready archive once when the current folder changes", async ({
  page,
}) => {
  let downloads = 0;
  page.on("download", () => {
    downloads += 1;
  });
  await page.route("**/api/files/archives", (route) =>
    route.fulfill({
      json: { archiveId: "ready-archive", status: "ready" },
    }),
  );
  await page.route("**/api/files/archives/ready-archive/download", (route) =>
    route.fulfill({
      contentType: "application/zip",
      headers: {
        "content-disposition": 'attachment; filename="Documents.zip"',
      },
      body: Buffer.from("Sample archive bytes"),
    }),
  );
  await page.goto("/files");
  await page
    .getByRole("button", { name: "Actions for Documents", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Download as zip", exact: true })
    .click();
  await expect.poll(() => downloads).toBe(1);
  await page
    .getByRole("row")
    .filter({
      has: page.getByRole("button", {
        name: "Actions for Documents",
        exact: true,
      }),
    })
    .dblclick();
  await expect(page).toHaveURL(/\/files\/f\/owner-documents$/);
  await expect(transfers(page)).toHaveCount(0, { timeout: 10000 });
  expect(downloads).toBe(1);
});

test("two zips that are ready together both download", async ({ page }) => {
  const saved: string[] = [];
  page.on("download", (file) => void saved.push(file.suggestedFilename()));
  let archives = 0;
  await page.route("**/api/files/archives", (route) =>
    route.fulfill({
      json: { archiveId: `zip-${(archives += 1)}`, status: "ready" },
    }),
  );
  await page.route("**/api/files/archives/*/download", async (route) => {
    const name = route.request().url().split("/").at(-2);
    // The second one starts while the browser still waits for the first.
    if (route.request().isNavigationRequest())
      await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fulfill({
      contentType: "application/zip",
      headers: { "content-disposition": `attachment; filename="${name}.zip"` },
      body: Buffer.from("Sample archive bytes"),
    });
  });
  await page.goto("/files");
  for (const folder of ["Documents", "Photos"]) {
    await page
      .getByRole("button", { name: `Actions for ${folder}`, exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "Download as zip", exact: true })
      .click();
  }
  await expect
    .poll(() => [...saved].sort())
    .toEqual(["zip-1.zip", "zip-2.zip"]);
});

test("a ready zip asked for twice downloads once, next to a failed upload", async ({
  page,
}) => {
  let downloads = 0;
  page.on("download", () => void (downloads += 1));
  await page.route("**/api/files/files", (route) =>
    route.fulfill({ status: 400, json: { error: "Not now." } }),
  );
  let asked = 0;
  let release = () => {};
  const both = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/files/archives", async (route) => {
    await route.fulfill({ json: { archiveId: "ready", status: "ready" } });
    if (++asked === 2) release();
  });
  await page.route("**/api/files/archives/ready/download", async (route) => {
    await both;
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.fulfill({
      contentType: "application/zip",
      headers: { "content-disposition": 'attachment; filename="ready.zip"' },
      body: Buffer.from("Sample archive bytes"),
    });
  });
  await page.goto("/files");
  const spoken = (text: string) =>
    expect(page.locator("p[aria-live]", { hasText: text })).toHaveCount(1);
  await page
    .locator("input[type=file]:not([webkitdirectory])")
    .first()
    .setInputFiles({
      name: "Failed.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("x"),
    });
  await spoken("1 file didn't upload");
  for (let clicks = 0; clicks < 2; clicks++) {
    await page
      .getByRole("button", { name: "Actions for Documents", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "Download as zip", exact: true })
      .click();
  }
  await expect.poll(() => downloads).toBe(1);
  await spoken("Download started");
  // A second download would start right behind the first.
  await page.waitForTimeout(500);
  expect(downloads).toBe(1);
});

test("the same zip asked for twice downloads once and is announced", async ({
  page,
}) => {
  let downloads = 0;
  page.on("download", () => void (downloads += 1));
  let ready = false;
  await page.route("**/api/files/archives", (route) =>
    route.fulfill({
      json: { archiveId: "slow", status: ready ? "ready" : "processing" },
    }),
  );
  await page.route("**/api/files/archives/slow", (route) =>
    route.fulfill({
      json: { status: ready ? "ready" : "processing", fileCount: 3 },
    }),
  );
  await page.route("**/api/files/archives/slow/download", (route) =>
    route.fulfill({
      contentType: "application/zip",
      headers: { "content-disposition": 'attachment; filename="slow.zip"' },
      body: Buffer.from("Sample archive bytes"),
    }),
  );
  await page.goto("/files");
  const zip = async () => {
    await page
      .getByRole("button", { name: "Actions for Documents", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "Download as zip", exact: true })
      .click();
  };
  const spoken = (text: string) =>
    expect(page.locator("p[aria-live]", { hasText: text })).toHaveCount(1);
  await zip();
  await spoken("Packing 3 files");
  ready = true;
  await zip();
  await spoken("Download started");
  await expect(transfers(page)).toHaveCount(0, { timeout: 10000 });
  expect(downloads).toBe(1);
});

for (const route of ["/files", "/s/owner-photo"])
  for (const width of [400, 1280])
    test(`shows desktop downloads in ${route} at ${width}px`, async ({
      page,
    }) => {
      await page.addInitScript(() => {
        let rows: BrowserDownload[] = [];
        const listeners = new Set<(next: BrowserDownload[]) => void>();
        const publish = () => listeners.forEach((listener) => listener(rows));
        const api: DesktopDownloads = {
          getState: async () => rows,
          onState: (listener) => {
            listeners.add(listener);
            document.documentElement.dataset.downloadsReady = "true";
            return () => listeners.delete(listener);
          },
          cancel: async (id) => {
            rows = rows.map((row) =>
              row.id === id ? { ...row, state: "cancelled" } : row,
            );
            publish();
            return { error: null };
          },
          resume: async () => ({ error: null }),
          reveal: async (id) => {
            document.documentElement.dataset.revealed = id;
            return { error: null };
          },
          clearFinished: async () => {
            rows = rows.filter((row) =>
              ["downloading", "interrupted", "selecting"].includes(row.state),
            );
            publish();
            return { error: null };
          },
        };
        window.staaashDownloads = api;
        window.addEventListener("test:downloads", (event) => {
          rows = (event as CustomEvent<BrowserDownload[]>).detail;
          publish();
        });
      });
      await page.setViewportSize({ width, height: 900 });
      await page.goto(route);
      await page.waitForFunction(
        () => document.documentElement.dataset.downloadsReady === "true",
      );
      await expect(transfers(page)).toHaveCount(0);
      await page.evaluate(
        (download) =>
          window.dispatchEvent(
            new CustomEvent("test:downloads", { detail: [download] }),
          ),
        active,
      );
      await expect(
        transfers(page).getByText("96.0 MB of 240 MB", { exact: true }),
      ).toBeVisible();
      await expect(page).toHaveTitle("40% · Autumn trip.zip");
      await expect(
        page.getByRole("button", { name: "Close transfers" }),
      ).toHaveCount(0);
      await page.getByRole("button", { name: "Show files" }).click();
      await expect(
        page.getByRole("progressbar", { name: "Autumn trip.zip download" }),
      ).toHaveAttribute("aria-valuenow", "40");
      const completed = {
        ...active,
        id: "completed",
        name: "House plans.pdf",
        state: "completed" as const,
        receivedBytes: 0,
      };
      await page.evaluate(
        (downloads) =>
          window.dispatchEvent(
            new CustomEvent("test:downloads", { detail: downloads }),
          ),
        [active, completed],
      );
      await page
        .getByRole("button", { name: "Open folder", exact: true })
        .click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-revealed",
        "completed",
      );
      await page
        .getByRole("button", { name: "Cancel Autumn trip.zip" })
        .click();
      await expect(
        transfers(page).getByText("Cancelled", { exact: true }).first(),
      ).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await page.getByRole("button", { name: "Close transfers" }).click();
      await expect(transfers(page)).toHaveCount(0);
    });

test("does not add desktop controls to the ordinary web drive", async ({
  page,
}) => {
  await page.goto("/files");
  await expect(transfers(page)).toHaveCount(0);
  const hold = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { release, promise };
  };
  let upload = hold();
  await page.route("**/api/files/files", async (route) => {
    if (route.request().method() === "POST") await upload.promise;
    await route.continue();
  });
  const choose = async (name: string) => {
    await page.getByRole("button", { name: "New", exact: true }).click();
    const picker = page.waitForEvent("filechooser");
    await page
      .getByRole("menuitem", { name: "Upload files", exact: true })
      .click();
    await (
      await picker
    ).setFiles({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from("Sample upload"),
    });
  };
  await choose("First upload.txt");
  await transfers(page).getByRole("button", { name: "Show files" }).click();
  await expect(
    page.getByRole("button", { name: "Cancel all", exact: true }),
  ).toBeVisible();
  upload.release();
  await expect(
    page.getByRole("button", { name: "Actions for First upload.txt" }),
  ).toBeVisible();
  await expect(transfers(page).getByText("1 file uploaded")).toBeVisible();
  await expect(page.getByRole("button", { name: "Open folder" })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "Close transfers" }).click();
  await expect(transfers(page)).toHaveCount(0);
  upload = hold();
  await choose("Second upload.txt");
  // The next upload starts folded, and leaves by itself once it is done.
  await expect(
    transfers(page).getByRole("button", { name: "Show files" }),
  ).toBeVisible();
  upload.release();
  await expect(transfers(page).getByText("1 file uploaded")).toBeVisible();
  await expect(transfers(page)).toHaveCount(0, { timeout: 12000 });
});
