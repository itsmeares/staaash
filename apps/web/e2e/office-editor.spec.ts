import { inflateRawSync } from "node:zlib";

import { expect, test, type Page } from "@playwright/test";

import { downloadBytes, getMemberCredentials, signIn } from "./helpers";

test("a new document opens in the editor and keeps the version before the edit", async ({
  page,
}) => {
  // The editor's files are large; a cold runner takes a while to load them.
  test.setTimeout(180_000);
  const name = `Report ${Date.now()}.docx`;
  await watchForEditor(page);
  await signIn(page, getMemberCredentials());
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "New document" }).click();
  const field = page.getByLabel("New document name");
  await field.fill(name);
  await field.press("Enter");

  const editor = page.getByRole("dialog", { name });
  await editorReady(page);
  const fileId = new URL(page.url()).pathname.split("/").pop()!;
  const box = (await editor.locator("iframe").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 3);
  // The € makes the editor load another font while the rest is typed.
  const typed = "Paid 5€ in the browser";
  await page.keyboard.type(typed, { delay: 30 });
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
  expect(unzipText(saved, "word/document.xml")).toContain(typed);
});

test("a PDF form keeps everything typed while it saves", async ({ page }) => {
  test.setTimeout(180_000);
  const name = `Form ${Date.now()}.pdf`;
  // An iPhone answers fetches of the address its PDF viewer loaded from its
  // own copy, which has no ETag.
  await page.route(/\/content\?v=\d+$/, (route) =>
    route.request().resourceType() === "fetch"
      ? route.fulfill({ contentType: "application/pdf", body: formPdf() })
      : route.fallback(),
  );
  await watchForEditor(page);
  await signIn(page, getMemberCredentials());
  await page.goto("/files");
  await page.locator('input[type="file"]').first().setInputFiles({
    name,
    mimeType: "application/pdf",
    buffer: formPdf(),
  });
  await page.getByRole("row").filter({ hasText: name }).dblclick();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = page.getByRole("dialog", { name });
  await editorReady(page);
  const box = (await editor.locator("iframe").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  // Longer than the 3 seconds after which the editor saves by itself.
  const typed = "Ada Lovelace, 12 St James Square, London, England";
  await page.keyboard.type(typed, { delay: 120 });
  await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  // Back right after a letter still saves that letter.
  await page.keyboard.type("!");
  await editor.getByRole("button", { name: "Back" }).click();
  await expect(editor.locator("iframe")).toHaveCount(0, { timeout: 60_000 });

  await page.goto("/files");
  const saved = await downloadBytes(page, name);
  // The value is UTF-16, with the zero byte of each letter written as "\000".
  expect(saved.toString("latin1").replaceAll("\\000", "")).toContain(
    `/V (\u00fe\u00ff${typed}!)`,
  );
});

/** Marks the page once the editor has the document open. */
const watchForEditor = (page: Page) =>
  page.addInitScript(() =>
    addEventListener("message", (event) => {
      if (
        typeof event.data === "string" &&
        event.data.includes('"onDocumentReady"')
      )
        Object.assign(window, { documentReady: true });
    }),
  );

const editorReady = (page: Page) =>
  expect
    .poll(() => page.evaluate(() => "documentReady" in window), {
      timeout: 120_000,
    })
    .toBe(true);

/** One page that is all one text field, so a click anywhere lands in it. */
function formPdf() {
  const objects = [
    "<</Type/Catalog/Pages 2 0 R/AcroForm<</Fields[4 0 R]/DA(/F 14 Tf 0 g)/DR<</Font<</F 5 0 R>>>>>>>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Annots[4 0 R]>>",
    "<</Type/Annot/Subtype/Widget/FT/Tx/T(name)/Rect[0 0 612 792]/DA(/F 14 Tf 0 g)/F 4/P 3 0 R>>",
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
  ];
  let pdf = "%PDF-1.7\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  return Buffer.from(
    `${pdf}xref\n0 6\n0000000000 65535 f \n${offsets.join("")}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${pdf.length}\n%%EOF`,
  );
}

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
