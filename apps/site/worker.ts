// Agents that ask for Markdown (Accept: text/markdown) get the plain copy of
// a guide, built next to its page as /docs/<guide>.md, and the home page gets
// llms.txt, the index of every guide. Everyone else gets the page. Only /,
// /docs and /download run through here; the rest of the site is served directly.
type Env = { ASSETS: { fetch: (request: Request) => Promise<Response> } };

const latest = "https://github.com/itsmeares/staaash/releases/latest";

// Desktop file names carry the version, so each download looks up its name in
// the update list the desktop app reads: [list, end of the file name].
const downloads = new Map([
  ["windows", ["latest.yml", "x64.exe"]],
  ["macos", ["latest-mac.yml", ".dmg"]],
  ["linux", ["latest-linux.yml", ".AppImage"]],
]);

async function download(system: string) {
  const [list, ending] = downloads.get(system) ?? [];
  if (!list || !ending) return null;
  const response = await fetch(`${latest}/download/${list}`).catch(() => null);
  const names = response?.ok
    ? [...(await response.text()).matchAll(/url: (\S+)/g)].map(
        ([, name]) => name,
      )
    : [];
  const file = names.find((name) => name?.endsWith(ending));
  // Without a name, the release page still has every file.
  return Response.redirect(file ? `${latest}/download/${file}` : latest, 302);
}

export default {
  async fetch(request: Request, env: Env) {
    const system = new URL(request.url).pathname.match(
      /^\/download\/([\w-]+)\/?$/,
    )?.[1];
    const redirect = system && (await download(system));
    if (redirect) return redirect;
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
