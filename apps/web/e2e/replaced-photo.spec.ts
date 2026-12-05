import { expect, test, type Locator, type Page } from "@playwright/test";

import { getMemberCredentials, signIn } from "./helpers";

// A solid-color JPEG, dropped the way a browser sends a file drop.
const dropPhoto = async (
  page: Page,
  target: Locator,
  name: string,
  [width, height, color]: [number, number, string],
) => {
  const dataTransfer = await page.evaluateHandle(
    async ([fileName, w, h, fill]) => {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const context = canvas.getContext("2d")!;
      context.fillStyle = fill;
      context.fillRect(0, 0, w, h);
      const blob = await new Promise<Blob>((resolve) =>
        canvas.toBlob((b) => resolve(b!), "image/jpeg", 0.9),
      );
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob], fileName, { type: "image/jpeg" }));
      return transfer;
    },
    [name, width, height, color] as const,
  );
  for (const type of ["dragenter", "dragover", "drop"]) {
    await target.dispatchEvent(type, { dataTransfer });
  }
};

const colorOf = (image: Locator) =>
  image
    .evaluate((img: HTMLImageElement) => {
      if (!img.complete || img.naturalWidth === 0) return null;
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const context = canvas.getContext("2d")!;
      context.drawImage(img, 0, 0);
      const [r, , b] = context.getImageData(
        img.naturalWidth >> 1,
        img.naturalHeight >> 1,
        1,
        1,
      ).data;
      return r! > b! ? "red" : "blue";
    })
    .catch(() => null);

test("the viewer and thumbnail follow a replace and a version restore without a reload", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const name = `Card-${Date.now()}.jpg`;
  const heading = page.getByRole("heading", {
    name: "Files",
    exact: true,
    level: 1,
  });
  const row = page.locator("[data-list-item]").filter({ hasText: name });
  const thumbnail = row.locator("img");
  const viewerImage = page.getByRole("dialog").getByRole("img", { name });
  const expectShown = async (color: string, width: number) => {
    await expect
      .poll(() => colorOf(thumbnail), { timeout: 60_000 })
      .toBe(color);
    await row.dblclick();
    await expect
      .poll(() =>
        viewerImage.evaluate((img: HTMLImageElement) => img.naturalWidth),
      )
      .toBe(width);
    await page.getByRole("button", { name: "Close", exact: true }).click();
  };

  await signIn(page, getMemberCredentials());
  await dropPhoto(page, heading, name, [1600, 1200, "#f00"]);
  await expectShown("red", 1600);

  await dropPhoto(page, heading, name, [800, 600, "#00f"]);
  await page
    .getByRole("dialog", { name: `${name} already exists in Files` })
    .getByRole("button", { name: "Replace" })
    .click();
  await expectShown("blue", 800);

  await page.getByRole("button", { name: `Actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Details", exact: true }).click();
  await page
    .getByRole("complementary", { name: "Details" })
    .getByRole("button", { name: "Restore" })
    .click();
  await expect(page.getByText("Version restored")).toBeVisible();
  await expectShown("red", 1600);
});
