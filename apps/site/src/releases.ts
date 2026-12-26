import { getCollection } from "astro:content";

import { links } from "./links";

/** The release posts, newest first. */
export const getReleases = async () =>
  (
    await getCollection(
      "releases",
      ({ data }) => import.meta.env.DEV || data.date,
    )
  ).sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }));

export const releaseHref = (version: string) => `${links.releases}${version}/`;

/** The full notes and downloads of an exact version, such as 2.2.3. */
export const githubRelease = (version: string) =>
  `${links.githubReleases}/tag/v${version}`;

export const longDate = (date: Date) =>
  date.toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });
