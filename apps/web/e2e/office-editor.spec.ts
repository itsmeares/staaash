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
  const editor = await openForm(page, name, formPdf());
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

test("a PDF form keeps its own font for what is typed", async ({ page }) => {
  test.setTimeout(180_000);
  const name = `Own font ${Date.now()}.pdf`;
  await watchForEditor(page);
  await signIn(page, getMemberCredentials());
  const editor = await openForm(page, name, formPdf(await editorFont(page)));
  await page.keyboard.type("Ada Lovelace", { delay: 30 });
  await editor.getByRole("button", { name: "Back" }).click();
  await expect(editor.locator("iframe")).toHaveCount(0, { timeout: 60_000 });

  await page.goto("/files");
  const saved = await downloadBytes(page, name);
  // The editor writes numbers with six decimals. With another font here, PDF
  // readers show an empty field.
  expect(saved.toString("latin1")).toContain(
    "/DA (0.000000 g /F 14.000000 Tf)",
  );
});

test("a save the converter can't finish says so and can be tried again", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const name = `Broken save ${Date.now()}.pdf`;
  // A PDF opens without the converter, so only the save meets this.
  const converter = /\/x2t\.wasm\.br$/;
  await page.route(converter, (route) => route.abort());
  await watchForEditor(page);
  await signIn(page, getMemberCredentials());
  const editor = await openForm(page, name, formPdf());

  // The editor's own download goes through the same converter.
  const frame = page
    .frames()
    .find((frame) => frame.url().includes("/pdfeditor/"))!;
  await frame.getByText("File", { exact: true }).first().click();
  await frame
    .getByText(/^Download As/i)
    .first()
    .click();
  // Word comes first, and asks a question before it downloads. PDF doesn't.
  await frame.locator(".btn-doc-format:visible").nth(1).click();
  await expect(
    page.getByText("The editor couldn't export the file."),
  ).toBeVisible();

  const box = (await editor.locator("iframe").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.type("Ada");
  const tryAgain = editor.getByRole("button", { name: "Try again" });
  await expect(tryAgain).toBeVisible({ timeout: 60_000 });

  await page.unroute(converter);
  await tryAgain.click();
  await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
    timeout: 60_000,
  });
});

/** Uploads a form, opens it in the editor and clicks into its field. */
async function openForm(page: Page, name: string, buffer: Buffer) {
  await page.goto("/files");
  await page.locator('input[type="file"]').first().setInputFiles({
    name,
    mimeType: "application/pdf",
    buffer,
  });
  await page.getByRole("row").filter({ hasText: name }).dblclick();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = page.getByRole("dialog", { name });
  await editorReady(page);
  const box = (await editor.locator("iframe").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  return editor;
}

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

/** Caladea from the editor's own fonts, whose first 32 bytes are scrambled. */
async function editorFont(page: Page) {
  const response = await page.request.get("/office-editor/current/fonts/108");
  expect(response.ok()).toBe(true);
  const font = await response.body();
  const key = Buffer.from("a066d620149647fa9569b850b0414948", "hex");
  for (let i = 0; i < 32; i++) font[i] ^= key[i % 16];
  return font;
}

/**
 * One page that is all one text field, so a click anywhere lands in it. The
 * field uses Helvetica, or the given TrueType font from inside the PDF.
 */
function formPdf(font?: Buffer) {
  const objects = [
    "<</Type/Catalog/Pages 2 0 R/AcroForm<</Fields[4 0 R]/DA(/F 14 Tf 0 g)/DR<</Font<</F 5 0 R>>>>>>>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Annots[4 0 R]>>",
    "<</Type/Annot/Subtype/Widget/FT/Tx/T(name)/Rect[0 0 612 792]/DA(/F 14 Tf 0 g)/F 4/P 3 0 R>>",
    ...(font
      ? [
          `<</Type/Font/Subtype/TrueType/BaseFont/Caladea/FirstChar 32/LastChar 126/Widths[${"500 ".repeat(95)}]/Encoding/WinAnsiEncoding/FontDescriptor 6 0 R>>`,
          "<</Type/FontDescriptor/FontName/Caladea/Flags 32/FontBBox[0 -250 1000 950]/ItalicAngle 0/Ascent 950/Descent -250/CapHeight 650/StemV 80/FontFile2 7 0 R>>",
          `<</Length ${font.length}/Length1 ${font.length}>>stream\n${font.toString("latin1")}\nendstream`,
        ]
      : ["<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"]),
  ];
  const size = objects.length + 1;
  let pdf = "%PDF-1.7\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  return Buffer.from(
    `${pdf}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer<</Size ${size}/Root 1 0 R>>\nstartxref\n${pdf.length}\n%%EOF`,
    "latin1",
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
