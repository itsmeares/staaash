import { expect, test, type Page } from "@playwright/test";

const platforms = [
  {
    name: "Windows",
    platform: "Win32",
    modifier: "Ctrl",
    shift: "Shift",
    cut: "Ctrl+X",
    copy: "Ctrl+C",
    newFolder: "Ctrl+Shift+N",
    openKey: "Enter",
    seeAll: "Shift+Enter",
  },
  {
    name: "Linux",
    platform: "Linux x86_64",
    modifier: "Ctrl",
    shift: "Shift",
    cut: "Ctrl+X",
    copy: "Ctrl+C",
    newFolder: "Ctrl+Shift+N",
    openKey: "Enter",
    seeAll: "Shift+Enter",
  },
  {
    name: "macOS",
    platform: "MacIntel",
    modifier: "⌘",
    shift: "⇧",
    cut: "⌘X",
    copy: "⌘C",
    newFolder: "⌘⇧N",
    openKey: "↵",
    seeAll: "⇧↵",
  },
];

async function usePlatform(page: Page, platform: string) {
  await page.addInitScript((value) => {
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      get: () => value,
    });
    Object.defineProperty(navigator, "userAgentData", {
      configurable: true,
      get: () => ({ platform: value }),
    });
  }, platform);
}

for (const expected of platforms)
  test(`shows ${expected.name} shortcut labels`, async ({ page }) => {
    await usePlatform(page, expected.platform);
    await page.goto("/files");

    await page
      .getByRole("button", { name: "Actions for Coast.jpg", exact: true })
      .click();
    const cut = page.getByRole("menuitem", { name: "Cut", exact: true });
    const copy = page.getByRole("menuitem", { name: "Copy", exact: true });
    await expect(cut).toContainText(expected.cut);
    await expect(copy).toContainText(expected.copy);
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "New", exact: true }).click();
    await expect(
      page.getByRole("menuitem", { name: "New folder", exact: true }),
    ).toContainText(expected.newFolder);
    await page.keyboard.press("Escape");

    await page.keyboard.press("Shift+Slash");
    const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(expected.modifier, { exact: true }).first(),
    ).toBeVisible();
    await expect(
      dialog.getByText(expected.shift, { exact: true }).first(),
    ).toBeVisible();

    const otherModifier = expected.modifier === "Ctrl" ? "⌘" : "Ctrl";
    await expect(dialog.getByText(otherModifier, { exact: true })).toHaveCount(
      0,
    );

    await page.keyboard.press("Escape");
    const search = page.getByRole("combobox", {
      name: "Search files and folders",
    });
    await search.fill("Coast");
    const footer = page.getByRole("search");
    await expect(
      footer.getByText(expected.openKey, { exact: true }).first(),
    ).toBeVisible();
    await expect(footer.getByRole("button", { name: /See all/ })).toContainText(
      expected.seeAll,
    );
  });
