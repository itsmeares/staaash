import { expect, test, type Page } from "@playwright/test";

const EXPENSES = "files/owner-expenses";
const DOCUMENTS = "folders/owner-documents";

const trash = async (page: Page, ...items: string[]) => {
  await page.goto("/files");
  for (const item of items)
    expect(
      (await page.request.post(`/api/files/${item}/trash`, { data: {} })).ok(),
    ).toBe(true);
  await page.goto("/trash");
};
const restore = async (page: Page, ...names: string[]) => {
  const item = (name: string) =>
    page.locator("[data-list-item]").filter({ hasText: name });
  for (const [index, name] of names.entries())
    await item(name).click({ modifiers: index ? ["ControlOrMeta"] : [] });
  await item(names[0]!).click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Restore/ }).click();
};
const toast = (page: Page, text: string) =>
  expect(page.getByText(text, { exact: true })).toBeVisible();

test("a restored file says where it went when its folder is gone", async ({
  page,
}) => {
  await trash(page, EXPENSES, DOCUMENTS);
  await restore(page, "Trip expenses");
  await toast(page, "Restored 1 item to Files");
});

test("with several files, it says how many went elsewhere", async ({
  page,
}) => {
  await trash(page, EXPENSES, DOCUMENTS);
  await restore(page, "Trip expenses", "Old notes");
  await toast(page, "Restored 2 items");
  await toast(page, "1 of them went to Files, because its folder is gone.");
});

test("a file back in its own folder names no place", async ({ page }) => {
  await trash(page, EXPENSES);
  await restore(page, "Trip expenses");
  await toast(page, "Restored 1 item");
});
