import type { APIRoute } from "astro";

import { guideGroups, markdownHeaders, site } from "../agent-docs";
import { links } from "../links";

// The index AI agents look for: what Staaash is, and where each guide lives.
export const GET: APIRoute = async () => {
  const groups = await guideGroups();
  const sections = groups.map(
    (group) =>
      `## ${group.label}\n\n` +
      group.pages
        .map(
          ({ entry, url }) =>
            `- [${entry.data.title}](${url})${entry.data.description ? `: ${entry.data.description}` : ""}`,
        )
        .join("\n"),
  );
  const text = [
    "# Staaash",
    "> A free, open-source alternative to Google Drive for your own server. For one person or a small group. Docker, PostgreSQL and a disk.",
    `Every guide below is plain Markdown. All of them in one file: ${site}/llms-full.txt`,
    `Source code: ${links.repo}. Releases: ${links.githubReleases}. What is new in each: ${site}${links.releases} Live demo: ${links.demo}`,
    `Staaash next to Google Drive, Nextcloud and OpenCloud: ${site}${links.compare}`,
    ...sections,
  ].join("\n\n");
  return new Response(`${text}\n`, { headers: markdownHeaders });
};
