import { expect, type Browser, type Page } from "@playwright/test";

/** Starts this browser over with one of the sample drives from `/__ui`. */
export const useScenario = async (page: Page, scenario: string) => {
  const response = await page.request.post("/__ui/scenario", {
    form: { scenario },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(303);
};

export const actionsButton = (page: Page, name: string) =>
  page.getByRole("button", { name: `Actions for ${name}`, exact: true });

/** Opens the item's menu and picks one of its entries. */
export const pickAction = async (page: Page, name: string, action: string) => {
  await actionsButton(page, name).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
};

/** A page in a browser with a passkey device that always says yes. */
export const openPasskeyPage = async (browser: Browser, baseURL: string) => {
  // Browsers allow passkeys at a name, never at an address.
  const context = await browser.newContext({
    baseURL: baseURL.replace("127.0.0.1", "localhost"),
  });
  const page = await context.newPage();
  const devtools = await context.newCDPSession(page);
  await devtools.send("WebAuthn.enable");
  await devtools.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { context, page };
};
