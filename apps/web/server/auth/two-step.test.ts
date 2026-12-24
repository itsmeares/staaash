import { expect, it } from "vite-plus/test";

import { codeAt } from "@/server/auth/two-step";

it("shows the same codes as an authenticator app", () => {
  // The SHA-1 examples from RFC 6238, cut to the six digits apps show.
  const secret = Buffer.from("12345678901234567890").toString("base64url");
  const examples = [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ] as const;
  for (const [seconds, code] of examples) {
    expect(codeAt(secret, Math.floor(seconds / 30))).toBe(code);
  }
});
