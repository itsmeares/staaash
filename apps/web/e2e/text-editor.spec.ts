import { expect, test } from "@playwright/test";

import {
  downloadBytes,
  expectNoSeriousA11yViolations,
  getMemberCredentials,
  signIn,
} from "./helpers";

test("text edits save, come back after a reload, and ask before they are thrown away", async ({
  page,
}) => {
  const fileName = `Notes ${Date.now()}.txt`;
  await signIn(page, getMemberCredentials());
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "New text file" }).click();
  const field = page.getByLabel("New text file name");
  await field.fill(fileName);
  await field.press("Enter");

  const viewer = page.locator("[data-text-viewer]");
  const editor = viewer.locator(".cm-content");
  await editor.click();
  await page.keyboard.type("Saved line");
  await expect(viewer.getByText("Unsaved changes")).toBeVisible();
  await expectNoSeriousA11yViolations(page, "[data-text-viewer]");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(viewer.getByText("Saved", { exact: true })).toBeVisible();

  await page.keyboard.type(" and a draft");
  await expect(viewer.getByText("Unsaved changes")).toBeVisible();
  // The draft is written after a pause in typing; the browser asks before reloading.
  page.once("dialog", (dialog) => void dialog.accept());
  await expect.poll(() => page.evaluate(countDrafts)).toBeGreaterThan(0);
  await page.reload();

  await expect(page.getByText("Saved line")).toBeVisible();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.getByText("You have unsaved changes")).toBeVisible();
  await expectNoSeriousA11yViolations(page, "[data-text-viewer]");
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(editor).toHaveText("Saved line and a draft");

  await viewer.getByRole("button", { name: "Done" }).click();
  const discard = page.getByRole("dialog", {
    name: "Discard unsaved changes?",
  });
  await expect(discard).toBeVisible();
  await expectNoSeriousA11yViolations(page, '[data-slot="dialog-popup"]');
  await discard.getByRole("button", { name: "Discard" }).click();
  await expect(page.getByText("Saved line and a draft")).toHaveCount(0);
  await expect(page.getByText("Saved line")).toBeVisible();

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(editor).toHaveText("Saved line");
  await expect(page.getByText("You have unsaved changes")).toHaveCount(0);
  await viewer.getByRole("button", { name: "Done" }).click();

  await page.goto("/files");
  expect((await downloadBytes(page, fileName)).toString()).toBe("Saved line");
});

/** Drafts kept in this browser. Never creates the database the editor owns. */
async function countDrafts() {
  const name = "staaash-text-drafts";
  if (!(await indexedDB.databases()).some((db) => db.name === name)) return 0;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const count = await new Promise<number>((resolve, reject) => {
    const request = db.transaction("edits").objectStore("edits").count();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return count;
}
