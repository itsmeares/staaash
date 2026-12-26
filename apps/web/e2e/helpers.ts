import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

type Account = { identifier: string; password: string };
type BootstrapState = {
  owners: Account[];
  members: Account[];
  onboarding: Account;
  shareUrl: string;
};

let bootstrapState: BootstrapState | undefined;

const readBootstrapState = () =>
  (bootstrapState ??= JSON.parse(
    readFileSync(process.env.STAAASH_E2E_STATE_FILE ?? "", "utf8"),
  ) as BootstrapState);

/** Tests running at the same time get different accounts, never the same one. */
const workerAccount = (accounts: Account[]) => {
  const { parallelIndex } = test.info();
  const account = accounts[parallelIndex];
  if (!account) {
    throw new Error(
      `No E2E account for worker ${parallelIndex}. Seed as many as STAAASH_E2E_WORKERS.`,
    );
  }
  return account;
};

/** Fails on serious or critical WCAG 2.2 AA problems inside `includeSelector`. */
export const expectNoSeriousA11yViolations = async (
  page: Page,
  includeSelector = "main",
) => {
  // A dialog still fading in has see-through colors that fail contrast. It
  // first sits one frame see-through with `data-starting-style` and no fade
  // running yet, so wait frame by frame until nothing is left to finish.
  // Spinners never finish, so only playing animations with an end count.
  await page.evaluate(async () => {
    for (;;) {
      await new Promise(requestAnimationFrame);
      const running = document
        .getAnimations()
        .filter(
          (animation) =>
            animation.playState === "running" &&
            animation.effect?.getComputedTiming().endTime !== Infinity,
        );
      if (
        running.length === 0 &&
        !document.querySelector("[data-starting-style], [data-ending-style]")
      ) {
        return;
      }
      // A cancelled animation rejects; it no longer affects colors either way.
      await Promise.all(
        running.map((animation) => animation.finished.catch(() => undefined)),
      );
    }
  });
  const results = await new AxeBuilder({ page })
    .include(includeSelector)
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const violations = results.violations.filter(
    (violation) =>
      violation.impact === "serious" || violation.impact === "critical",
  );

  expect(
    violations,
    violations
      .map(
        (violation) =>
          `${violation.id}: ${violation.description}\n${violation.nodes
            .map((node) => `  ${node.target.join(", ")}`)
            .join("\n")}`,
      )
      .join("\n\n"),
  ).toEqual([]);
};

export const getOwnerCredentials = () =>
  workerAccount(readBootstrapState().owners);

export const getMemberCredentials = () =>
  workerAccount(readBootstrapState().members);

export const getOnboardingCredentials = () => readBootstrapState().onboarding;

export const getShareUrl = () => readBootstrapState().shareUrl;

export const signIn = async (
  page: Page,
  {
    identifier,
    password,
    next = "/files",
  }: {
    identifier: string;
    password: string;
    next?: string;
  },
) => {
  const targetUrl = `/?next=${encodeURIComponent(next)}`;
  let retries = 3;
  while (retries > 0) {
    try {
      await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
      break;
    } catch (error) {
      retries--;
      if (retries === 0) throw error;
      await page.waitForTimeout(1000);
    }
  }
  await page
    .getByRole("button", { name: "Click anywhere or press any key" })
    .click();
  await expect(page.locator("[data-entry-form]")).toBeVisible();
  await page.getByLabel("Email", { exact: true }).fill(identifier);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).press("Enter");
  await page.waitForURL((url) => url.pathname === next, { timeout: 20_000 });
};

export const makeFolder = async (page: Page, name: string) => {
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "New folder" }).click();
  const field = page.getByLabel("New folder name");
  await field.fill(name);
  await field.press("Enter");
  await expect(page.getByRole("row").filter({ hasText: name })).toBeVisible();
};

const apiHeaders = (page: Page) => ({
  Origin: new URL(page.url()).origin,
  Accept: "application/json",
});

/** Sends what the page would send, without clicking. */
export const callApi = async (page: Page, path: string, data: object = {}) => {
  const response = await page.request.post(path, {
    headers: apiHeaders(page),
    data,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
};

/** Returns the new folder's id. */
export const createFolder = async (
  page: Page,
  name: string,
  parentId?: string,
): Promise<string> =>
  (await callApi(page, "/api/files/folders", { name, parentId })).folder.id;

export const uploadFiles = async (
  page: Page,
  files: { name: string; content: string | Buffer; type?: string }[],
  folderId?: string,
): Promise<{ id: string; name: string }[]> => {
  const form = new FormData();
  for (const { name, content, type = "text/plain" } of files)
    form.append(
      "files",
      new File([new Uint8Array(Buffer.from(content))], name, { type }),
    );
  form.append(
    "manifest",
    JSON.stringify(
      files.map(({ name }) => ({ clientKey: name, originalName: name })),
    ),
  );
  if (folderId) form.append("folderId", folderId);
  const response = await page.request.post("/api/files/files", {
    headers: apiHeaders(page),
    multipart: form,
    timeout: 120_000,
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()).uploadedFiles;
};

/** Picks a file in the open folder and waits for its row. */
export const addTextFile = async (
  page: Page,
  name: string,
  body: string | Buffer,
) => {
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from(body),
    });
  const row = page.getByRole("row").filter({ hasText: name });
  await expect(row).toBeVisible();
  return row;
};

export const openFolder = async (page: Page, name: string) => {
  await page.getByRole("row").filter({ hasText: name }).dblclick();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
};

/** Opens Share from the item's menu and makes a link; returns the dialog and its address. */
export const createShareLink = async (
  page: Page,
  name: string,
  access: "View" | "View and upload" | "Upload only" = "View",
) => {
  await page.getByRole("row").filter({ hasText: name }).click({
    button: "right",
  });
  await page.getByRole("menuitem", { name: "Share", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `Share "${name}"` });
  await dialog.getByText(access, { exact: true }).click();
  const link = dialog.getByRole("textbox", { name: "Link" });
  await expect(link).toHaveValue(/\/s\//);
  return { dialog, url: await link.inputValue() };
};

export const turnOffLink = async (page: Page, dialog: Locator) => {
  await dialog.getByRole("button", { name: "Turn off", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Turn off this link?" })
    .getByRole("button", { name: "Turn off", exact: true })
    .click();
  await expect(dialog.getByText("This link is turned off.")).toBeVisible();
};

export const downloadBytes = async (page: Page, name: string) => {
  const pending = page.waitForEvent("download");
  await page.getByRole("row").filter({ hasText: name }).click({
    button: "right",
  });
  await page.getByRole("menuitem", { name: "Download", exact: true }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe(name);
  const chunks: Buffer[] = [];
  for await (const chunk of (await download.createReadStream())!)
    chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};
