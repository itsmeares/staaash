import { expect, test } from "@playwright/test";

import { getMemberCredentials, signIn, uploadFiles } from "./helpers";

test("uploads a file larger than one request in parts", async ({ page }) => {
  await signIn(page, getMemberCredentials());

  const content = Buffer.alloc(11 * 1024 * 1024, 0x5a);
  const [file] = await uploadFiles(page, [
    {
      name: `direct-upload-${Date.now()}.bin`,
      content,
      type: "application/octet-stream",
    },
  ]);
  const downloaded = await page.request.get(
    `/api/files/files/${file!.id}/download`,
  );
  expect(downloaded.status()).toBe(200);
  expect(await downloaded.body()).toEqual(content);
});
