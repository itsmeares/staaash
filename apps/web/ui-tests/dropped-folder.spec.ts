import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const dropTrip = async (page: Page, folder: string, names: string[]) => {
  const trip = path.join(folder, "Trip");
  for (const name of names) {
    const file = path.join(trip, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `Contents of ${name}`);
  }
  await page.locator("input[webkitdirectory]").setInputFiles(trip);
};

test("a dropped folder asks once about all its taken names", async ({
  page,
}, testInfo) => {
  const folder = testInfo.outputPath("drop");
  const question = page.getByRole("dialog");
  const uploaded = (count: number) =>
    expect(
      page
        .getByRole("region", { name: "Transfers" })
        .getByText(`${count} ${count === 1 ? "file" : "files"} uploaded`),
    ).toBeVisible();
  const close = () =>
    page.getByRole("button", { name: "Close", exact: true }).click();

  await page.goto("/files/f/owner-empty");
  await expect(page.getByText("This folder is empty")).toBeVisible();
  await dropTrip(page, folder, ["one.txt", "night/two.txt"]);
  await uploaded(2);
  await expect(question).toHaveCount(0);
  await close();

  await dropTrip(page, folder, ["three.txt"]);
  await expect(
    question.getByText("2 files already exist in Trip"),
  ).toBeVisible();
  await expect(question).toContainText("Skip uploads only the other file.");
  await question.getByRole("button", { name: "Skip" }).click();
  await uploaded(1);
  await close();

  await page.getByText("Trip", { exact: true }).last().dblclick();
  const items = page.getByRole("button", { name: /^Actions for .*\.txt$/ });
  await expect(items).toHaveCount(2);

  await page.goBack();
  await dropTrip(page, folder, []);
  await expect(
    question.getByText("3 files already exist in Trip"),
  ).toBeVisible();
  await question.getByRole("button", { name: "Replace" }).click();
  await uploaded(3);
  await close();
  await page.getByText("Trip", { exact: true }).last().dblclick();
  await expect(items).toHaveCount(2);

  await page.goBack();
  await dropTrip(page, folder, []);
  await question.getByRole("button", { name: "Keep both" }).click();
  await uploaded(3);
  await page.getByText("Trip", { exact: true }).last().dblclick();
  await expect(items).toHaveCount(4);
});
