import type { APIRoute } from "astro";

import { links } from "../../links";
import { getReleases, githubRelease, releaseHref } from "../../releases";

const escape = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Small fix releases are in the feed too, because some are security fixes.
export const GET: APIRoute = async ({ site }) => {
  const url = (path: string) => new URL(path, site).href;
  const items = (await getReleases())
    .flatMap(({ id, data }) => [
      {
        title: `Staaash ${id}: ${data.title}`,
        link: url(releaseHref(id)),
        text: data.description,
        date: data.date ?? new Date(),
      },
      ...data.fixes.map((fix) => ({
        title: `Staaash ${fix.version}${fix.security ? " (security fix)" : ""}`,
        link: githubRelease(fix.version),
        text: fix.text,
        date: fix.date,
      })),
    ])
    .sort((a, b) => b.date.getTime() - a.date.getTime());
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>Staaash releases</title>
<link>${url(links.releases)}</link>
<description>What's new in each version of Staaash.</description>
<language>en</language>
<atom:link href="${url(links.releasesFeed)}" rel="self" type="application/rss+xml"/>
${items
  .map(
    (item) => `<item>
<title>${escape(item.title)}</title>
<link>${item.link}</link>
<guid>${item.link}</guid>
<pubDate>${item.date.toUTCString()}</pubDate>
<description>${escape(item.text)}</description>
</item>`,
  )
  .join("\n")}
</channel>
</rss>
`;
  return new Response(xml, {
    headers: { "Content-Type": "application/rss+xml; charset=utf-8" },
  });
};
