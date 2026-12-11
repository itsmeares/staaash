import { expect, test, type Page } from "@playwright/test";

// A broken Home response makes the page throw while drawing.
const breakHome = (page: Page) =>
  page.route("**/api/views/home", (route) => route.fulfill({ json: {} }));

const useSample = async (page: Page, scenario: string) => {
  await page.goto("/__ui");
  const response = await page.request.post("/__ui/scenario", {
    form: { scenario },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(303);
};

test("links to guides, questions, bug reports and the repository", async ({
  page,
}) => {
  await page.goto("/home");
  await page.getByRole("button", { name: "Profile menu" }).click();
  await page.getByRole("menuitem", { name: "Help and feedback" }).hover();

  const link = (name: string) => page.getByRole("menuitem", { name });
  await expect(link("Guides")).toHaveAttribute(
    "href",
    "https://staaash.org/docs/",
  );
  await expect(link("Ask a question")).toHaveAttribute(
    "href",
    "https://github.com/itsmeares/staaash/discussions",
  );
  await expect(link("Star on GitHub")).toHaveAttribute(
    "href",
    "https://github.com/itsmeares/staaash",
  );
  const report = new URL(
    (await link("Report a bug").getAttribute("href")) ?? "",
  );
  expect(report.pathname).toBe("/itsmeares/staaash/issues/new");
  expect(report.searchParams.get("template")).toBe("bug_report.yml");
  expect(report.searchParams.get("environment")).toMatch(
    /^Staaash version: v\d+\.\d+\.\d+/,
  );
});

test("lets the owner report a page that stopped working", async ({ page }) => {
  await breakHome(page);
  await page.goto("/home");

  await expect(
    page.getByRole("heading", { name: "This page stopped working" }),
  ).toBeVisible();
  // The drive around the page keeps working.
  await expect(page.getByRole("link", { name: "Files" }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy details" })).toHaveCount(
    0,
  );
  const report = new URL(
    (await page
      .getByRole("link", { name: "Report this problem" })
      .getAttribute("href")) ?? "",
  );
  expect(report.searchParams.get("logs")).toMatch(/^Page: \/home\nError: /);
});

test("sends a member to the owner instead of GitHub", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await useSample(page, "member");
  await breakHome(page);
  await page.goto("/home");

  await expect(
    page.getByText("send them to the person who runs this drive"),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Report this problem" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Copy details" }).click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(
    /^Staaash v.+\nPage: \/home\nError: /,
  );
});
