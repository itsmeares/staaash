import { readFileSync } from "node:fs";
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
  await page.goto(`/?next=${encodeURIComponent(next)}`);
  await page
    .getByRole("button", { name: "Click anywhere or press any key" })
    .click();
  await expect(page.locator("[data-entry-form]")).toBeVisible();
  await page.getByLabel("Email", { exact: true }).fill(identifier);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).press("Enter");
  await page.waitForURL((url) => url.pathname === next, { timeout: 20_000 });
};

export const expectQueuedOrRunningState = async (target: Locator) => {
  await expect(target).toContainText(/queued|running|succeeded|failed/i);
};
