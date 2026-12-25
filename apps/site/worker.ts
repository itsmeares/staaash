import { findDownload, systems, type System } from "./src/downloads";
import { links } from "./src/links";

// Agents that ask for Markdown (Accept: text/markdown) get the plain copy of
// a guide, built next to its page as /docs/<guide>.md, and the home page gets
// llms.txt, the index of every guide. Everyone else gets the page. Only /,
// /docs and /download run through here; the rest of the site is served directly.
type Env = { ASSETS: { fetch: (request: Request) => Promise<Response> } };

// GitHub limits requests per address, and Workers share theirs with other sites,
// so a lookup can fail for a while. The file known at build time still downloads.
async function download(system: System, request: Request, env: Env) {
  const file =
    (await findDownload(system)) ??
    (await env.ASSETS.fetch(
      new Request(new URL("/downloads.json", request.url)),
    )
      .then((response) => response.json() as Promise<Record<System, string>>)
      .then((files) => files[system])
      .catch(() => null));
  return Response.redirect(file ?? links.latestRelease, 302);
}

export default {
  async fetch(request: Request, env: Env) {
    const name = new URL(request.url).pathname.match(
      /^\/download\/([\w-]+)\/?$/,
    )?.[1];
    const system = systems.find((known) => known === name);
    if (system) return download(system, request, env);
    const wantsMarkdown = request.headers
      .get("Accept")
      ?.includes("text/markdown");
    if (wantsMarkdown) {
      const url = new URL(request.url);
      url.pathname =
        url.pathname === "/"
          ? "/llms.txt"
          : `${url.pathname.replace(/\/+$/, "")}.md`;
      const markdown = await env.ASSETS.fetch(new Request(url, request));
      if (markdown.ok) {
        const copy = varyOnAccept(markdown);
        // llms.txt is Markdown too, but is served as plain text by its name.
        copy.headers.set("Content-Type", "text/markdown; charset=utf-8");
        return copy;
      }
    }
    return varyOnAccept(await env.ASSETS.fetch(request));
  },
};

// The same address answers in two formats, so caches must keep them apart.
function varyOnAccept(response: Response) {
  const copy = new Response(response.body, response);
  copy.headers.append("Vary", "Accept");
  return copy;
}
