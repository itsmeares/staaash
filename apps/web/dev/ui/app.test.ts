import { createHash } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { WebSocket } from "ws";
import type { InferResponseType } from "hono/client";
import type { api } from "../../lib/api";
import { createNodePreviewApp } from "./node";
import { demoAccount, demoShareToken } from "../../lib/demo";
import { demoPeople } from "./demo";

vi.mock("pg", () => {
  throw new Error("The UI preview must not import a database driver.");
});
vi.mock("@staaash/db/client", () => {
  throw new Error("The UI preview must not import the database client.");
});

type Files = InferResponseType<typeof api.api.views.files.$get, 200>;
afterEach(() => {
  vi.restoreAllMocks();
});
function browser(preview = createNodePreviewApp()) {
  let cookie = "";
  const request = async (path: string, options: RequestInit = {}) => {
    const headers = new Headers(options.headers);
    if (cookie) headers.set("cookie", cookie);
    const response = await preview.app.request(
      new Request(`http://preview.test${path}`, { ...options, headers }),
    );
    const setCookie = response.headers
      .getSetCookie()
      .find((value) => value.startsWith("staaash_ui_session="));
    if (setCookie) cookie = setCookie.split(";")[0]!;
    return response;
  };
  const post = (path: string, body: unknown = {}) =>
    request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const read = async <T>(path: string, options?: RequestInit) => {
    const response = await request(path, options);
    expect(response.status, `${path}: ${await response.clone().text()}`).toBe(
      200,
    );
    return (await response.json()) as T;
  };
  const scenario = async (value: string) => {
    expect(
      (
        await request("/__ui/scenario", {
          method: "POST",
          body: new URLSearchParams({ scenario: value }),
        })
      ).status,
    ).toBe(303);
  };
  return { request, post, read, scenario };
}

