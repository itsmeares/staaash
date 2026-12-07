import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@/server/settings", () => ({
  getAuthSecretSync: () => "test-secret",
}));

const { openTicketFileId, sealOpenTicket } =
  await import("@/server/desktop-open");

describe("open tickets", () => {
  const now = 1_000_000;
  const seal = () => sealOpenTicket({ userId: "u1", fileId: "f1" }, now).ticket;

  it("names the file once, for the same account, while fresh", () => {
    const ticket = seal();
    expect(openTicketFileId(ticket, "u1", now + 1000)).toBe("f1");
    expect(openTicketFileId(ticket, "u1", now + 1000)).toBeNull();
    expect(openTicketFileId(seal(), "u1", now + 1000)).toBe("f1");
  });

  it("refuses another account, an old ticket and a changed one", () => {
    const ticket = seal();
    expect(openTicketFileId(ticket, "u2", now)).toBeNull();
    expect(openTicketFileId(ticket, "u1", now + 2 * 60 * 1000)).toBeNull();
    const [payload, signature] = ticket.split(".");
    const forged = Buffer.from(
      JSON.stringify({ userId: "u1", fileId: "f2", expiresAt: now + 9e9 }),
    ).toString("base64url");
    expect(openTicketFileId(`${forged}.${signature}`, "u1", now)).toBeNull();
    expect(openTicketFileId(`${payload}.`, "u1", now)).toBeNull();
    expect(openTicketFileId("", "u1", now)).toBeNull();
    // None of those used it up.
    expect(openTicketFileId(ticket, "u1", now)).toBe("f1");
  });
});
