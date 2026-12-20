import { inflateRawSync } from "node:zlib";

import { expect, test } from "@playwright/test";

import { downloadBytes, getMemberCredentials, signIn } from "./helpers";

test("a new document opens in the editor and keeps the version before the edit", async ({
  page,
}) => {
  // The editor's files are large; a cold runner takes a while to load them.
  test.setTimeout(180_000);
  const name = `Report ${Date.now()}.docx`;
  await page.addInitScript(() =>
    addEventListener("message", (event) => {
      if (
        typeof event.data === "string" &&
        event.data.includes('"onDocumentReady"')
      )
        Object.assign(window, { documentReady: true });
    }),
  );
  await signIn(page, getMemberCredentials());
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "New document" }).click();
  const field = page.getByLabel("New document name");
  await field.fill(name);
  await field.press("Enter");

  const editor = page.getByRole("dialog", { name });
  await expect
    .poll(() => page.evaluate(() => "documentReady" in window), {
      timeout: 120_000,
    })
    .toBe(true);
  const fileId = new URL(page.url()).pathname.split("/").pop()!;
  const box = (await editor.locator("iframe").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 3);
  await page.keyboard.type("Typed in the browser", { delay: 30 });
  await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
    timeout: 60_000,
  });

  await editor.getByRole("button", { name: "Back" }).click();
  await expect(editor).toBeHidden();

  const history = await page.request.get(`/api/files/files/${fileId}/versions`);
  const { versions } = (await history.json()) as {
    versions: { keptUntilDeleted: boolean }[];
  };
  expect(versions.map((version) => version.keptUntilDeleted)).toEqual([true]);
  const saved = await downloadBytes(page, name);
  expect(unzipText(saved, "word/document.xml")).toContain(
    "Typed in the browser",
  );
});

/** One file out of a zip, read through the zip's own directory. */
function unzipText(zip: Buffer, name: string) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let entry = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
    const nameLength = zip.readUInt16LE(entry + 28);
    if (zip.toString("utf8", entry + 46, entry + 46 + nameLength) === name) {
      const local = zip.readUInt32LE(entry + 42);
      const start =
        local +
        30 +
        zip.readUInt16LE(local + 26) +
        zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + zip.readUInt32LE(entry + 20));
      return (
        zip.readUInt16LE(entry + 10) === 8 ? inflateRawSync(data) : data
      ).toString("utf8");
    }
    entry +=
      46 +
      nameLength +
      zip.readUInt16LE(entry + 30) +
      zip.readUInt16LE(entry + 32);
  }
  return "";
}