describe("preview follow-up regressions", () => {
  it.each([
    { targetType: "file", targetId: "owner-audio", revoked: false },
    { targetType: "folder", targetId: "owner-photos", revoked: true },
  ] as const)(
    "renews expired $targetType sample links with revoked=$revoked",
    async ({ targetType, targetId, revoked }) => {
      const now = Date.parse("2026-11-01T12:00:00.000Z");
      vi.spyOn(Date, "now").mockReturnValue(now);
      const client = browser();
      const created = await client.post("/api/shares", {
        targetType,
        [targetType === "file" ? "fileId" : "folderId"]: targetId,
        expiresAt: new Date(now).toISOString(),
        password: "secret-pass",
        downloadDisabled: true,
      });
      type ShareResult = InferResponseType<typeof api.api.shares.$post, 200>;
      const { share } = (await created.json()) as ShareResult;
      expect(share.status).toBe("expired");
      if (revoked) await client.post(`/api/shares/${share.id}/revoke`);

      const result = await client.post("/api/shares", {
        mode: "reissue",
        shareId: share.id,
      });
      expect(result.status).toBe(200);
      const { share: renewed } = (await result.json()) as ShareResult;
      expect(renewed).toMatchObject({
        id: share.id,
        status: "active",
        hasPassword: true,
        downloadDisabled: true,
        revokedAt: null,
        expiresAt: new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString(),
      });
      expect(renewed.shareUrl).not.toBe(share.shareUrl);
      const newPath = new URL(renewed.shareUrl!).pathname;
      expect(
        await client.read(`${new URL(share.shareUrl!).pathname}/view`),
      ).toMatchObject({
        kind: "error",
      });
      expect(await client.read(`${newPath}/view`)).toMatchObject({
        resolution: { kind: "locked" },
      });
      expect(
        (await client.post(`${newPath}/unlock`, { password: "secret-pass" }))
          .status,
      ).toBe(200);
      expect(await client.read(`${newPath}/view`)).toMatchObject({
        resolution: { kind: targetType },
      });
      expect(
        (
          await client.request(
            `${newPath}/${targetType === "file" ? "download" : "archive"}`,
          )
        ).status,
      ).toBe(403);
    },
  );

  it("keeps a future sample expiry when reissuing a turned-off link", async () => {
    const client = browser();
    const response = await client.post("/api/shares", {
      mode: "reissue",
      shareId: "owner-share-revoked",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      share: {
        status: "active",
        revokedAt: null,
        expiresAt: "2036-10-29T12:00:00.000Z",
      },
    });
  });

  it("opens newly created shares as a visitor in the creating session only", async () => {
    const preview = createNodePreviewApp();
    const creator = browser(preview);
    const visitor = browser(preview);
    const response = await creator.post("/api/shares", {
      fileId: "owner-coast",
    });
    expect(response.status).toBe(201);
    const { share } = await response.json();
    const path = `${new URL(share.shareUrl).pathname}/view`;
    await creator.post("/api/auth/sign-out");
    expect(await creator.read(path)).toMatchObject({
      kind: "share",
      resolution: { kind: "file" },
    });
    expect(await visitor.read(path)).toMatchObject({
      kind: "error",
      error: { code: "SHARE_INVALID" },
    });
    expect(await visitor.read("/s/owner-photo/view")).toMatchObject({
      kind: "share",
    });
  });

  for (const [scenario, archiveFolderId] of [
    ["owner", "owner-archive"],
    ["member", "member-archive"],
    ["admin", "admin-archive"],
    ["empty", null],
    ["signed-out", null],
    ["setup", null],
  ] as const)
    it(`provides the current account's archive shortcut in ${scenario}`, async () => {
      const client = browser();
      await client.scenario(scenario);
      expect(await client.read("/__ui/state")).toMatchObject({
        archiveFolderId,
      });
      if (archiveFolderId)
        await client.read(`/api/views/files/${archiveFolderId}`);
    });

  for (const scenario of ["password", "invited"])
    it(`keeps the required password change after saving preferences in ${scenario}`, async () => {
      const client = browser();
      await client.scenario(scenario);
      expect(
        (await client.post("/api/user/preferences", { theme: "dark" })).status,
      ).toBe(200);
      expect(await client.read("/api/views/entry")).toMatchObject({
        firstRun: "password",
      });
      expect((await client.request("/api/views/files")).status).toBe(401);
      await client.post("/api/auth/password-change-required", {
        password: "new-preview-password",
        confirmPassword: "new-preview-password",
      });
      expect(await client.read("/api/views/entry")).toMatchObject({
        firstRun: null,
      });
    });

  it("limits operational admin routes to the owner while keeping admin views readable", async () => {
    const client = browser();
    await client.scenario("admin");
    await client.read("/api/views/admin/users");
    expect(
      (await client.request("/api/admin/jobs?kind=staging.cleanup")).status,
    ).toBe(403);
    expect(
      (await client.post("/api/admin/jobs/run", { kind: "staging.cleanup" }))
        .status,
    ).toBe(403);
    await client.scenario("owner");
    expect(
      (await client.post("/api/admin/jobs/run", { kind: "staging.cleanup" }))
        .status,
    ).toBe(200);
  });

  it("rejects a duplicate email before changing a user's profile", async () => {
    const client = browser();
    const update = (values: unknown) =>
      client.request("/api/admin/users/member", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(values),
      });
    expect(
      (
        await update({
          email: " OWNER@staaash.test ",
          displayName: "Must not change",
        })
      ).status,
    ).toBe(409);
    expect(await client.read("/api/views/admin/users/member")).toMatchObject({
      user: { email: "member@staaash.test", displayName: "Mia Chen" },
    });
    expect((await update({ email: "member@staaash.test" })).status).toBe(200);
    expect((await update({ email: " NEW-MEMBER@staaash.test " })).status).toBe(
      200,
    );
    await client.post("/api/auth/sign-out");
    expect(
      (
        await client.post("/api/auth/sign-in", {
          email: "new-member@staaash.test",
          password: "preview-password",
        })
      ).status,
    ).toBe(200);
    expect(
      (await client.read<Files>("/api/views/files")).listing.ownerUserId,
    ).toBe("member");
  });

  it("clears a required password step when a reset makes it optional", async () => {
    const client = browser();
    const reset = "/api/admin/users/member/password-reset";
    expect((await client.post(reset)).status).toBe(200);
    expect(
      (
        await client.post(reset, {
          requirePasswordChange: false,
        })
      ).status,
    ).toBe(200);
    await client.post("/api/auth/sign-out");
    await client.post("/api/auth/sign-in", {
      email: "member@staaash.test",
      password: "preview-password",
    });
    expect(await client.read("/api/views/entry")).toMatchObject({
      firstRun: null,
    });
  });

  it("preserves an invited user's welcome step across optional and required resets", async () => {
    const client = browser();
    const created = await client.post("/api/admin/users", {
      email: "waiting@staaash.test",
      generateTemporaryPassword: true,
      requirePasswordChange: true,
    });
    const { user } = (await created.json()) as { user: { id: string } };
    const reset = `/api/admin/users/${user.id}/password-reset`;
    await client.post(reset, {
      generateTemporaryPassword: true,
      requirePasswordChange: false,
    });
    await client.post("/api/auth/sign-out");
    await client.post("/api/auth/sign-in", {
      email: "waiting@staaash.test",
      password: "preview-password",
    });
    expect(await client.read("/api/views/entry")).toMatchObject({
      firstRun: "member",
    });
    await client.post("/api/auth/sign-out");
    await client.post("/api/auth/sign-in", {
      email: "owner@staaash.test",
      password: "preview-password",
    });
    await client.post(reset, {
      generateTemporaryPassword: true,
      requirePasswordChange: true,
    });
    await client.post("/api/auth/sign-out");
    await client.post("/api/auth/sign-in", {
      email: "waiting@staaash.test",
      password: "preview-password",
    });
    expect(await client.read("/api/views/entry")).toMatchObject({
      firstRun: "member-password",
    });
    await client.post("/api/auth/password-change-required", {
      password: "new-preview-password",
      confirmPassword: "new-preview-password",
    });
    expect(await client.read("/api/views/entry")).toMatchObject({
      firstRun: "member",
    });
  });

  it("updates the active user's first-run step immediately after a password reset", async () => {
    const client = browser();
    await client.post("/api/admin/users/owner/password-reset", {
      generateTemporaryPassword: true,
      requirePasswordChange: true,
    });
    expect(await client.read("/api/views/entry")).toMatchObject({
      firstRun: "password",
    });
    expect(
      (await client.post("/api/admin/jobs/run", { kind: "staging.cleanup" }))
        .status,
    ).toBe(401);
    await client.post("/api/auth/password-change-required", {
      password: "new-owner-password",
      confirmPassword: "new-owner-password",
    });
    expect(await client.read("/api/views/entry")).toMatchObject({
      firstRun: null,
    });
    expect(
      (await client.post("/api/admin/jobs/run", { kind: "staging.cleanup" }))
        .status,
    ).toBe(200);
  });

  it("leaves a file mid-mutation out of the viewer and its count", async () => {
    const client = browser();
    await client.scenario("busy");
    const view = await client.read<{
      files: { id: string }[];
      total: number;
    }>("/api/views/viewer/owner-notes");
    expect(view.files.map((f) => f.id)).not.toContain("owner-coast");
    expect(view.total).toBe(view.files.length);
    expect((await client.request("/api/views/viewer/owner-coast")).status).toBe(
      404,
    );
  });

  it("saves edited text only over the revision it was read at", async () => {
    const client = browser();
    const content = "/api/files/files/owner-notes/content";
    const save = (revision: number, text: string) =>
      client.request(`${content}?ifRevision=${revision}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new TextEncoder().encode(text),
      });
    const versions = async () =>
      (
        await client.read<{ versions: unknown[] }>(
          "/api/files/files/owner-notes/versions",
        )
      ).versions.length;
    const kept = await versions();
    const before = await client.request(content);
    const revision = Number(JSON.parse(before.headers.get("etag")!));

    expect((await save(revision, "edited\n")).status).toBe(200);
    const after = await client.request(content);
    expect(await after.text()).toBe("edited\n");
    expect(after.headers.get("etag")).toBe(`"${revision + 1}"`);
    expect(await versions()).toBe(kept + 1);

    const stale = await save(revision, "older edit\n");
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "REVISION_MISMATCH" });
    expect(await (await client.request(content)).text()).toBe("edited\n");

    expect((await save(revision + 1, "second edit\n")).status).toBe(200);
    const { versions: list } = await client.read<{
      versions: { id: string }[];
    }>("/api/files/files/owner-notes/versions");
    const restored = await client.request(
      `/api/files/files/owner-notes/versions/${list[0]!.id}/restore`,
      { method: "POST" },
    );
    expect(restored.status).toBe(200);
    expect(await (await client.request(content)).text()).toBe("edited\n");
  });

  it("opens a new empty text file as text", async () => {
    const client = browser();
    const form = new FormData();
    form.append(
      "manifest",
      JSON.stringify([
        {
          clientKey: "a",
          originalName: "Untitled.txt",
          conflictStrategy: "fail",
        },
      ]),
    );
    form.append("files", new File([""], "Untitled.txt"));
    const made = await client.request("/api/files/files", {
      method: "POST",
      body: form,
    });
    expect(made.status).toBe(201);
    const { uploadedFiles } = (await made.json()) as {
      uploadedFiles: { id: string; mimeType: string }[];
    };
    expect(uploadedFiles[0]!.mimeType).toBe("text/plain");
    expect(
      (await client.request(`/api/views/viewer/${uploadedFiles[0]!.id}`))
        .status,
    ).toBe(200);
  });

  it("keeps recovery unhealthy after an ineligible retry", async () => {
    const client = browser();
    await client.scenario("busy");
    const expected = {
      ok: false,
      checks: { storageMutations: { status: "error" } },
      operational: { status: "error" },
    };
    expect(await client.read("/api/views/admin/overview")).toMatchObject({
      summary: { health: expected },
    });
    await client.post("/api/admin/storage/mutations/sample-move/retry");
    expect(await client.read("/api/views/admin/overview")).toMatchObject({
      summary: { health: expected },
    });
  });

  for (const action of ["constructor", "__proto__", "hasOwnProperty"])
    it(`rejects inherited file action ${action} without changing the file`, async () => {
      const client = browser();
      const before = (
        await client.read<Files>("/api/views/files")
      ).listing.files.find((file) => file.id === "owner-coast")!;
      expect(
        (await client.post(`/api/files/files/owner-coast/${action}`)).status,
      ).toBe(404);
      const after = (
        await client.read<Files>("/api/views/files")
      ).listing.files.find((file) => file.id === before.id)!;
      expect(after).toEqual(before);
    });

  it("removes a share password with the real clear request", async () => {
    const client = browser();
    expect(await client.read("/s/owner-locked/view")).toMatchObject({
      resolution: { kind: "locked" },
    });
    const cleared = await client.post(
      "/api/shares/owner-share-locked/password",
      { clear: true },
    );
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({
      share: { hasPassword: false },
    });
    await client.post("/api/auth/sign-out");
    expect(await client.read("/s/owner-locked/view")).toMatchObject({
      resolution: { kind: "file" },
    });
    expect((await client.request("/s/owner-locked/content")).status).toBe(200);
  });
});

describe("preview review regressions", () => {
  it("runs an advertised job kind after its previous job was dismissed", async () => {
    const client = browser();
    expect((await client.post("/api/admin/jobs/job-0/dismiss")).status).toBe(
      200,
    );
    const run = await client.post("/api/admin/jobs/run", {
      kind: "staging.cleanup",
    });
    expect(run.status).toBe(200);
    const { jobId } = (await run.json()) as { jobId: string };
    const jobs = await client.read<{
      items: Array<{ id: string; status: string }>;
    }>("/api/admin/jobs?kind=staging.cleanup");
    expect(jobs.items).toContainEqual(
      expect.objectContaining({ id: jobId, status: "succeeded" }),
    );
    expect(
      (await client.post("/api/admin/jobs/run", { kind: "not-a-job" })).status,
    ).toBe(400);
  });

  it("validates manual temporary passwords and handles empty generated-password fields", async () => {
    const client = browser();
    const manual = {
      email: "manual@staaash.test",
      generateTemporaryPassword: false,
      temporaryPassword: "manual-preview-password",
      confirmTemporaryPassword: "different-preview-password",
    };
    expect((await client.post("/api/admin/users", manual)).status).toBe(400);
    expect(
      (
        await client.post("/api/admin/users", {
          ...manual,
          temporaryPassword: "",
          confirmTemporaryPassword: "",
        })
      ).status,
    ).toBe(400);
    const created = await client.post("/api/admin/users", {
      ...manual,
      confirmTemporaryPassword: manual.temporaryPassword,
    });
    expect(created.status).toBe(201);
    const { user } = (await created.json()) as { user: { id: string } };
    expect(
      (
        await client.post(`/api/admin/users/${user.id}/password-reset`, {
          generateTemporaryPassword: false,
          temporaryPassword: "",
          confirmTemporaryPassword: "",
        })
      ).status,
    ).toBe(400);
    const reset = await client.post(
      `/api/admin/users/${user.id}/password-reset`,
      {
        generateTemporaryPassword: true,
        temporaryPassword: "",
        confirmTemporaryPassword: "",
      },
    );
    expect(reset.status).toBe(200);
    expect(await reset.json()).toMatchObject({
      temporaryPassword: "preview-password",
    });
    const generated = await client.post("/api/admin/users", {
      email: "generated@staaash.test",
      generateTemporaryPassword: true,
      temporaryPassword: "",
      confirmTemporaryPassword: "",
    });
    expect(generated.status).toBe(201);
    expect(await generated.json()).toMatchObject({
      temporaryPassword: "preview-password",
    });
    await client.post("/api/auth/sign-out");
    expect(
      (
        await client.post("/api/auth/sign-in", {
          email: manual.email,
          password: "preview-password",
        })
      ).status,
    ).toBe(200);
  });

  it("requires a session for first-run writes and validates owner onboarding settings", async () => {
    const client = browser();
    const settings = {
      mediaPreviewEnabled: false,
      mediaPreviewGenerateOnUpload: false,
      mediaPreviewGenerateOnFirstView: true,
      mediaPreviewGenerateOnShare: false,
      updateCheckEnabled: false,
      timeZone: "Europe/London",
    };
    await client.scenario("signed-out");
    expect(
      (
        await client.post("/api/auth/password-change-required", {
          password: "new-preview-password",
          confirmPassword: "new-preview-password",
        })
      ).status,
    ).toBe(401);
    expect(
      (await client.post("/api/auth/onboarding/settings", settings)).status,
    ).toBe(401);
    await client.scenario("member");
    expect(
      (await client.post("/api/auth/onboarding/settings", settings)).status,
    ).toBe(403);
    await client.scenario("setup");
    expect(
      (
        await client.post("/api/auth/setup", {
          email: "owner@staaash.test",
          password: "preview-password",
          instanceName: "Sample drive",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await client.post("/api/auth/onboarding/settings", {
          ...settings,
          updateCheckEnabled: "wrong",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await client.post("/api/auth/onboarding/settings", {
          ...settings,
          id: "wrong",
        })
      ).status,
    ).toBe(200);
    await client.post("/api/user/preferences", { theme: "light" });
    expect(await client.read("/api/views/admin/settings")).toMatchObject({
      settings: { id: "singleton", ...settings },
    });
  });

  it("requires a new share unlock after its password changes", async () => {
    const client = browser();
    await client.post("/s/owner-locked/unlock", {
      password: "preview-password",
    });
    expect(await client.read("/s/owner-locked/view")).toMatchObject({
      resolution: { kind: "file" },
    });
    expect(
      (
        await client.post("/api/shares/owner-share-locked/password", {
          password: "x",
        })
      ).status,
    ).toBe(400);
    expect(await client.read("/s/owner-locked/view")).toMatchObject({
      resolution: { kind: "file" },
    });
    expect(
      (
        await client.post("/api/shares/owner-share-locked/password", {
          password: "new-link-password",
        })
      ).status,
    ).toBe(200);
    expect(await client.read("/s/owner-locked/view")).toMatchObject({
      resolution: { kind: "locked" },
    });
    expect((await client.request("/s/owner-locked/content")).status).toBe(403);
    await client.post("/s/owner-locked/unlock", {
      password: "new-link-password",
    });
    expect((await client.request("/s/owner-locked/content")).status).toBe(200);
  });

  it("applies the real content policy to uploaded public shares", async () => {
    const client = browser();
    const form = new FormData();
    form.set("folderId", "owner-root");
    form.append(
      "files",
      new File(["<script>document.title='unsafe'</script>"], "sample.html", {
        type: "text/html",
      }),
    );
    const upload = await client.request("/api/files/files", {
      method: "POST",
      body: form,
    });
    expect(upload.status).toBe(201);
    const { uploadedFiles } = (await upload.json()) as {
      uploadedFiles: Array<{ id: string }>;
    };
    const privateContent = await client.request(
      `/api/files/files/${uploadedFiles[0]!.id}/content`,
    );
    expect(privateContent.headers.get("content-security-policy")).toContain(
      "sandbox",
    );
    expect(privateContent.headers.get("x-content-type-options")).toBe(
      "nosniff",
    );
    const share = await client.post("/api/shares", {
      targetType: "file",
      fileId: uploadedFiles[0]!.id,
    });
    const {
      share: { shareUrl },
    } = (await share.json()) as { share: { shareUrl: string } };
    const html = await client.request(new URL(shareUrl).pathname + "/content");
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toBe("application/octet-stream");
    expect(html.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(html.headers.get("content-security-policy")).toContain("sandbox");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    const photo = await client.request("/s/owner-photo/content");
    expect(photo.headers.get("content-type")).toBe("image/jpeg");
    expect(photo.headers.get("content-disposition")).toMatch(/^inline;/);
    const download = await client.request("/s/owner-photo/download");
    expect(download.headers.get("content-disposition")).toMatch(/^attachment;/);
  });

  for (const [scenario, firstRun] of [
    ["invited", "member-password"],
    ["onboarding", "member"],
    ["password", "password"],
  ] as const)
    it(`keeps the ${scenario} first-run step after signing in again`, async () => {
      const client = browser();
      await client.scenario(scenario);
      await client.post("/api/auth/sign-out");
      expect(
        (
          await client.post("/api/auth/sign-in", {
            email: "member@staaash.test",
            password: "preview-password",
          })
        ).status,
      ).toBe(200);
      expect(await client.read("/api/views/entry")).toMatchObject({ firstRun });
    });

  it("keeps received upload bytes after a completion conflict and allows a retry", async () => {
    const client = browser();
    const start = await client.post("/api/uploads/sessions", {
      originalName: "Chunked.txt",
      mimeType: "text/plain",
      totalSizeBytes: 5,
      folderId: "owner-root",
    });
    const { id } = (await start.json()) as { id: string };
    expect(
      (
        await client.request(`/api/uploads/sessions/${id}`, {
          method: "PATCH",
          headers: { "content-range": "bytes 0-4/5" },
          body: "hello",
        })
      ).status,
    ).toBe(200);
    await client.post("/api/files/files/owner-notes/rename", {
      name: "Chunked.txt",
    });
    expect(
      (await client.post(`/api/uploads/sessions/${id}/complete`)).status,
    ).toBe(409);
    expect(await client.read(`/api/uploads/sessions/${id}`)).toMatchObject({
      receivedBytes: 5,
    });
    await client.post("/api/files/files/owner-notes/rename", {
      name: "Trip notes.md",
    });
    const complete = await client.post(`/api/uploads/sessions/${id}/complete`);
    expect(complete.status).toBe(201);
    const file = (await complete.json()) as { id: string };
    expect(
      await (
        await client.request(`/api/files/files/${file.id}/content`)
      ).text(),
    ).toBe("hello");
  });

  it("returns a bad-request reply for malformed JSON across route groups", async () => {
    const client = browser();
    for (const path of [
      "/api/auth/sign-in",
      "/api/admin/users",
      "/api/shares",
      "/api/uploads/sessions",
    ])
      expect(
        (
          await client.request(path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{",
          })
        ).status,
        path,
      ).toBe(400);
  });
});

describe("database-free sample drive", () => {
  it("accepts bodyless file actions and rejects malformed JSON", async () => {
    const client = browser();
    expect(
      (
        await client.request("/api/files/files/owner-coast/opened", {
          method: "POST",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await client.request("/api/files/files/owner-coast/trash", {
          method: "POST",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await client.request("/api/files/files/owner-coast/restore", {
          method: "POST",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await client.request("/api/files/files/owner-coast/rename", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{",
        })
      ).status,
    ).toBe(400);
    const response = await client.request("/api/views/files/missing-folder");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "FOLDER_NOT_FOUND" });
  });
  it("opens every page's data without loading the database", async () => {
    const client = browser();
    for (const path of [
      "entry",
      "shell",
      "home",
      "files",
      "files/owner-photos",
      "viewer/owner-coast",
      "settings",
      "admin/overview",
      "admin/maintenance",
      "admin/storage",
      "admin/users",
      "admin/users/member",
      "admin/jobs",
      "admin/settings",
    ])
      await client.read(`/api/views/${path}`);
    const files = await client.read<Files>("/api/views/files");
    expect(files.listing.total).toBeGreaterThan(10);
    expect(files.listing.total).toBeLessThan(25);
    expect(files.listing.files.map((f) => f.viewerKind)).toEqual(
      expect.arrayContaining(["image", "video", "audio", "pdf", "text", null]),
    );
    const storage = await client.read<
      InferResponseType<typeof api.api.views.admin.storage.$get, 200>
    >("/api/views/admin/storage");
    expect(storage.summary.retainedFileCount).toBeGreaterThan(
      files.listing.files.length,
    );
    expect(storage.summary.rows.map((u) => u.userId)).toEqual([
      "owner",
      "admin",
      "member",
    ]);
  });
  it("keeps rename, search, trash, restore, and storage totals consistent", async () => {
    const client = browser();
    const initial = await client.read<
      InferResponseType<typeof api.api.views.settings.$get, 200>
    >("/api/views/settings");
    expect(
      (
        await client.post("/api/files/files/owner-coast/rename", {
          name: "New coast.jpg",
        })
      ).status,
    ).toBe(200);
    const search = await client.read<{ items: Array<{ name: string }> }>(
      "/api/views/search?q=new%20coast",
    );
    expect(search.items.map((i) => i.name)).toEqual(["New coast.jpg"]);
    const words = await client.read<{
      items: Array<{ name: string; snippet?: string }>;
    }>("/api/views/search?q=lighth%20break");
    expect(words.items).toEqual([
      expect.objectContaining({
        name: "Trip notes.md",
        snippet: expect.stringContaining("before breakfast"),
      }),
    ]);
    // An empty query lists what was opened lately, as the server does.
    expect(
      (await client.read<{ total: number }>("/api/search?q=")).total,
    ).toBeGreaterThan(0);
    expect(
      (await client.post("/api/files/files/owner-coast/trash")).status,
    ).toBe(200);
    expect(
      (await client.read<Files>("/api/views/files")).listing.files.some(
        (f) => f.id === "owner-coast",
      ),
    ).toBe(false);
    const trash = await client.post("/api/views/trash", { query: {} });
    expect(await trash.json()).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: "owner-coast", name: "New coast.jpg" }),
      ]),
    });
    const after = await client.read<
      InferResponseType<typeof api.api.views.settings.$get, 200>
    >("/api/views/settings");
    expect(after.storage.usedBytes).toBe(initial.storage.usedBytes);
    expect(after.storage.byKind.trash).toBeGreaterThan(
      initial.storage.byKind.trash,
    );
    expect(
      (await client.post("/api/files/files/owner-coast/restore")).status,
    ).toBe(200);
    expect(
      (await client.read<Files>("/api/views/files")).listing.files.find(
        (f) => f.id === "owner-coast",
      )?.name,
    ).toBe("New coast.jpg");
  });
  it("keeps each person's keys apart", async () => {
    const client = browser();
    type Settings = InferResponseType<typeof api.api.views.settings.$get, 200>;
    const keyNames = async (path: string) =>
      (await client.read<Pick<Settings, "keys">>(path)).keys.map(
        (key) => key.name,
      );
    expect(await keyNames("/api/views/settings")).toEqual([
      "Claude Code",
      "Nightly backup",
    ]);
    expect(await keyNames("/api/views/admin/users/member")).toEqual([
      "Open WebUI",
    ]);

    await client.post("/api/user/sessions/revoke", { sessionId: "key-claude" });
    expect(await keyNames("/api/views/settings")).toEqual(["Nightly backup"]);
    await client.post("/api/admin/users/member/password-reset");
    expect(await keyNames("/api/views/admin/users/member")).toEqual([]);
    await client.post("/api/user/password", {
      currentPassword: "preview-password",
      password: "another-password",
      confirmPassword: "another-password",
    });
    expect(await keyNames("/api/views/settings")).toEqual([]);
  });
  it("isolates browser sessions and restores the seed on reset", async () => {
    const preview = createNodePreviewApp();
    const a = browser(preview),
      b = browser(preview);
    await a.post("/api/files/files/owner-coast/rename", {
      name: "Only browser A.jpg",
    });
    expect(
      (await b.read<Files>("/api/views/files")).listing.files.find(
        (f) => f.id === "owner-coast",
      )?.name,
    ).toBe("Coast.jpg");
    await a.scenario("owner");
    expect(
      (await a.read<Files>("/api/views/files")).listing.files.find(
        (f) => f.id === "owner-coast",
      )?.name,
    ).toBe("Coast.jpg");
  });
  it("tells only the drive that changed", async () => {
    const preview = createNodePreviewApp();
    const a = browser(preview),
      b = browser(preview);
    const cursor = async (client: typeof a) =>
      (await client.read<{ cursor: string }>("/api/sync/changes")).cursor;
    expect([await cursor(a), await cursor(b)]).toEqual(["0", "0"]);
    await a.post("/api/files/files/owner-coast/rename", { name: "New.jpg" });
    expect([await cursor(a), await cursor(b)]).toEqual(["1", "0"]);
  });
  it("keeps a drive in use while many others open", async () => {
    const preview = createNodePreviewApp();
    const client = browser(preview);
    await client.post("/api/files/files/owner-coast/rename", {
      name: "Still here.jpg",
    });
    for (let i = 0; i < 20; i++) {
      await browser(preview).read("/api/views/files");
      expect(
        (await client.read<Files>("/api/views/files")).listing.files.find(
          (f) => f.id === "owner-coast",
        )?.name,
      ).toBe("Still here.jpg");
    }
  });
  it("connects an open page to its new drive after the old one was dropped", async () => {
    const preview = createNodePreviewApp();
    await once(preview.server.listen(0, "127.0.0.1"), "listening");
    const { port } = preview.server.address() as AddressInfo;
    const first = await fetch(`http://127.0.0.1:${port}/api/views/files`);
    const headers = { cookie: first.headers.get("set-cookie")!.split(";")[0]! };
    const connect = () =>
      new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers });
    // The server also sends other messages, such as the update notice.
    const told = (socket: WebSocket, position: string) =>
      new Promise<void>((resolve) =>
        socket.on("message", (message) => {
          const { type, data } = JSON.parse(String(message));
          if (type === "changes" && data === position) resolve();
        }),
      );
    const page = connect();
    let again: WebSocket | undefined;
    try {
      await told(page, "0");
      for (let i = 0; i < 16; i++)
        await browser(preview).read("/api/views/files");
      await once(page, "close");

      again = connect();
      await told(again, "0");
      const change = told(again, "1");
      const renamed = await fetch(
        `http://127.0.0.1:${port}/api/files/files/owner-coast/rename`,
        {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
            origin: `http://127.0.0.1:${port}`,
          },
          body: JSON.stringify({ name: "New.jpg" }),
        },
      );
      expect(renamed.status).toBe(200);
      await change;
    } finally {
      page.terminate();
      again?.terminate();
      preview.server.close();
    }
  });
  it("creates and moves folders and rejects cycles and duplicate names", async () => {
    const client = browser();
    const created = await client.post("/api/files/folders", {
      parentId: "owner-root",
      name: "New folder",
    });
    expect(created.status).toBe(201);
    const { folder } = (await created.json()) as { folder: { id: string } };
    expect(
      (
        await client.post("/api/files/folders", {
          parentId: "owner-root",
          name: "New folder",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await client.post("/api/files/folders/owner-photos/move", {
          destinationFolderId: "owner-holiday",
        })
      ).status,
    ).toBe(409);
    const moved = await client.post("/api/files/move", {
      destinationFolderId: folder.id,
      items: [{ id: "owner-coast", kind: "file" }],
    });
    expect(await moved.json()).toMatchObject({
      status: "succeeded",
      response: { movedCount: 1, failedCount: 0 },
    });
    expect(
      (
        await client.read<Files>(`/api/views/files/${folder.id}`)
      ).listing.files.map((f) => f.id),
    ).toEqual(["owner-coast"]);
  });
  it("sorts, filters, and pages the same items the file list shows", async () => {
    const client = browser();
    const batch = async (offset: number) => {
      const response = await client.post(
        "/api/views/files/owner-archive/batch",
        {
          query: {
            offset,
            limit: 10,
            sort: "name",
            direction: "desc",
            filter: "image",
            find: "",
          },
        },
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        total: number;
        items: Array<{ id: string; data: { name: string } }>;
      };
    };
    const first = await batch(0),
      next = await batch(10);
    expect(first.total).toBeGreaterThan(20);
    expect(first.items).toHaveLength(10);
    expect(next.items.some((i) => first.items.some((f) => f.id === i.id))).toBe(
      false,
    );
    const names = first.items.map((item) => item.data.name);
    expect(names).toEqual(
      [...names].sort((a, b) =>
        b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }),
      ),
    );
    const selection = await client.post(
      "/api/views/files/owner-archive/selection",
      { query: { filter: "image" } },
    );
    expect(await selection.json()).toMatchObject({
      items: expect.any(Array),
      total: first.total,
    });
  });
  it("updates favorites and pins", async () => {
    const client = browser();
    expect(
      (
        await client.post("/api/files/files/owner-notes/favorite", {
          quickAccessPinned: true,
        })
      ).status,
    ).toBe(200);
    const favorites = await client.post("/api/views/favorites", { query: {} });
    expect(await favorites.json()).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          id: "owner-notes",
          quickAccessPinnedAt: expect.any(String),
        }),
      ]),
    });
    const shell = await client.read<{ info: { pins: Array<{ id: string }> } }>(
      "/api/views/shell",
    );
    expect(shell.info.pins.some((p) => p.id === "owner-notes")).toBe(true);
    await client.post("/api/files/files/owner-notes/favorite", {
      isFavorite: false,
    });
    expect(
      (
        await client.read<{ info: { pins: Array<{ id: string }> } }>(
          "/api/views/shell",
        )
      ).info.pins.some((p) => p.id === "owner-notes"),
    ).toBe(false);
  });
  it("serves actual sample media and partial file bytes", async () => {
    const client = browser();
    for (const [id, mime] of [
      ["coast", "image/jpeg"],
      ["film", "video/mp4"],
      ["audio", "audio/wav"],
      ["guide", "application/pdf"],
      ["notes", "text/markdown"],
    ]) {
      const response = await client.request(
        `/api/files/files/owner-${id}/content`,
      );
      expect(response.headers.get("content-type")).toBe(mime);
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    }
    const range = await client.request("/api/files/files/owner-film/content", {
      headers: { range: "bytes=0-15" },
    });
    expect(range.status).toBe(206);
    expect((await range.arrayBuffer()).byteLength).toBe(16);
    expect(
      (
        await client.request("/api/files/files/owner-film/content", {
          headers: { range: "bytes=999999999-" },
        })
      ).status,
    ).toBe(416);
  });
  it("gives open tickets for your own files, never for Locked", async () => {
    const client = browser();
    const ticket = (fileId: string) =>
      client.post("/api/desktop/open-ticket", { fileId });
    expect((await ticket("owner-notes")).status).toBe(200);
    expect((await ticket("member-notes")).status).toBe(404);
    await client.post("/api/files/files/owner-notes/trash");
    expect((await ticket("owner-notes")).status).toBe(404);
    await client.post("/api/files/files/owner-notes/restore");
    await client.post("/api/locked/pin", { pin: "123456" });
    const { rootId } = await client.read<{ rootId: string }>("/api/locked");
    await client.post("/api/files/move", {
      destinationFolderId: rootId,
      items: [{ id: "owner-notes", kind: "file" }],
    });
    const refused = await ticket("owner-notes");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "OPEN_IN_BROWSER" });
  });
  it("keeps Locked shut while closed and empties its trash alone", async () => {
    const client = browser();
    await client.post("/api/locked/pin", { pin: "123456" });
    const { rootId } = await client.read<{ rootId: string }>("/api/locked");
    const created = await client.post("/api/files/folders", {
      parentId: rootId,
      name: "Private",
    });
    const { folder } = (await created.json()) as { folder: { id: string } };
    await client.post("/api/files/move", {
      destinationFolderId: rootId,
      items: [{ id: "owner-coast", kind: "file" }],
    });
    await client.post("/api/locked/lock");

    expect(
      (await client.request(`/api/views/files/${rootId}/viewer`)).status,
    ).toBe(403);
    const closed = [
      client.post(`/api/files/folders/${folder.id}/rename`, { name: "Seen" }),
      client.post(`/api/files/folders/${folder.id}/trash`),
      client.post(`/api/files/folders/${folder.id}/appearance`, {
        color: null,
      }),
      client.post("/api/files/folders", { parentId: folder.id, name: "In" }),
    ];
    for (const response of await Promise.all(closed)) {
      expect(response.status).toBe(403);
    }
    const share = await client.post("/api/shares", {
      targetType: "file",
      fileId: "owner-coast",
    });
    expect(share.status).toBe(410);

    await client.post("/api/locked/unlock", { pin: "123456" });
    await client.post(`/api/files/folders/${folder.id}/trash`);
    await client.post("/api/files/trash/clear");
    expect(
      (await client.post(`/api/files/folders/${folder.id}/restore`)).status,
    ).toBe(200);
    await client.post(`/api/files/folders/${folder.id}/trash`);
    expect((await client.post("/api/locked/trash/clear")).status).toBe(200);
    expect(
      (await client.post(`/api/files/folders/${folder.id}/restore`)).status,
    ).toBe(404);
  });
  it("uploads small files into the shared dataset and releases their bytes on deletion", async () => {
    const client = browser();
    const form = new FormData();
    form.set("folderId", "owner-root");
    form.append(
      "files",
      new File(["sample upload"], "Uploaded.txt", { type: "text/plain" }),
    );
    const response = await client.request("/api/files/files", {
      method: "POST",
      body: form,
    });
    expect(response.status).toBe(201);
    const result = (await response.json()) as {
      uploadedFiles: Array<{ id: string }>;
    };
    const id = result.uploadedFiles[0]!.id;
    expect(
      await (await client.request(`/api/files/files/${id}/content`)).text(),
    ).toBe("sample upload");
    expect(
      (await client.read<Files>("/api/views/files")).listing.files.some(
        (f) => f.id === id,
      ),
    ).toBe(true);
    await client.post(`/api/files/files/${id}/trash`);
    expect((await client.post(`/api/files/files/${id}/delete`)).status).toBe(
      200,
    );
    expect(
      (await client.request(`/api/files/files/${id}/content`)).status,
    ).toBe(404);
  });
  it("handles resumable upload completion and cancellation", async () => {
    const client = browser();
    const response = await client.post("/api/uploads/sessions", {
      originalName: "Chunked.txt",
      mimeType: "text/plain",
      totalSizeBytes: 5,
      folderId: "owner-root",
    });
    expect(response.status).toBe(201);
    const upload = (await response.json()) as { id: string };
    expect(
      (await client.post(`/api/uploads/sessions/${upload.id}/complete`)).status,
    ).toBe(409);
    const chunk = await client.request(`/api/uploads/sessions/${upload.id}`, {
      method: "PATCH",
      headers: { "content-range": "bytes 0-4/5" },
      body: "hello",
    });
    expect(chunk.status).toBe(200);
    const complete = await client.post(
      `/api/uploads/sessions/${upload.id}/complete`,
    );
    expect(complete.status).toBe(201);
    const another = (await (
      await client.post("/api/uploads/sessions", {
        originalName: "Cancelled.txt",
        mimeType: "text/plain",
        totalSizeBytes: 5,
      })
    ).json()) as { id: string };
    expect(
      (
        await client.request(`/api/uploads/sessions/${another.id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect(
      (await client.request(`/api/uploads/sessions/${another.id}`)).status,
    ).toBe(404);
  });
  it("creates, unlocks, and revokes public shares without private requests", async () => {
    const client = browser();
    await client.scenario("signed-out");
    expect(await client.read("/s/owner-photo/view")).toMatchObject({
      resolution: { kind: "file", file: { name: "Coast.jpg" } },
    });
    expect(await client.read("/s/owner-locked/view")).toMatchObject({
      resolution: { kind: "locked" },
    });
    expect(
      (await client.post("/s/owner-locked/unlock", { password: "wrong" }))
        .status,
    ).toBe(403);
    expect(
      (
        await client.post("/s/owner-locked/unlock", {
          password: "preview-password",
        })
      ).status,
    ).toBe(200);
    expect((await client.request("/s/owner-locked/content")).status).toBe(200);
    expect(
      (await client.request("/s/owner-folder/files/member-coast/content"))
        .status,
    ).toBe(404);
    await client.scenario("owner");
    const created = await client.post("/api/shares", {
      targetType: "file",
      fileId: "owner-notes",
      mode: "create",
    });
    expect(created.status).toBe(201);
    const { share } = (await created.json()) as {
      share: { id: string; shareUrl: string };
    };
    expect(
      (await client.request(new URL(share.shareUrl).pathname + "/content"))
        .status,
    ).toBe(200);
    await client.post(`/api/shares/${share.id}/revoke`);
    expect(
      (await client.request(new URL(share.shareUrl).pathname + "/content"))
        .status,
    ).toBe(404);
  });
  it("keeps member files private and limits admin controls by role", async () => {
    const client = browser();
    await client.scenario("member");
    expect(
      (await client.read<Files>("/api/views/files")).listing.ownerUserId,
    ).toBe("member");
    expect((await client.request("/api/views/files/owner-root")).status).toBe(
      404,
    );
    expect((await client.request("/api/views/admin/users")).status).toBe(403);
    await client.scenario("admin");
    await client.read("/api/views/admin/users");
    expect((await client.request("/api/views/admin/settings")).status).toBe(
      403,
    );
    expect(
      (await client.post("/api/admin/users", { email: "new@staaash.test" }))
        .status,
    ).toBe(403);
    await client.scenario("signed-out");
    expect((await client.request("/api/views/shell")).status).toBe(401);
    expect(
      (
        await client.post("/api/auth/sign-in", {
          email: "member@staaash.test",
          password: "wrong",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await client.post("/api/auth/sign-in", {
          email: "member@staaash.test",
          password: "preview-password",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await client.request("/api/auth/sign-out", {
          method: "POST",
          headers: { accept: "text/html" },
        })
      ).status,
    ).toBe(303);
    expect((await client.request("/api/views/shell")).status).toBe(401);
  });
  it("shows empty and failed-job scenarios and lets an owner fix sample jobs", async () => {
    const client = browser();
    await client.scenario("empty");
    expect((await client.read<Files>("/api/views/files")).listing.total).toBe(
      0,
    );
    await client.scenario("error");
    const before = await client.read<
      InferResponseType<typeof api.api.views.admin.jobs.$get, 200>
    >("/api/views/admin/jobs");
    expect(before.initialProblems.map((job) => job.ownerName)).toEqual([
      null,
      "Sam Rivera",
      "Mia Chen",
    ]);
    expect((await client.post("/api/admin/jobs/job-0/retry")).status).toBe(200);
    expect(
      (
        await client.read<
          InferResponseType<typeof api.api.views.admin.jobs.$get, 200>
        >("/api/views/admin/jobs")
      ).initialProblems.map((job) => job.id),
    ).toEqual(["preview-0", "preview-1"]);
  });
  it("updates admin users, passwords, and preview jobs in the same fake state", async () => {
    const client = browser();
    const created = await client.post("/api/admin/users", {
      email: "new-admin@staaash.test",
      isAdmin: true,
      generateTemporaryPassword: true,
      storageLimitBytes: "100000",
    });
    expect(created.status).toBe(201);
    const { user } = (await created.json()) as { user: { id: string } };
    const users = await client.read<
      InferResponseType<typeof api.api.views.admin.users.$get, 200>
    >("/api/views/admin/users");
    expect(users.users.find((u) => u.id === user.id)).toMatchObject({
      role: "admin",
      storageLimitBytes: "100000",
    });
    await client.scenario("error");
    // The viewer asks for a preview again after one failed.
    expect(
      (await client.post("/api/files/files/owner-film/derivative")).status,
    ).toBe(200);
    expect(await client.read("/api/files/files/owner-film/derivative")).toEqual(
      { status: "ready" },
    );
    expect(
      (await client.post("/api/files/files/owner-film/video-copy")).status,
    ).toBe(200);
    expect(await client.read("/api/files/files/owner-film/video-copy")).toEqual(
      { status: "ready" },
    );
    await client.scenario("owner");
    expect(
      (
        await client.post("/api/user/password", {
          currentPassword: "preview-password",
          password: "new-preview-password",
          confirmPassword: "new-preview-password",
        })
      ).status,
    ).toBe(200);
    await client.post("/api/auth/sign-out");
    expect(
      (
        await client.post("/api/auth/sign-in", {
          email: "owner@staaash.test",
          password: "new-preview-password",
        })
      ).status,
    ).toBe(200);
  });
  it("provides a sample archive for an anonymous folder share", async () => {
    const client = browser();
    await client.scenario("signed-out");
    const response = await client.request("/s/owner-folder/archive");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });
  it("finishes setup and invited-user onboarding with sample accounts", async () => {
    const client = browser();
    await client.scenario("setup");
    expect(await client.read("/api/views/entry")).toMatchObject({
      state: "setup",
    });
    expect(
      (
        await client.post("/api/auth/setup", {
          instanceName: "New sample drive",
          email: "new-owner@staaash.test",
          password: "preview-password",
          displayName: "New owner",
        })
      ).status,
    ).toBe(201);
    expect((await client.request("/api/views/shell")).status).toBe(401);
    await client.post("/api/user/preferences", { theme: "dark" });
    expect(await client.read("/api/views/shell")).toMatchObject({
      info: { instanceName: "New sample drive" },
    });
    const response = await client.post("/api/admin/users", {
      email: "invited@staaash.test",
      generateTemporaryPassword: true,
      requirePasswordChange: true,
    });
    const { user } = (await response.json()) as { user: { id: string } };
    expect(
      (
        await client.post(`/api/admin/users/${user.id}/password-reset`, {
          generateTemporaryPassword: true,
          requirePasswordChange: true,
        })
      ).status,
    ).toBe(200);
    await client.post("/api/auth/sign-out");
    expect(await client.read("/api/views/entry")).toMatchObject({
      state: "sign-in",
    });
    expect(
      (
        await client.post("/api/auth/sign-in", {
          email: "invited@staaash.test",
          password: "preview-password",
        })
      ).status,
    ).toBe(200);
    expect(await client.read("/api/views/entry")).toMatchObject({
      firstRun: "member-password",
    });
    expect(
      (
        await client.post("/api/auth/password-change-required", {
          password: "invited-new-password",
          confirmPassword: "invited-new-password",
        })
      ).status,
    ).toBe(200);
    await client.post("/api/user/preferences", {
      displayName: "Invited member",
    });
    expect(
      (await client.read<Files>("/api/views/files")).listing.ownerUserId,
    ).toBe(user.id);
  });
  it("uses varied photos and matching previews without filling the main drive with copies", async () => {
    const client = browser();
    const files = await client.read<Files>("/api/views/files");
    const ids = [...files.listing.childFolders, ...files.listing.files].map(
      (item) => item.id,
    );
    expect(new Set(ids).size).toBe(ids.length);
    const photos = files.listing.files.filter(
      (file) => file.viewerKind === "image",
    );
    const hashes = new Set<string>();
    for (const photo of photos) {
      const original = await client.request(
        `/api/files/files/${photo.id}/content`,
      );
      const thumbnail = await client.request(
        `/api/files/files/${photo.id}/thumbnail`,
      );
      expect(thumbnail.status).toBe(200);
      const bytes = await thumbnail.arrayBuffer();
      expect(Buffer.from(bytes)).toEqual(
        Buffer.from(await original.arrayBuffer()),
      );
      hashes.add(
        createHash("sha256").update(new Uint8Array(bytes)).digest("hex"),
      );
    }
    expect(hashes.size).toBe(photos.length);
    expect(photos.length).toBeGreaterThanOrEqual(6);
    expect(
      (await client.request("/api/files/files/owner-audio/thumbnail")).status,
    ).toBe(404);
    const video = await client.request("/api/files/files/owner-film/thumbnail");
    expect(video.status).toBe(200);
    expect(
      hashes.has(
        createHash("sha256")
          .update(new Uint8Array(await video.arrayBuffer()))
          .digest("hex"),
      ),
    ).toBe(false);
    expect(
      (await client.read<Files>("/api/views/files/owner-documents")).listing
        .files.length,
    ).toBeGreaterThan(0);
    expect(
      (await client.read<Files>("/api/views/files/owner-archive")).listing
        .total,
    ).toBeGreaterThan(50);
  });
  it("opens a locked upload link and takes files into the open folder", async () => {
    const client = browser();
    const created = await client.post("/api/shares", {
      mode: "add",
      targetType: "folder",
      folderId: "owner-documents",
      access: "upload",
      password: "drop-box",
    });
    const { share } = (await created.json()) as {
      share: { id: string; shareUrl: string };
    };
    const before = new URL(share.shareUrl).pathname;
    expect(
      (await client.post(`${before}/unlock`, { password: "drop-box" })).status,
    ).toBe(200);
    expect(await client.read(`${before}/view`)).toMatchObject({
      resolution: { kind: "upload" },
    });

    const changed = await client.post(`/api/shares/${share.id}/update`, {
      expiresAt: "2036-10-29T12:00:00.000Z",
      downloadDisabled: false,
      access: "view_upload",
    });
    const { share: moved } = (await changed.json()) as {
      share: { shareUrl: string };
    };
    const after = new URL(moved.shareUrl).pathname;
    expect(after).not.toBe(before);
    expect(await client.read(`${before}/view`)).toMatchObject({
      kind: "error",
    });
    await client.post(`${after}/unlock`, { password: "drop-box" });
    expect(await client.read(`${after}/view`)).toMatchObject({
      resolution: { kind: "folder", share: { upload: { senderName: "off" } } },
    });
  });
  it("shows password and missing-item states on nested shares", async () => {
    const client = browser();
    await client.scenario("signed-out");
    expect(await client.read("/s/owner-photo/view")).toMatchObject({
      nativeInline: true,
    });
    expect(
      await client.read("/s/owner-locked-folder/view/files/owner-photo-1"),
    ).toMatchObject({ kind: "share", resolution: { kind: "locked" } });
    await client.post("/s/owner-locked-folder/unlock", {
      password: "preview-password",
    });
    expect(
      await client.read("/s/owner-locked-folder/view/files/owner-photo-1"),
    ).toMatchObject({
      resolution: {
        kind: "folder",
        listing: {
          files: expect.arrayContaining([
            expect.objectContaining({ id: "owner-photo-1", inline: true }),
          ]),
        },
      },
    });
    expect(
      await client.read("/s/owner-folder/view/files/missing-file"),
    ).toMatchObject({ kind: "error" });
    expect(
      (await client.request("/api/views/viewer/owner-unknown")).status,
    ).toBe(401);
    await client.scenario("owner");
    expect(
      (await client.request("/api/views/viewer/owner-unknown")).status,
    ).toBe(404);
  });
  it("keeps recovery blocked until the sample state is reset", async () => {
    const client = browser();
    await client.scenario("busy");
    const files = await client.request("/api/views/files/owner-photos");
    expect(files.status).toBe(503);
    expect(await files.json()).toMatchObject({
      code: "STORAGE_RECOVERY_REQUIRED",
    });
    const unavailable = await client.request(
      "/s/owner-folder/storage-unavailable",
    );
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("content-type")).toContain("text/html");
    expect(await unavailable.text()).toContain("Storage operation finishing");
    expect(
      (await client.post("/api/admin/storage/mutations/sample-move/retry"))
        .status,
    ).toBe(200);
    expect((await client.request("/api/views/files/owner-photos")).status).toBe(
      503,
    );
    const storage = await client.read<{
      mutations: { canRetryNow: boolean }[];
    }>("/api/views/admin/storage?mutationId=sample-move");
    expect(storage.mutations[0]?.canRetryNow).toBe(false);
    expect(
      await client.read("/api/views/admin/storage?mutationId=missing"),
    ).toMatchObject({ mutations: [] });
    await client.scenario("owner");
    expect((await client.request("/api/views/files/owner-photos")).status).toBe(
      200,
    );
    expect(
      (await client.request("/s/owner-folder/storage-unavailable")).status,
    ).toBe(307);
  });
  it("fails unknown requests locally and rejects cross-origin writes", async () => {
    const client = browser();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await client.request("/api/unknown-sample-path");
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        code: "UI_PREVIEW_UNHANDLED",
      });
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining("Unhandled GET"),
      );
    } finally {
      log.mockRestore();
    }
    expect(
      (
        await client.request("/__ui/scenario", {
          method: "POST",
          headers: { origin: "http://other.test" },
          body: new URLSearchParams({ scenario: "owner" }),
        })
      ).status,
    ).toBe(403);
  });
});

describe("public demo drive", () => {
  it("signs in with the demo account and opens the shared folder's photos as a visitor", async () => {
    const client = browser();
    await client.scenario("demo");
    expect((await client.post("/api/auth/sign-in", demoAccount)).status).toBe(
      200,
    );
    const share = await client.read<{
      resolution: { listing: { files: Array<{ id: string; name: string }> } };
    }>(`/s/${demoShareToken}/view`);
    const photo = share.resolution.listing.files.find(
      (entry) => entry.name === "Kitchen idea.jpg",
    )!;
    for (const action of ["thumbnail", "content"]) {
      const response = await client.request(
        `/s/${demoShareToken}/files/${photo.id}/${action}`,
      );
      expect(response.status, action).toBe(200);
    }
  });

  it("puts the newest changes first on Home, like the server", async () => {
    const client = browser();
    await client.scenario("demo");
    await client.post("/api/auth/sign-in", demoAccount);
    const home = await client.read<{
      recent: Array<{ at: string }>;
      pickUp: Array<{ kind: string; at: string }>;
    }>("/api/views/home");
    for (const list of [home.recent, home.pickUp]) {
      const times = list.map((item) => Date.parse(item.at));
      expect(times).toEqual([...times].sort((a, b) => b - a));
    }
    expect(home.pickUp.every((item) => item.kind === "file")).toBe(true);
  });

  it("lists the household with storage use the admin pages can read", async () => {
    const client = browser();
    await client.scenario("demo");
    await client.post("/api/auth/sign-in", demoAccount);
    const { users } = await client.read<{
      users: Array<{ displayName: string; storageUsedBytes: string }>;
    }>("/api/views/admin/users");
    expect(users.map((user) => user.displayName)).toEqual(
      demoPeople.map((person) => person.displayName),
    );
    for (const [index, { backup }] of demoPeople.entries())
      if (backup)
        expect(
          BigInt(users[index].storageUsedBytes) >= BigInt(backup.sizeBytes),
        ).toBe(true);
  });

  it("accepts files up to 100 MiB and up to 500 MiB in total", async () => {
    const client = browser();
    await client.scenario("demo");
    await client.post("/api/auth/sign-in", demoAccount);
    const start = (size: number) =>
      client.post("/api/uploads/sessions", {
        originalName: "big.bin",
        mimeType: "application/octet-stream",
        totalSizeBytes: size,
      });
    const MiB = 1024 * 1024;
    expect((await start(100 * MiB + 1)).status).toBe(413);
    for (let i = 0; i < 5; i++)
      expect((await start(100 * MiB)).status).toBe(201);
    expect((await start(1)).status).toBe(413);
  });
});
